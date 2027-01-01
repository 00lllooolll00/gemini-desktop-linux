package tools

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	maxViewFileBytes = 4 << 20 // 4 MiB whole-file view limit without explicit line range
	viewSniffBytes   = 8 << 10 // 8 KiB header sniff for streaming slice reads
)

var errSymlinkRace = errors.New("symlink escape or file swap detected")

type fileTooLargeError struct {
	path  string
	size  int64
	limit int64
}

func (e *fileTooLargeError) Error() string {
	return fmt.Sprintf("file %s is too large (%d bytes; maximum is %d bytes)", e.path, e.size, e.limit)
}

// safeReadFile reads a regular file while guarding against TOCTOU symlink escapes
// and enforcing a strict maxBytes cap.
func safeReadFile(target string, verifyFn func(realPath string) error, maxBytes int64) ([]byte, error) {
	linfo, err := os.Lstat(target)
	if err != nil {
		return nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: %s is a symlink", errSymlinkRace, target)
	}
	if !linfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", target)
	}
	if maxBytes > 0 && linfo.Size() > maxBytes {
		return nil, &fileTooLargeError{path: target, size: linfo.Size(), limit: maxBytes}
	}

	f, err := os.OpenFile(target, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, fmt.Errorf("%w: %s", errSymlinkRace, target)
		}
		return nil, err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(linfo, finfo) {
		return nil, fmt.Errorf("%w: file changed during open (%s)", errSymlinkRace, target)
	}
	if !finfo.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", target)
	}
	if maxBytes > 0 && finfo.Size() > maxBytes {
		return nil, &fileTooLargeError{path: target, size: finfo.Size(), limit: maxBytes}
	}

	fdLink := fmt.Sprintf("/proc/self/fd/%d", f.Fd())
	if realPath, rerr := os.Readlink(fdLink); rerr == nil {
		realPath = filepath.Clean(strings.TrimSuffix(realPath, " (deleted)"))
		if verifyFn != nil {
			if verr := verifyFn(realPath); verr != nil {
				return nil, fmt.Errorf("%w: %v", errSymlinkRace, verr)
			}
		}
	}

	var reader io.Reader = f
	if maxBytes > 0 {
		reader = io.LimitReader(f, maxBytes+1)
	}
	data, err := io.ReadAll(reader)
	if err != nil {
		return nil, err
	}
	if maxBytes > 0 && int64(len(data)) > maxBytes {
		return nil, &fileTooLargeError{path: target, size: int64(len(data)), limit: maxBytes}
	}
	return data, nil
}

func safeReadFileInRoots(target string, allowedRoots []string, maxBytes int64) ([]byte, error) {
	canonRoots := make([]string, 0, len(allowedRoots))
	for _, r := range allowedRoots {
		if r == "" {
			continue
		}
		if c, err := ResolveCanonical(r); err == nil {
			canonRoots = append(canonRoots, c)
		} else {
			canonRoots = append(canonRoots, filepath.Clean(r))
		}
	}
	return safeReadFile(target, func(realPath string) error {
		if isForbiddenSystemPath(realPath) {
			return ErrPathAccessDenied
		}
		for _, root := range canonRoots {
			if IsWithin(root, realPath) {
				return nil
			}
		}
		return ErrPathAccessDenied
	}, maxBytes)
}

// decodeUTF16 detects a UTF-16 LE or UTF-16 BE BOM and decodes the payload into UTF-8 bytes.
func decodeUTF16(data []byte) ([]byte, bool) {
	if len(data) < 2 {
		return data, false
	}
	var order binary.ByteOrder
	switch {
	case data[0] == 0xFF && data[1] == 0xFE:
		order = binary.LittleEndian
	case data[0] == 0xFE && data[1] == 0xFF:
		order = binary.BigEndian
	default:
		return data, false
	}

	payload := data[2:]
	pairs := len(payload) / 2
	u16s := make([]uint16, pairs)
	for i := 0; i < pairs; i++ {
		u16s[i] = order.Uint16(payload[i*2:])
	}
	runes := utf16.Decode(u16s)
	var b strings.Builder
	b.Grow(len(runes))
	for _, r := range runes {
		b.WriteRune(r)
	}
	if len(payload)%2 != 0 {
		b.WriteRune(utf8.RuneError)
	}
	return []byte(b.String()), true
}

// atomicWriteFilePreserveMode writes data atomically via a same-directory temp file + rename,
// preserving the existing file's permissions (or defaultMode when creating a new file).
func atomicWriteFilePreserveMode(target string, data []byte, defaultMode os.FileMode) error {
	_, err := atomicWriteFileFromReaderPreserveMode(target, bytes.NewReader(data), defaultMode)
	return err
}

// atomicWriteFileFromReaderPreserveMode streams r atomically into target via a same-directory
// temp file + rename, avoiding loading large payloads entirely into memory.
func atomicWriteFileFromReaderPreserveMode(target string, r io.Reader, defaultMode os.FileMode) (int64, error) {
	mode := defaultMode
	if mode == 0 {
		mode = 0o644
	}
	if st, err := os.Lstat(target); err == nil {
		if st.Mode()&os.ModeSymlink != 0 {
			return 0, fmt.Errorf("%w: refusing atomic write through symlink %s", errSymlinkRace, target)
		}
		if st.Mode().IsRegular() {
			mode = st.Mode().Perm()
		}
	}

	dir := filepath.Dir(target)
	tmp, err := os.CreateTemp(dir, ".gemini-tmp-*")
	if err != nil {
		return 0, err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return 0, err
	}
	buf := make([]byte, 64*1024)
	n, err := io.CopyBuffer(tmp, r, buf)
	if err != nil {
		_ = tmp.Close()
		return n, err
	}
	if err := tmp.Close(); err != nil {
		return n, err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return n, err
	}
	cleanup = false
	return n, nil
}

// safeOpenRegular opens a regular file with O_NOFOLLOW and TOCTOU verification.
func safeOpenRegular(target string, verifyFn func(realPath string) error) (*os.File, os.FileInfo, error) {
	linfo, err := os.Lstat(target)
	if err != nil {
		return nil, nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 {
		return nil, nil, fmt.Errorf("%w: %s is a symlink", errSymlinkRace, target)
	}
	if !linfo.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%s is not a regular file", target)
	}

	f, err := os.OpenFile(target, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, nil, fmt.Errorf("%w: %s", errSymlinkRace, target)
		}
		return nil, nil, err
	}

	finfo, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if !os.SameFile(linfo, finfo) {
		_ = f.Close()
		return nil, nil, fmt.Errorf("%w: file changed during open (%s)", errSymlinkRace, target)
	}
	if !finfo.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, fmt.Errorf("%s is not a regular file", target)
	}

	fdLink := fmt.Sprintf("/proc/self/fd/%d", f.Fd())
	if realPath, rerr := os.Readlink(fdLink); rerr == nil {
		realPath = filepath.Clean(strings.TrimSuffix(realPath, " (deleted)"))
		if verifyFn != nil {
			if verr := verifyFn(realPath); verr != nil {
				_ = f.Close()
				return nil, nil, fmt.Errorf("%w: %v", errSymlinkRace, verr)
			}
		}
	}
	return f, finfo, nil
}

// safeStreamViewTextSlice streams a UTF-8 text file of arbitrary size and formats only
// the requested [startLine, endLine] range (respecting maxViewLines / viewPageBytes).
// Returns (result, handled, err). If handled is false, caller falls back to full-file handling
// (e.g. for multimodal media or UTF-16 files).
func safeStreamViewTextSlice(target string, verifyFn func(realPath string) error, startLine, endLine int, hasEnd bool) (ToolResult, bool, error) {
	f, finfo, err := safeOpenRegular(target, verifyFn)
	if err != nil {
		return ToolResult{}, false, err
	}
	defer f.Close()

	// Sniff header to skip multimodal media, UTF-16 BOM files, and binary payloads.
	sniffBuf := make([]byte, viewSniffBytes)
	n, rerr := io.ReadFull(f, sniffBuf)
	if rerr != nil && !errors.Is(rerr, io.EOF) && !errors.Is(rerr, io.ErrUnexpectedEOF) {
		return ToolResult{}, false, rerr
	}
	sniff := sniffBuf[:n]
	if _, isMultimodal := DetectMultimodalMime(target, sniff); isMultimodal {
		return ToolResult{}, false, nil
	}
	if len(sniff) >= 2 && ((sniff[0] == 0xFF && sniff[1] == 0xFE) || (sniff[0] == 0xFE && sniff[1] == 0xFF)) {
		return ToolResult{}, false, nil
	}
	trimmedSniff := bytes.TrimPrefix(sniff, []byte{0xEF, 0xBB, 0xBF})
	if isBinaryData(trimmedSniff) {
		return ToolResult{Data: map[string]any{
			"content": fmt.Sprintf("[binary or non-text file (%d bytes); cannot render as UTF-8 text]", finfo.Size()),
		}}, true, nil
	}

	// Handle opaque long-line continuation cursors by decoding the target physical line.
	physStart := startLine
	page := 0
	if startLine >= viewCursorBase {
		token := startLine - viewCursorBase
		physStart = token/viewPageStride + 1
		page = token % viewPageStride
		if page == 0 {
			return ToolResult{Data: map[string]any{"content": ""}}, true, nil
		}
	}
	if physStart < 1 {
		physStart = 1
	}
	if hasEnd && endLine > 0 && endLine < physStart {
		return SoftError("EndLine (%d) must be >= StartLine (%d)", endLine, physStart), true, nil
	}

	var reader io.Reader = io.MultiReader(bytes.NewReader(trimmedSniff), f)
	br := bufio.NewReaderSize(reader, 64*1024)

	var out strings.Builder
	linesEmitted := 0
	curLine := 0

	for {
		rawLine, lerr := br.ReadString('\n')
		if lerr != nil && !errors.Is(lerr, io.EOF) {
			return ToolResult{}, false, lerr
		}
		if rawLine == "" && errors.Is(lerr, io.EOF) {
			break
		}
		curLine++
		line := strings.TrimSuffix(rawLine, "\n")
		line = strings.TrimSuffix(line, "\r")

		if curLine < physStart {
			if errors.Is(lerr, io.EOF) {
				break
			}
			continue
		}
		if hasEnd && endLine > 0 && curLine > endLine {
			break
		}

		if curLine == physStart && (page > 0 || len(line) > viewPageBytes) {
			if page*viewPageBytes >= len(line) {
				return ToolResult{Data: map[string]any{"content": ""}}, true, nil
			}
			from := len(truncateUTF8Bytes(line, page*viewPageBytes))
			to := len(truncateUTF8Bytes(line, (page+1)*viewPageBytes))
			if to < len(line) {
				next := viewCursorBase + (curLine-1)*viewPageStride + page + 1
				fmt.Fprintf(&out, "%4d: %s\n[...line %d continues; use StartLine=%d with the same EndLine]", curLine, line[from:to], curLine, next)
				return ToolResult{Data: map[string]any{"content": out.String(), "next_start_line": next}}, true, nil
			}
			line = line[from:]
		}

		if linesEmitted >= maxViewLines || (linesEmitted > 0 && out.Len()+len(line)+10 > viewPageBytes) {
			fmt.Fprintf(&out, "[...truncated: at most %d lines or %d bytes per call; continue from StartLine=%d]", maxViewLines, maxViewBytes, curLine)
			return ToolResult{Data: map[string]any{"content": out.String(), "next_start_line": curLine}}, true, nil
		}

		fmt.Fprintf(&out, "%4d: %s\n", curLine, line)
		linesEmitted++

		if errors.Is(lerr, io.EOF) {
			break
		}
	}

	return ToolResult{Data: map[string]any{"content": out.String()}}, true, nil
}
