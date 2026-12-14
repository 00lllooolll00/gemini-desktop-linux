package tools

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	rgSearchTimeout         = 25 * time.Second
	maxGrepLineScanBytes    = 2 << 20 // 2 MiB per line cap for fallback scanner
	maxAuditWalkEntries     = 25000   // cap metadata pre-scan on huge repos so rg stays fast
	defaultIgnoredDirNames  = ".git,node_modules,target,dist,build,.venv,venv,__pycache__,.cache,.next,.nuxt,.tmp,.gradle,.idea"
)

var (
	ignoredSearchDirs = map[string]struct{}{
		".git":         {},
		"node_modules": {},
		"target":       {},
		"dist":         {},
		"build":        {},
		".venv":        {},
		"venv":         {},
		"__pycache__":  {},
		".cache":       {},
		".next":        {},
		".nuxt":        {},
		".tmp":         {},
		".gradle":      {},
		".idea":        {},
	}

	rgLookOnce sync.Once
	rgBinPath  string
)

func findRipgrepBinary() string {
	rgLookOnce.Do(func() {
		if p, err := exec.LookPath("rg"); err == nil {
			rgBinPath = p
		}
	})
	return rgBinPath
}

func shouldSkipSearchDir(name, pattern string) bool {
	if _, skip := ignoredSearchDirs[name]; !skip {
		return false
	}
	// If the caller explicitly searches for an ignored directory name, do not skip it.
	if pattern != "" {
		if matched, err := filepath.Match(pattern, name); err == nil && matched {
			return false
		}
		if strings.EqualFold(pattern, name) {
			return false
		}
	}
	return true
}

// findByNameBFS performs a breadth-first search so shallow project files are returned first
// instead of being crowded out by deep dependency or build directories.
func (d *Dispatcher) findByNameBFS(execCtx ExecContext, root, pattern, typeFilter string, maxDepth int) ToolResult {
	type queueItem struct {
		path  string
		depth int
	}

	var matches []string
	var unreadable []string
	truncated := false

	queue := []queueItem{{path: root, depth: 0}}
	for len(queue) > 0 && !truncated {
		cur := queue[0]
		queue = queue[1:]

		entries, err := os.ReadDir(cur.path)
		if err != nil {
			if cur.path != root {
				unreadable = append(unreadable, cur.path)
			} else {
				return SoftError("Failed to read directory %s: %v", root, err)
			}
			continue
		}

		nextDepth := cur.depth + 1
		if maxDepth > 0 && nextDepth > maxDepth {
			continue
		}

		for _, entry := range entries {
			name := entry.Name()
			fullPath := filepath.Join(cur.path, name)

			isSymlink := entry.Type()&fs.ModeSymlink != 0
			if isSymlink && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, fullPath) {
				unreadable = append(unreadable, fullPath)
				continue
			}

			isDir := entry.IsDir()
			if isDir && shouldSkipSearchDir(name, pattern) {
				continue
			}

			if !(typeFilter == "file" && isDir) && !(typeFilter == "directory" && !isDir) {
				matched, mErr := filepath.Match(pattern, name)
				if mErr != nil {
					return SoftError("Invalid Pattern %q: %v", pattern, mErr)
				}
				if matched {
					matches = append(matches, fullPath)
					if len(matches) >= maxFindMatches {
						truncated = true
						break
					}
				}
			}

			if isDir && (maxDepth <= 0 || nextDepth < maxDepth) {
				queue = append(queue, queueItem{path: fullPath, depth: nextDepth})
			}
		}
	}

	res := map[string]any{
		"matches": matches,
		"count":   len(matches),
		"query":   pattern,
	}
	if matches == nil {
		res["matches"] = []string{}
	}
	var notes []string
	if truncated {
		notes = append(notes, fmt.Sprintf("Results truncated at %d matches.", maxFindMatches))
	}
	if len(unreadable) > 0 {
		res["unreadable"] = unreadable
		notes = append(notes, fmt.Sprintf("Skipped %d unreadable or unconnected path(s).", len(unreadable)))
	}
	if len(notes) > 0 {
		res["note"] = strings.Join(notes, " ")
	}
	return ToolResult{Data: res}
}

// collectSearchDiagnostics performs a fast metadata-only pass (no file reads) to record
// unreadable dirs, unauthorized symlinks, and files larger than maxGrepFileBytes.
func (d *Dispatcher) collectSearchDiagnostics(execCtx ExecContext, root string, isDir bool) (unreadable []string, skippedLarge []string) {
	if !isDir {
		linfo, err := os.Lstat(root)
		if err != nil {
			return []string{root}, nil
		}
		if linfo.Mode()&os.ModeSymlink != 0 && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, root) {
			return []string{root}, nil
		}
		if st, err := os.Stat(root); err == nil && st.Mode().IsRegular() && st.Size() > maxGrepFileBytes {
			return nil, []string{root}
		}
		return nil, nil
	}

	seen := 0
	_ = filepath.WalkDir(root, func(p string, entry fs.DirEntry, walkErr error) error {
		seen++
		if seen > maxAuditWalkEntries {
			return fs.SkipAll
		}
		if walkErr != nil {
			unreadable = append(unreadable, p)
			return nil
		}
		if p == root {
			return nil
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			if !d.isAuthorizedSymlinkTargetReadOnly(execCtx, p) {
				unreadable = append(unreadable, p)
			}
			return nil
		}
		if entry.IsDir() {
			if shouldSkipSearchDir(entry.Name(), "") {
				return filepath.SkipDir
			}
			return nil
		}
		if info, err := entry.Info(); err == nil && info.Mode().IsRegular() && info.Size() > maxGrepFileBytes {
			skippedLarge = append(skippedLarge, p)
		}
		return nil
	})
	return unreadable, skippedLarge
}

// runRipgrepSearch invokes ripgrep with strict safety flags, skipping noisy build directories
// and verifying every matched path against the caller's authorized roots.
// Returns (results, truncated, ok); ok=false signals the caller to fall back to pure-Go search.
func (d *Dispatcher) runRipgrepSearch(execCtx ExecContext, root string, isDir bool, query string, caseInsensitive, isRegex bool) ([]map[string]any, bool, bool) {
	rgPath := findRipgrepBinary()
	if rgPath == "" {
		return nil, false, false
	}

	ctx, cancel := context.WithTimeout(context.Background(), rgSearchTimeout)
	defer cancel()

	args := []string{
		"--no-config",
		"--color=never",
		"--no-heading",
		"--with-filename",
		"--line-number",
		"--hidden",
		"--no-ignore",
		"--encoding=auto",
		"--max-filesize", strconv.Itoa(maxGrepFileBytes),
		"--max-count", strconv.Itoa(maxGrepMatches + 1),
	}
	if !isRegex {
		args = append(args, "--fixed-strings")
	}
	if caseInsensitive {
		args = append(args, "--ignore-case")
	}
	if isDir {
		for dirName := range ignoredSearchDirs {
			args = append(args, "--glob", "!"+dirName+"/**")
			args = append(args, "--glob", "!**/"+dirName+"/**")
		}
	}
	args = append(args, "--", query, root)

	cmd := exec.CommandContext(ctx, rgPath, args...)
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	if err != nil {
		var exitErr *exec.ExitError
		// rg exit codes: 0 = matches found, 1 = no matches, 2 = error (e.g., unsupported regex or I/O error).
		if errors.As(err, &exitErr) {
			if exitErr.ExitCode() == 2 && stdout.Len() == 0 {
				// If regex syntax differs from Go regexp or rg failed outright, fall back to pure Go.
				if isRegex {
					return nil, false, false
				}
				// For non-regex searches where only an unreadable dir caused exit 2 with 0 matches, treat as 0 matches.
				if !strings.Contains(strings.ToLower(stderr.String()), "permission denied") {
					return nil, false, false
				}
			}
		} else {
			return nil, false, false
		}
	}

	var results []map[string]any
	truncated := false
	verifiedPaths := make(map[string]bool)

	scanner := bufio.NewScanner(&stdout)
	scanner.Buffer(make([]byte, 64*1024), maxGrepLineScanBytes)
	for scanner.Scan() {
		rawLine := scanner.Text()
		fp, lineNum, content, ok := parseRipgrepLine(rawLine, root, isDir)
		if !ok {
			continue
		}
		allowed, checked := verifiedPaths[fp]
		if !checked {
			allowed = d.isRipgrepPathAllowed(execCtx, fp)
			verifiedPaths[fp] = allowed
		}
		if !allowed {
			continue
		}
		results = append(results, map[string]any{
			"path":         fp,
			"line_number":  lineNum,
			"line_content": content,
		})
		if len(results) >= maxGrepMatches {
			truncated = true
			break
		}
	}
	return results, truncated, true
}

func (d *Dispatcher) isRipgrepPathAllowed(execCtx ExecContext, fp string) bool {
	linfo, err := os.Lstat(fp)
	if err != nil {
		return false
	}
	if linfo.Mode()&os.ModeSymlink != 0 && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, fp) {
		return false
	}
	st, err := os.Stat(fp)
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxGrepFileBytes {
		return false
	}
	_, aerr := d.authorizeReadOnly(execCtx, fp)
	return aerr == nil
}

// parseRipgrepLine parses `path:lineno:content` safely even if file paths contain colons.
func parseRipgrepLine(line, root string, isDir bool) (filePath string, lineNum int, content string, ok bool) {
	if !isDir {
		prefix := root + ":"
		if !strings.HasPrefix(line, prefix) {
			return "", 0, "", false
		}
		rest := line[len(prefix):]
		colon := strings.IndexByte(rest, ':')
		if colon <= 0 {
			return "", 0, "", false
		}
		n, err := strconv.Atoi(rest[:colon])
		if err != nil || n <= 0 {
			return "", 0, "", false
		}
		return root, n, strings.TrimSuffix(rest[colon+1:], "\r"), true
	}

	// Find `:digits:` after root prefix so colons in root path never break parsing.
	searchFrom := 0
	if strings.HasPrefix(line, root) {
		searchFrom = len(root)
	}
	for i := searchFrom; i < len(line); i++ {
		if line[i] != ':' {
			continue
		}
		j := i + 1
		for j < len(line) && line[j] >= '0' && line[j] <= '9' {
			j++
		}
		if j > i+1 && j < len(line) && line[j] == ':' {
			n, err := strconv.Atoi(line[i+1 : j])
			if err == nil && n > 0 {
				return line[:i], n, strings.TrimSuffix(line[j+1:], "\r"), true
			}
		}
	}
	return "", 0, "", false
}

// grepSearchGoFallback performs a streaming pure-Go grep when ripgrep is unavailable.
func (d *Dispatcher) grepSearchGoFallback(execCtx ExecContext, root string, isDir bool, query string, caseInsensitive bool, re *regexp.Regexp) ([]map[string]any, []string, []string, bool) {
	lowerQuery := strings.ToLower(query)
	var results []map[string]any
	var unreadable []string
	var skippedLarge []string
	truncated := false

	searchFile := func(fp string) error {
		linfo, lerr := os.Lstat(fp)
		if lerr != nil {
			unreadable = append(unreadable, fp)
			return nil
		}
		if linfo.Mode()&os.ModeSymlink != 0 && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, fp) {
			unreadable = append(unreadable, fp)
			return nil
		}
		st, err := os.Stat(fp)
		if err != nil {
			unreadable = append(unreadable, fp)
			return nil
		}
		if !st.Mode().IsRegular() {
			return nil
		}
		if st.Size() > maxGrepFileBytes {
			skippedLarge = append(skippedLarge, fp)
			return nil
		}

		f, err := os.Open(fp)
		if err != nil {
			unreadable = append(unreadable, fp)
			return nil
		}
		defer f.Close()

		// Sniff first 8 KiB for UTF-16 BOM or binary data.
		sniffBuf := make([]byte, viewSniffBytes)
		n, rerr := f.Read(sniffBuf)
		if rerr != nil && !errors.Is(rerr, os.ErrClosed) && n == 0 {
			return nil
		}
		sniff := sniffBuf[:n]
		if len(sniff) >= 2 && ((sniff[0] == 0xFF && sniff[1] == 0xFE) || (sniff[0] == 0xFE && sniff[1] == 0xFF)) {
			// Rare UTF-16 file: read full bounded bytes and decode.
			rest, _ := os.ReadFile(fp)
			if decoded, ok := decodeUTF16(rest); ok && !isBinaryData(decoded) {
				for idx, line := range strings.Split(strings.ReplaceAll(string(decoded), "\r\n", "\n"), "\n") {
					if matchGrepLine(line, query, lowerQuery, caseInsensitive, re) {
						results = append(results, map[string]any{"path": fp, "line_number": idx + 1, "line_content": line})
						if len(results) >= maxGrepMatches {
							truncated = true
							return fs.SkipAll
						}
					}
				}
			}
			return nil
		}
		if isBinaryData(sniff) {
			return nil
		}

		// Stream UTF-8 text line by line without loading whole file into slice.
		if _, err := f.Seek(0, 0); err != nil {
			return nil
		}
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 32*1024), maxGrepLineScanBytes)
		lineNo := 0
		for sc.Scan() {
			lineNo++
			line := strings.TrimSuffix(sc.Text(), "\r")
			if matchGrepLine(line, query, lowerQuery, caseInsensitive, re) {
				results = append(results, map[string]any{
					"path":         fp,
					"line_number":  lineNo,
					"line_content": line,
				})
				if len(results) >= maxGrepMatches {
					truncated = true
					return fs.SkipAll
				}
			}
		}
		return nil
	}

	if !isDir {
		_ = searchFile(root)
	} else {
		_ = filepath.WalkDir(root, func(p string, entry fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				unreadable = append(unreadable, p)
				return nil
			}
			if entry.Type()&fs.ModeSymlink != 0 && !d.isAuthorizedSymlinkTargetReadOnly(execCtx, p) {
				unreadable = append(unreadable, p)
				return nil
			}
			if entry.IsDir() {
				if shouldSkipSearchDir(entry.Name(), "") {
					return filepath.SkipDir
				}
				return nil
			}
			return searchFile(p)
		})
	}
	return results, unreadable, skippedLarge, truncated
}

func matchGrepLine(line, query, lowerQuery string, caseInsensitive bool, re *regexp.Regexp) bool {
	if re != nil {
		return re.MatchString(line)
	}
	if caseInsensitive {
		return strings.Contains(strings.ToLower(line), lowerQuery)
	}
	return strings.Contains(line, query)
}
