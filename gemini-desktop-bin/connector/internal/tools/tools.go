package tools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"gemini-connector/internal/cua"
	"gemini-connector/internal/proto"
)

// CUAExecutor handles Computer Use visual tool calls from the desktop dispatcher.
type CUAExecutor interface {
	Execute(ctx context.Context, execCtx ExecContext, toolName string, args map[string]any) ToolResult
}

const (
	maxListDirEntries   = 500
	maxViewLines        = 800
	maxViewBytes        = 48 * 1024
	maxFindMatches      = 200
	maxGrepMatches      = 200
	maxGrepFileBytes    = 4 << 20
	maxFindFoldersDepth = 4
	maxFindFolderHits   = 20
	findFoldersTimeout  = 4 * time.Second
)

// Dispatcher dispatches Gemini Robin remote tool calls to Linux implementations.
type Dispatcher struct {
	Folders             *FolderStore
	Backup              *BackupManager
	Commands            *CommandManager
	MCP                 *McpManager
	Browser             *BrowserManager
	Skills              *SkillManager
	Attachments         *AttachmentManager
	Drive               *DriveManager
	CUA                 CUAExecutor
	EnableRemoteCommand bool
	EnablePythonTool    bool
	RunPythonTimeout    time.Duration
	NetworkPolicy       proto.NetworkAccessPolicy
	Logger              *log.Logger
}

// Config configures a tool Dispatcher.
type Config struct {
	Folders             *FolderStore
	Backup              *BackupManager
	Commands            *CommandManager
	MCP                 *McpManager
	Browser             *BrowserManager
	Skills              *SkillManager
	Attachments         *AttachmentManager
	Drive               *DriveManager
	CUA                 CUAExecutor
	EnableRemoteCommand bool
	EnablePythonTool    bool
	RunPythonTimeout    time.Duration
	NetworkPolicy       proto.NetworkAccessPolicy
	Logger              *log.Logger
}

// NewDispatcher constructs a Dispatcher.
func NewDispatcher(cfg Config) *Dispatcher {
	cmds := cfg.Commands
	if cmds == nil {
		cmds = NewCommandManager(NewSandbox())
	}
	logger := cfg.Logger
	if logger == nil {
		logger = log.Default()
	}
	return &Dispatcher{
		Folders:             cfg.Folders,
		Backup:              cfg.Backup,
		Commands:            cmds,
		MCP:                 cfg.MCP,
		Browser:             cfg.Browser,
		Skills:              cfg.Skills,
		Attachments:         cfg.Attachments,
		Drive:               cfg.Drive,
		CUA:                 cfg.CUA,
		EnableRemoteCommand: cfg.EnableRemoteCommand,
		EnablePythonTool:    cfg.EnablePythonTool,
		RunPythonTimeout:    cfg.RunPythonTimeout,
		NetworkPolicy:       cfg.NetworkPolicy,
		Logger:              logger,
	}
}

// IsParallelSafeTool reports whether toolName is a stateless read-only tool
// that can execute concurrently with adjacent parallel-safe calls.
func IsParallelSafeTool(toolName string) bool {
	switch canonicalToolName(toolName) {
	case "ListDir", "ViewFile", "FindByName", "GrepSearch", "FindFolders", "ListMcpServers", "CommandStatus":
		return true
	default:
		return false
	}
}

// Dispatch executes toolName (PascalCase or snake_case) and always returns a soft ToolResult.
func (d *Dispatcher) Dispatch(ctx context.Context, execCtx ExecContext, toolName string, args map[string]any) ToolResult {
	if args == nil {
		args = map[string]any{}
	}
	if cua.IsToolName(toolName) {
		if d.CUA == nil {
			return ToolResult{Data: cua.MakeErrorStruct(cua.NormalizeToolName(toolName), cua.ErrCodeUnsupportedPlatform, "computer use is disabled on this device")}
		}
		return d.CUA.Execute(ctx, execCtx, toolName, args)
	}
	switch canonicalToolName(toolName) {
	case "ListDir":
		return d.handleListDir(execCtx, args)
	case "ViewFile":
		return d.handleViewFile(ctx, execCtx, args)
	case "WriteToFile":
		return d.handleWriteToFile(ctx, execCtx, args)
	case "ReplaceFileContent":
		return d.handleReplaceFileContent(ctx, execCtx, args)
	case "MultiReplaceFileContent":
		return d.handleMultiReplaceFileContent(ctx, execCtx, args)
	case "FindByName":
		return d.handleFindByName(execCtx, args)
	case "GrepSearch":
		return d.handleGrepSearch(ctx, execCtx, args)
	case "RunCommand":
		return d.handleRunCommand(ctx, execCtx, args)
	case "CommandStatus":
		return d.handleCommandStatus(ctx, execCtx, args)
	case "SendCommandInput":
		return d.handleSendCommandInput(ctx, execCtx, args)
	case "RunPython":
		return d.handleRunPython(ctx, execCtx, args)
	case "FindFolders":
		return d.handleFindFolders(execCtx, args)
	case "ConnectFolders":
		return d.handleConnectFolders(execCtx, args)
	case "ListMcpServers":
		return d.handleListMcpServers(ctx, execCtx, args)
	case "ExecuteMcp":
		return d.handleExecuteMcp(ctx, execCtx, args)
	case "BrowserListPages":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.ListPages(ctx, execCtx, args)
	case "BrowserNewPage":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.NewPage(ctx, execCtx, args)
	case "BrowserSelectPage":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.SelectPage(ctx, execCtx, args)
	case "BrowserNavigate":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.Navigate(ctx, execCtx, args)
	case "BrowserSnapshot":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.Snapshot(ctx, execCtx, args)
	case "BrowserFind":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.Find(ctx, execCtx, args)
	case "BrowserScroll":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.Scroll(ctx, execCtx, args)
	case "BrowserClick":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.Click(ctx, execCtx, args)
	case "BrowserFill":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.Fill(ctx, execCtx, args)
	case "BrowserFillForm":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.FillForm(ctx, execCtx, args)
	case "BrowserWaitFor":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.WaitFor(ctx, execCtx, args)
	case "BrowserHandleDialog":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.HandleDialog(ctx, execCtx, args)
	case "BrowserEvaluateScript":
		if d.Browser == nil {
			return SoftError("Browser tools are unavailable on this Linux device.")
		}
		return d.Browser.EvaluateScript(ctx, execCtx, args)
	case "InstallCloudSkill":
		if d.Skills == nil {
			return SoftError("Cloud skills are unavailable on this Linux device.")
		}
		return d.Skills.InstallCloudSkill(ctx, execCtx, args)
	case "PackageAndUploadSkill":
		if d.Skills == nil {
			return SoftError("Cloud skills are unavailable on this Linux device.")
		}
		return d.Skills.PackageAndUploadSkill(ctx, execCtx, d.Folders, args)
	case "DownloadFromDrive":
		if d.Drive == nil {
			return SoftError("Failed to download the file from Drive: Google Drive is unavailable on this device.")
		}
		return d.Drive.DownloadFromDrive(ctx, execCtx, args)
	case "ExportFromDrive":
		if d.Drive == nil {
			return SoftError("Failed to export the file from Drive: Google Drive is unavailable on this device.")
		}
		return d.Drive.ExportFromDrive(ctx, execCtx, args)
	case "UploadToDrive":
		if d.Drive == nil {
			return SoftError("Failed to upload the file to Drive: Google Drive is unavailable on this device.")
		}
		return d.Drive.UploadToDrive(ctx, execCtx, args)
	default:
		return SoftError("Tool %q is not implemented on this Linux device.", toolName)
	}
}

func (d *Dispatcher) handleListMcpServers(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if d.MCP == nil {
		return ToolResult{Data: map[string]any{"servers": []any{}}}
	}
	serverFilter, _ := ArgString(args, "ServerName", "server_name")
	return ToolResult{Data: d.MCP.ListServers(ctx, execCtx.ChatID, serverFilter)}
}

func (d *Dispatcher) handleExecuteMcp(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	serverName, ok := ArgString(args, "ServerName", "server_name")
	if !ok || strings.TrimSpace(serverName) == "" {
		return SoftError("Missing required parameter: ServerName")
	}
	toolName, ok := ArgString(args, "ToolName", "tool_name")
	if !ok || strings.TrimSpace(toolName) == "" {
		return SoftError("Missing required parameter: ToolName")
	}
	mcpArgs, err := parseMcpArguments(args)
	if err != nil {
		return SoftError("Failed to parse Arguments: %v", err)
	}
	destructiveHint, _ := ArgBool(args, "destructiveHint", "destructive_hint")
	if d.MCP == nil {
		return SoftError("Unknown MCP server: '%s'. Use list_mcp to see available servers.", strings.TrimSpace(serverName))
	}
	return d.MCP.ExecuteToolWithExecContext(ctx, execCtx, strings.TrimSpace(serverName), strings.TrimSpace(toolName), mcpArgs, destructiveHint)
}

func parseMcpArguments(args map[string]any) (map[string]any, error) {
	rawVal, exists := args["Arguments"]
	if !exists {
		rawVal, exists = args["arguments"]
	}
	if !exists || rawVal == nil {
		return map[string]any{}, nil
	}
	switch x := rawVal.(type) {
	case map[string]any:
		return x, nil
	case string:
		trimmed := strings.TrimSpace(x)
		if trimmed == "" {
			return map[string]any{}, nil
		}
		var parsed map[string]any
		if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
			return nil, err
		}
		if parsed == nil {
			return map[string]any{}, nil
		}
		return parsed, nil
	default:
		return nil, errors.New("expected JSON object or object map")
	}
}

func canonicalToolName(name string) string {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "listdir", "list_dir":
		return "ListDir"
	case "viewfile", "view_file", "readfile", "read_file":
		return "ViewFile"
	case "writetofile", "write_to_file":
		return "WriteToFile"
	case "replacefilecontent", "replace_file_content":
		return "ReplaceFileContent"
	case "multireplacefilecontent", "multi_replace_file_content":
		return "MultiReplaceFileContent"
	case "findbyname", "find_by_name":
		return "FindByName"
	case "grepsearch", "grep_search":
		return "GrepSearch"
	case "runcommand", "run_command":
		return "RunCommand"
	case "commandstatus", "command_status":
		return "CommandStatus"
	case "sendcommandinput", "send_command_input":
		return "SendCommandInput"
	case "runpython", "run_python":
		return "RunPython"
	case "findfolders", "find_folders":
		return "FindFolders"
	case "connectfolders", "connect_folders":
		return "ConnectFolders"
	case "downloadfromdrive", "download_from_drive":
		return "DownloadFromDrive"
	case "exportfromdrive", "export_from_drive":
		return "ExportFromDrive"
	case "uploadtodrive", "upload_to_drive":
		return "UploadToDrive"
	case "listmcp", "list_mcp", "listmcpservers", "list_mcp_servers":
		return "ListMcpServers"
	case "executemcp", "execute_mcp", "runmcptool", "run_mcp_tool":
		return "ExecuteMcp"
	case "browserlistpages", "browser_list_pages":
		return "BrowserListPages"
	case "browsernewpage", "browser_new_page":
		return "BrowserNewPage"
	case "browserselectpage", "browser_select_page":
		return "BrowserSelectPage"
	case "browsernavigate", "browser_navigate":
		return "BrowserNavigate"
	case "browsersnapshot", "browser_snapshot":
		return "BrowserSnapshot"
	case "browserfind", "browser_find":
		return "BrowserFind"
	case "browserscroll", "browser_scroll":
		return "BrowserScroll"
	case "browserclick", "browser_click":
		return "BrowserClick"
	case "browserfill", "browser_fill":
		return "BrowserFill"
	case "browserfillform", "browser_fill_form":
		return "BrowserFillForm"
	case "browserwaitfor", "browser_wait_for":
		return "BrowserWaitFor"
	case "browserhandledialog", "browser_handle_dialog":
		return "BrowserHandleDialog"
	case "browserevaluatescript", "browser_evaluate_script":
		return "BrowserEvaluateScript"
	case "installcloudskill", "install_cloud_skill":
		return "InstallCloudSkill"
	case "packageanduploadskill", "package_and_upload_skill":
		return "PackageAndUploadSkill"
	default:
		return name
	}
}

func (d *Dispatcher) authorize(execCtx ExecContext, raw string) (string, error) {
	if d.Folders == nil {
		return "", errors.New("no sandbox for this chat")
	}
	return d.Folders.AuthorizePath(execCtx.AccountKey, execCtx.ChatID, raw)
}

func (d *Dispatcher) skillCacheDir() string {
	if d.Skills == nil {
		return ""
	}
	cacheDir := d.Skills.CacheDir()
	if cacheDir == "" {
		return ""
	}
	st, err := os.Stat(cacheDir)
	if err != nil || !st.IsDir() {
		return ""
	}
	return cacheDir
}

func (d *Dispatcher) authorizeReadOnly(execCtx ExecContext, raw string) (string, error) {
	resolved, err := d.authorize(execCtx, raw)
	if err == nil {
		return resolved, nil
	}
	if cacheDir := d.skillCacheDir(); cacheDir != "" {
		if canon, rerr := ResolveCanonical(raw); rerr == nil && IsWithin(cacheDir, canon) {
			return canon, nil
		}
	}
	return "", err
}

func (d *Dispatcher) verifyReadOnlyPath(execCtx ExecContext, realPath string) error {
	if d.Folders == nil {
		return errors.New("no sandbox for this chat")
	}
	err := d.Folders.VerifyResolvedPath(execCtx.AccountKey, execCtx.ChatID, realPath)
	if err == nil {
		return nil
	}
	if cacheDir := d.skillCacheDir(); cacheDir != "" && IsWithin(cacheDir, filepath.Clean(realPath)) {
		return nil
	}
	return err
}

func (d *Dispatcher) handleListDir(execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "DirectoryPath", "directory_path")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required argument: DirectoryPath")
	}
	dirPath, err := d.authorizeReadOnly(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}
	entries, err := os.ReadDir(dirPath)
	if err != nil {
		return SoftError("Failed to read directory %s: %v", dirPath, err)
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].Name() < entries[j].Name()
	})

	var lines []string
	truncated := false
	for _, entry := range entries {
		if len(lines) >= maxListDirEntries {
			truncated = true
			break
		}
		if entry.IsDir() {
			lines = append(lines, fmt.Sprintf("Directory\t%s\t0", entry.Name()))
			continue
		}
		var sz int64
		if info, err := entry.Info(); err == nil {
			sz = info.Size()
		}
		lines = append(lines, fmt.Sprintf("File\t%s\t%d", entry.Name(), sz))
	}
	if truncated {
		lines = append(lines, fmt.Sprintf("...listing truncated at %d entries", maxListDirEntries))
	}
	return ToolResult{Data: map[string]any{"output": strings.Join(lines, "\n")}}
}

func (d *Dispatcher) handleViewFile(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "AbsolutePath", "absolute_path", "Path", "path")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required argument: AbsolutePath")
	}
	target, err := d.authorizeReadOnly(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}
	var verifyFn func(string) error
	if d.Folders != nil {
		verifyFn = func(realPath string) error {
			return d.verifyReadOnlyPath(execCtx, realPath)
		}
	}

	startLine, hasStart := ArgInt(args, "StartLine", "start_line")
	endLine, hasEnd := ArgInt(args, "EndLine", "end_line")
	if hasStart || hasEnd {
		reqStart := startLine
		if !hasStart || reqStart < 1 {
			reqStart = 1
		}
		if res, handled, serr := safeStreamViewTextSlice(target, verifyFn, reqStart, endLine, hasEnd); serr != nil {
			return SoftError("Failed to open file %s: %v", target, serr)
		} else if handled {
			return res
		}
	}

	data, err := safeReadFile(target, verifyFn, maxAttachmentFileBytes)
	if err != nil {
		var tooLarge *fileTooLargeError
		if errors.As(err, &tooLarge) {
			return SoftError("File %s is too large to view (%d bytes; maximum is %d bytes). Pass StartLine/EndLine to stream a slice, or use run_command (e.g. head, tail, or sed).", target, tooLarge.size, tooLarge.limit)
		}
		return SoftError("Failed to open file %s: %v", target, err)
	}

	if mimeType, isMultimodal := DetectMultimodalMime(target, data); isMultimodal {
		attMgr := d.Attachments
		if attMgr == nil {
			attMgr = &AttachmentManager{logger: d.Logger}
		}
		att, meta, attErr := attMgr.BuildAttachment(ctx, data, mimeType, filepath.Base(target), proto.FileSourceToolGenerated)
		if attErr != nil {
			return SoftError("Failed to upload the file to the server: %v", attErr)
		}
		resData := map[string]any{
			"file_name":  att.Name,
			"mime_type":  att.MimeType,
			"size_bytes": len(data),
		}
		if att.BlobID != "" {
			resData["blob_id"] = att.BlobID
		}
		if meta.Resized {
			resData["resized"] = true
			resData["original_width"] = meta.OriginalWidth
			resData["original_height"] = meta.OriginalHeight
			resData["width"] = meta.Width
			resData["height"] = meta.Height
			resData["note"] = fmt.Sprintf(
				"The attached image is a downscaled copy: %dx%d (%d bytes). The original file is %dx%d (%d bytes), and is unchanged on disk.",
				meta.Width, meta.Height, meta.FinalBytes, meta.OriginalWidth, meta.OriginalHeight, meta.OriginalBytes,
			)
		}
		return ToolResult{
			Data:        resData,
			Attachments: []ToolAttachment{att},
		}
	}

	if len(data) > maxViewFileBytes {
		return SoftError("File %s is too large to view (%d bytes; maximum is %d bytes). Pass StartLine/EndLine to stream a slice, or use run_command (e.g. head, tail, or sed).", target, len(data), maxViewFileBytes)
	}
	if decoded, isUTF16 := decodeUTF16(data); isUTF16 {
		data = decoded
	} else {
		data = bytes.TrimPrefix(data, []byte{0xEF, 0xBB, 0xBF})
	}
	if isBinaryData(data) {
		return ToolResult{Data: map[string]any{
			"content": fmt.Sprintf("[binary or non-text file (%d bytes); cannot render as UTF-8 text]", len(data)),
		}}
	}

	rawLines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	if len(rawLines) > 0 && rawLines[len(rawLines)-1] == "" {
		rawLines = rawLines[:len(rawLines)-1]
	}

	if !hasStart || startLine < 1 {
		startLine = 1
	}
	if !hasEnd || endLine > len(rawLines) || endLine <= 0 {
		endLine = len(rawLines)
	}
	return viewTextPage(rawLines, startLine, endLine)
}

// ViewFile's existing wire arguments are line numbers. For a line that cannot
// fit on one page, return an opaque positive StartLine cursor instead of silently
// skipping its tail. Bit 30 is beyond every real line in a <=4 MiB text file;
// 22 bits for the zero-based line and 8 for the page fit in signed int32 and
// round-trip exactly through JSON/proto numbers. EndLine stays a physical line.
const (
	viewCursorBase = 1 << 30
	viewPageStride = 1 << 8
	viewPageBytes  = maxViewBytes - 160 // reserve the label and continuation hint
)

func viewTextPage(lines []string, start, end int) ToolResult {
	empty := ToolResult{Data: map[string]any{"content": ""}}
	page := 0
	if start >= viewCursorBase {
		token := start - viewCursorBase
		start, page = token/viewPageStride+1, token%viewPageStride
		if page == 0 || start > len(lines) || page*viewPageBytes >= len(lines[start-1]) {
			return empty
		}
	}
	if start > len(lines) {
		return empty
	}
	if end < start {
		return SoftError("EndLine (%d) must be >= StartLine (%d)", end, start)
	}

	var out strings.Builder
	for ln := start; ln <= end; ln++ {
		line := lines[ln-1]
		if ln == start && len(line) > viewPageBytes {
			// Both sides compute the same UTF-8 boundary, even after a split
			// inside a multibyte rune. Offsets refer to decoded text, not disk bytes.
			from := len(truncateUTF8Bytes(line, page*viewPageBytes))
			to := len(truncateUTF8Bytes(line, (page+1)*viewPageBytes))
			if to < len(line) {
				next := viewCursorBase + (ln-1)*viewPageStride + page + 1
				fmt.Fprintf(&out, "%4d: %s\n[...line %d continues; use StartLine=%d with the same EndLine]", ln, line[from:to], ln, next)
				return ToolResult{Data: map[string]any{"content": out.String(), "next_start_line": next}}
			}
			line = line[from:]
		}
		if ln-start >= maxViewLines || (ln > start && out.Len()+len(line)+10 > viewPageBytes) {
			fmt.Fprintf(&out, "[...truncated: at most %d lines or %d bytes per call; continue from StartLine=%d]", maxViewLines, maxViewBytes, ln)
			return ToolResult{Data: map[string]any{"content": out.String(), "next_start_line": ln}}
		}
		fmt.Fprintf(&out, "%4d: %s\n", ln, line)
	}
	return ToolResult{Data: map[string]any{"content": out.String()}}
}

func (d *Dispatcher) handleWriteToFile(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "TargetFile", "target_file")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required argument: TargetFile")
	}
	target, err := d.authorize(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}

	var data []byte
	var streamedTmpPath string
	var streamedBytes int64
	if dlURI, hasDL := ArgString(args, "DownloadUri", "download_uri"); hasDL && strings.TrimSpace(dlURI) != "" {
		attMgr := d.Attachments
		if attMgr == nil {
			attMgr = NewAttachmentManager(nil, d.Logger)
		}
		tmpPath, n, dlErr := attMgr.DownloadChatAttachmentToTempFile(ctx, dlURI)
		if dlErr != nil {
			if strings.HasPrefix(dlErr.Error(), "Invalid DownloadUri:") {
				return SoftError("%s", dlErr.Error())
			}
			return SoftError("[WriteFileTool] Failed to download file content: %v", dlErr)
		}
		streamedTmpPath = tmpPath
		streamedBytes = n
		defer os.Remove(streamedTmpPath)
	} else if b64, hasB64 := ArgString(args, "Base64Content", "base64_content"); hasB64 && b64 != "" {
		decoded, decErr := base64.StdEncoding.DecodeString(b64)
		if decErr != nil {
			return SoftError("Invalid Base64Content: failed to decode Base64 data.")
		}
		data = decoded
	} else if content, hasContent := ArgString(args, "Content", "content", "CodeContent", "code_content"); hasContent {
		data = []byte(content)
	} else {
		return SoftError("Missing required parameter: Content")
	}

	overwrite, _ := ArgBool(args, "Overwrite", "overwrite")
	ignoreBackup, _ := ArgBool(args, "IgnoreBackupFailure", "ignore_backup_failure")

	if ctx != nil && ctx.Err() != nil {
		return SoftError("Operation canceled: %v", ctx.Err())
	}
	if _, statErr := os.Stat(target); statErr == nil {
		if !overwrite {
			return SoftError("%s already exists. Set Overwrite to true to overwrite, or use a different path.", target)
		}
		if d.Backup != nil {
			if berr := d.Backup.SaveOriginal("write_to_file", execCtx.AccountKey, execCtx.ChatID, target, ignoreBackup); berr != nil {
				return SoftError("Failed to create backup: %v", berr)
			}
		}
	}
	if ctx != nil && ctx.Err() != nil {
		return SoftError("Operation canceled: %v", ctx.Err())
	}

	parent := filepath.Dir(target)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return SoftError("Failed to create parent directory for %s: %v", target, err)
	}
	if streamedTmpPath != "" {
		src, err := os.Open(streamedTmpPath)
		if err != nil {
			return SoftError("Failed to write to file %s: %v", target, err)
		}
		_, writeErr := atomicWriteFileFromReaderPreserveMode(target, src, 0o644)
		_ = src.Close()
		if writeErr != nil {
			return SoftError("Failed to write to file %s: %v", target, writeErr)
		}
		return ToolResult{Data: map[string]any{
			"result": fmt.Sprintf("Successfully wrote %d bytes to %s", streamedBytes, target),
		}}
	}
	if err := atomicWriteFilePreserveMode(target, data, 0o644); err != nil {
		return SoftError("Failed to write to file %s: %v", target, err)
	}
	return ToolResult{Data: map[string]any{
		"result": fmt.Sprintf("Successfully wrote %d bytes to %s", len(data), target),
	}}
}

type editChunk struct {
	startLine     int
	endLine       int
	target        string
	replacement   string
	allowMultiple bool
}

func (d *Dispatcher) handleReplaceFileContent(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "TargetFile", "target_file")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required parameter: TargetFile")
	}
	targetContent, ok := ArgString(args, "TargetContent", "target_content")
	if !ok {
		return SoftError("Missing required parameter: TargetContent")
	}
	if targetContent == "" {
		return SoftError("TargetContent is empty. Give the exact existing text to replace, or use write_to_file to rewrite the whole file.")
	}
	replContent, ok := ArgString(args, "ReplacementContent", "replacement_content")
	if !ok {
		return SoftError("Missing required parameter: ReplacementContent")
	}
	startLine, _ := ArgInt(args, "StartLine", "start_line")
	endLine, _ := ArgInt(args, "EndLine", "end_line")
	allowMultiple, _ := ArgBool(args, "AllowMultiple", "allow_multiple")
	ignoreBackup, _ := ArgBool(args, "IgnoreBackupFailure", "ignore_backup_failure")

	target, err := d.authorize(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return SoftError("Failed to edit file: %v", err)
	}

	text, meta, err := decodeEditableText(raw)
	if err != nil {
		return SoftError("Failed to edit file: %v", err)
	}
	updated, summary, err := applyEditChunksDetailed(text, []editChunk{{
		startLine:     startLine,
		endLine:       endLine,
		target:        targetContent,
		replacement:   replContent,
		allowMultiple: allowMultiple,
	}})
	if err != nil {
		return SoftError("Failed to edit file: %v", err)
	}
	if ctx != nil && ctx.Err() != nil {
		return SoftError("Operation canceled: %v", ctx.Err())
	}
	if d.Backup != nil {
		if berr := d.Backup.SaveOriginal("replace_file_content", execCtx.AccountKey, execCtx.ChatID, target, ignoreBackup); berr != nil {
			return SoftError("Failed to create backup: %v", berr)
		}
	}
	if ctx != nil && ctx.Err() != nil {
		return SoftError("Operation canceled: %v", ctx.Err())
	}
	if err := atomicWriteFilePreserveMode(target, encodeEditableText(updated, meta), 0o644); err != nil {
		return SoftError("Failed to edit file: %v", err)
	}
	out := map[string]any{
		"success":      true,
		"path":         target,
		"replacements": summary.Replacements,
		"total_lines":  summary.TotalLines,
		"line_delta":   summary.LineDelta,
	}
	if len(summary.Ranges) == 1 {
		out["edited_start_line"] = summary.Ranges[0].StartLine
		out["edited_end_line"] = summary.Ranges[0].EndLine
	}
	if len(summary.Ranges) > 0 {
		out["edited_ranges"] = formatEditedRanges(summary.Ranges)
	}
	return ToolResult{Data: out}
}

func (d *Dispatcher) handleMultiReplaceFileContent(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	rawPath, ok := ArgString(args, "TargetFile", "target_file")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required parameter: TargetFile")
	}
	chunks, err := parseReplacementChunks(args)
	if err != nil {
		return SoftError("%v", err)
	}
	ignoreBackup, _ := ArgBool(args, "IgnoreBackupFailure", "ignore_backup_failure")

	target, err := d.authorize(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return SoftError("Failed to apply multi-replace: %v", err)
	}
	text, meta, err := decodeEditableText(raw)
	if err != nil {
		return SoftError("Failed to apply multi-replace: %v", err)
	}
	updated, summary, err := applyEditChunksDetailed(text, chunks)
	if err != nil {
		return SoftError("Failed to apply multi-replace: %v", err)
	}
	if ctx != nil && ctx.Err() != nil {
		return SoftError("Operation canceled: %v", ctx.Err())
	}
	if d.Backup != nil {
		if berr := d.Backup.SaveOriginal("multi_replace_file_content", execCtx.AccountKey, execCtx.ChatID, target, ignoreBackup); berr != nil {
			return SoftError("Failed to create backup: %v", berr)
		}
	}
	if ctx != nil && ctx.Err() != nil {
		return SoftError("Operation canceled: %v", ctx.Err())
	}
	if err := atomicWriteFilePreserveMode(target, encodeEditableText(updated, meta), 0o644); err != nil {
		return SoftError("Failed to apply multi-replace: %v", err)
	}
	out := map[string]any{
		"success":            true,
		"path":               target,
		"total_chunks":       len(chunks),
		"total_replacements": summary.Replacements,
		"total_lines":        summary.TotalLines,
		"line_delta":         summary.LineDelta,
	}
	if len(summary.Ranges) == 1 {
		out["edited_start_line"] = summary.Ranges[0].StartLine
		out["edited_end_line"] = summary.Ranges[0].EndLine
	}
	if len(summary.Ranges) > 0 {
		out["edited_ranges"] = formatEditedRanges(summary.Ranges)
	}
	return ToolResult{Data: out}
}

func parseReplacementChunks(args map[string]any) ([]editChunk, error) {
	rawVal, exists := args["ReplacementChunks"]
	if !exists {
		rawVal, exists = args["replacement_chunks"]
	}
	if !exists || rawVal == nil {
		return nil, errors.New("Missing required parameter: ReplacementChunks")
	}
	var rawSlice []any
	switch x := rawVal.(type) {
	case string:
		if strings.TrimSpace(x) == "" {
			return nil, errors.New("Missing required parameter: ReplacementChunks")
		}
		if err := json.Unmarshal([]byte(x), &rawSlice); err != nil {
			return nil, fmt.Errorf("Invalid format for ReplacementChunks: not a JSON array (%v)", err)
		}
	case []any:
		rawSlice = x
	case []map[string]any:
		for _, m := range x {
			rawSlice = append(rawSlice, m)
		}
	default:
		return nil, errors.New("Invalid format for ReplacementChunks. Expected a JSON array.")
	}
	if len(rawSlice) == 0 {
		return nil, errors.New("ReplacementChunks is empty. Expected a JSON array.")
	}

	out := make([]editChunk, 0, len(rawSlice))
	for i, item := range rawSlice {
		m, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("Invalid format for ReplacementChunks: chunk %d is not an object.", i)
		}
		tc, hasTC := ArgString(m, "TargetContent", "target_content")
		if !hasTC {
			return nil, fmt.Errorf("Invalid format for ReplacementChunks: chunk %d has no TargetContent.", i)
		}
		if tc == "" {
			return nil, fmt.Errorf("TargetContent of chunk %d is empty. Give the exact existing text to replace.", i)
		}
		rc, hasRC := ArgString(m, "ReplacementContent", "replacement_content")
		if !hasRC {
			return nil, fmt.Errorf("Invalid format for ReplacementChunks: chunk %d has no ReplacementContent.", i)
		}
		sl, _ := ArgInt(m, "StartLine", "start_line")
		el, _ := ArgInt(m, "EndLine", "end_line")
		am, _ := ArgBool(m, "AllowMultiple", "allow_multiple")
		out = append(out, editChunk{
			startLine:     sl,
			endLine:       el,
			target:        tc,
			replacement:   rc,
			allowMultiple: am,
		})
	}
	return out, nil
}

type byteSpan struct {
	start int
	end   int
	repl  string
}

type textFileEncoding int

const (
	textEncodingUTF8 textFileEncoding = iota
	textEncodingUTF16LE
	textEncodingUTF16BE
)

type textFileMeta struct {
	encoding textFileEncoding
	hasBOM   bool
}

func decodeUTF16Strict(raw []byte, le bool, hasBOM bool) (string, error) {
	body := raw
	if hasBOM {
		if len(raw) < 2 {
			return "", fmt.Errorf("truncated UTF-16 BOM")
		}
		body = raw[2:]
	}
	if len(body)%2 != 0 {
		return "", fmt.Errorf("invalid UTF-16 file: odd byte length")
	}
	units := make([]uint16, len(body)/2)
	for i := range units {
		if le {
			units[i] = uint16(body[2*i]) | uint16(body[2*i+1])<<8
		} else {
			units[i] = uint16(body[2*i])<<8 | uint16(body[2*i+1])
		}
	}
	for i := 0; i < len(units); i++ {
		u := units[i]
		if u >= 0xD800 && u <= 0xDBFF {
			if i+1 >= len(units) || units[i+1] < 0xDC00 || units[i+1] > 0xDFFF {
				return "", fmt.Errorf("invalid UTF-16 file: unpaired high surrogate")
			}
			i++
		} else if u >= 0xDC00 && u <= 0xDFFF {
			return "", fmt.Errorf("invalid UTF-16 file: unpaired low surrogate")
		}
	}
	return string(utf16.Decode(units)), nil
}

func decodeEditableText(raw []byte) (string, textFileMeta, error) {
	var meta textFileMeta
	var text string

	switch {
	case len(raw) >= 2 && raw[0] == 0xFF && raw[1] == 0xFE:
		meta.encoding = textEncodingUTF16LE
		meta.hasBOM = true
		s, err := decodeUTF16Strict(raw, true, true)
		if err != nil {
			return "", meta, err
		}
		text = s
	case len(raw) >= 2 && raw[0] == 0xFE && raw[1] == 0xFF:
		meta.encoding = textEncodingUTF16BE
		meta.hasBOM = true
		s, err := decodeUTF16Strict(raw, false, true)
		if err != nil {
			return "", meta, err
		}
		text = s
	case len(raw) >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF:
		meta.encoding = textEncodingUTF8
		meta.hasBOM = true
		text = string(raw[3:])
	default:
		if _, ok := decodeUTF16(raw); ok {
			// Detect endianness of BOM-less UTF-16 by counting NULs in even vs odd positions.
			evenNulls, oddNulls := 0, 0
			for i := 0; i+1 < len(raw) && i < 256; i += 2 {
				if raw[i] == 0 {
					evenNulls++
				}
				if raw[i+1] == 0 {
					oddNulls++
				}
			}
			le := evenNulls <= oddNulls
			if le {
				meta.encoding = textEncodingUTF16LE
			} else {
				meta.encoding = textEncodingUTF16BE
			}
			s, err := decodeUTF16Strict(raw, le, false)
			if err != nil {
				return "", meta, err
			}
			text = s
		} else {
			meta.encoding = textEncodingUTF8
			text = string(raw)
		}
	}

	if isBinaryData([]byte(text)) {
		return "", meta, fmt.Errorf("cannot edit binary or non-text file")
	}
	if meta.encoding == textEncodingUTF16LE || meta.encoding == textEncodingUTF16BE {
		if !bytes.Equal(encodeEditableText(text, meta), raw) {
			return "", meta, fmt.Errorf("cannot losslessly edit UTF-16 file")
		}
	}
	return text, meta, nil
}

func encodeEditableText(text string, meta textFileMeta) []byte {
	switch meta.encoding {
	case textEncodingUTF16LE:
		units := utf16.Encode([]rune(text))
		out := make([]byte, 0, len(units)*2+2)
		if meta.hasBOM {
			out = append(out, 0xFF, 0xFE)
		}
		for _, u := range units {
			out = append(out, byte(u), byte(u>>8))
		}
		return out
	case textEncodingUTF16BE:
		units := utf16.Encode([]rune(text))
		out := make([]byte, 0, len(units)*2+2)
		if meta.hasBOM {
			out = append(out, 0xFE, 0xFF)
		}
		for _, u := range units {
			out = append(out, byte(u>>8), byte(u))
		}
		return out
	default:
		if meta.hasBOM {
			out := make([]byte, 0, len(text)+3)
			out = append(out, 0xEF, 0xBB, 0xBF)
			out = append(out, text...)
			return out
		}
		return []byte(text)
	}
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	n := maxBytes
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// The match view uses LF offsets. Only CRLFs introduce a difference from
// the original bytes. Index them once per file, not once per chunk or byte.
type editSource struct {
	raw, text  string
	lineStarts []int
	crlf       []int // positions of normalized newlines which had a CR
}

func newEditSource(raw string) editSource {
	s := editSource{raw: raw, text: strings.ReplaceAll(raw, "\r\n", "\n")}
	s.lineStarts = computeLineStarts(s.text)
	if removed := len(raw) - len(s.text); removed > 0 {
		s.crlf = make([]int, 0, removed)
		for off := 0; len(s.crlf) < removed; {
			pos := off + strings.Index(raw[off:], "\r\n")
			s.crlf = append(s.crlf, pos-len(s.crlf))
			off = pos + 2
		}
	}
	return s
}

func (s editSource) rawOffset(pos int) int {
	return pos + sort.SearchInts(s.crlf, pos)
}

// In mixed-ending files, match complete unchanged lines before assigning the
// breaks in each changed gap. Repeated lines consume the earliest occurrence
// still in source order. No whole-file diff or per-byte lookup table.
func (s editSource) replacement(start, end int, repl string) string {
	if len(s.crlf) == 0 || !strings.Contains(repl, "\n") {
		return repl
	}
	if len(s.crlf) == len(s.lineStarts) || (len(s.crlf) == len(s.lineStarts)-1 && !strings.HasSuffix(s.text, "\n")) {
		return strings.ReplaceAll(repl, "\n", "\r\n")
	}

	positions := make(map[string][]int)
	pos := start
	for line := range strings.SplitAfterSeq(s.text[start:end], "\n") {
		if strings.HasSuffix(line, "\n") {
			positions[line] = append(positions[line], pos)
		}
		pos += len(line)
	}

	var b strings.Builder
	pending := 0
	for line := range strings.SplitAfterSeq(repl, "\n") {
		offsets := positions[line]
		for len(offsets) > 0 && offsets[0] < start {
			offsets = offsets[1:]
		}
		if len(offsets) == 0 {
			delete(positions, line)
			pending += len(line)
			continue
		}
		anchor := offsets[0]
		positions[line] = offsets[1:]
		s.writeChanged(&b, start, anchor, repl[:pending])
		start = anchor + len(line)
		b.WriteString(s.raw[s.rawOffset(anchor):s.rawOffset(start)])
		repl = repl[pending+len(line):]
		pending = 0
	}
	s.writeChanged(&b, start, end, repl)
	return b.String()
}

// Pair changed breaks in order, repeating the last one for extra lines rather
// than borrowing from an unchanged anchor. For a pure insertion use the local
// line, falling back to the previous ending at an unterminated EOF.
func (s editSource) writeChanged(b *strings.Builder, start, end int, repl string) {
	first := start
	crlf := false
	for {
		line, rest, found := strings.Cut(repl, "\n")
		if !found {
			b.WriteString(repl)
			return
		}
		nl := strings.IndexByte(s.text[start:end], '\n')
		if nl < 0 {
			if start == first {
				next := sort.SearchInts(s.lineStarts, start+1)
				nl = len(s.text) - 1
				if next < len(s.lineStarts) {
					nl = s.lineStarts[next] - 1
				} else if !strings.HasSuffix(s.text, "\n") {
					nl = s.lineStarts[next-1] - 1
				}
				crlf = nl >= 0 && s.raw[s.rawOffset(nl)] == '\r'
			}
			if crlf {
				repl = strings.ReplaceAll(repl, "\n", "\r\n")
			}
			b.WriteString(repl)
			return
		}
		nl += start
		crlf = s.raw[s.rawOffset(nl)] == '\r'
		b.WriteString(line)
		if crlf {
			b.WriteByte('\r')
		}
		b.WriteByte('\n')
		start, repl = nl+1, rest
	}
}

type editedLineRange struct {
	StartLine int
	EndLine   int
	LineDelta int
}

type editSummary struct {
	Replacements int
	TotalLines   int
	LineDelta    int
	Ranges       []editedLineRange
}

const maxReturnedEditRanges = 20

func formatEditedRanges(ranges []editedLineRange) []map[string]any {
	n := len(ranges)
	if n > maxReturnedEditRanges {
		n = maxReturnedEditRanges
	}
	out := make([]map[string]any, 0, n)
	for i := 0; i < n; i++ {
		r := ranges[i]
		out = append(out, map[string]any{
			"start_line": r.StartLine,
			"end_line":   r.EndLine,
			"line_delta": r.LineDelta,
		})
	}
	return out
}

func countLogicalLines(s string) int {
	if s == "" {
		return 0
	}
	n := strings.Count(s, "\n")
	if strings.HasSuffix(s, "\n") {
		return n
	}
	return n + 1
}

func applyEditChunks(content string, chunks []editChunk) (string, int, error) {
	updated, summary, err := applyEditChunksDetailed(content, chunks)
	return updated, summary.Replacements, err
}

func applyEditChunksDetailed(content string, chunks []editChunk) (string, editSummary, error) {
	source := newEditSource(content)
	lineStarts := source.lineStarts
	totalLines := len(lineStarts)

	var spans []byteSpan

	for i, ch := range chunks {
		winStart := 0
		winEnd := len(source.text)
		if ch.startLine > 0 {
			if ch.startLine > totalLines {
				return "", editSummary{}, fmt.Errorf("chunk %d StartLine %d exceeds file line count %d", i, ch.startLine, totalLines)
			}
			winStart = lineStarts[ch.startLine-1]
		}
		if ch.endLine > 0 {
			if ch.endLine < ch.startLine {
				return "", editSummary{}, fmt.Errorf("chunk %d EndLine %d < StartLine %d", i, ch.endLine, ch.startLine)
			}
			if ch.endLine < totalLines {
				winEnd = lineStarts[ch.endLine]
			}
		}

		target := strings.ReplaceAll(ch.target, "\r\n", "\n")
		repl := strings.ReplaceAll(ch.replacement, "\r\n", "\n")
		if target == "" {
			return "", editSummary{}, fmt.Errorf("TargetContent is empty for chunk %d", i)
		}
		before := len(spans)
		for off := winStart; off < winEnd; {
			idx := strings.Index(source.text[off:winEnd], target)
			if idx < 0 {
				break
			}
			if !ch.allowMultiple && len(spans) != before {
				return "", editSummary{}, fmt.Errorf("TargetContent matched multiple times in chunk %d; set AllowMultiple=true or narrow StartLine/EndLine", i)
			}
			from := off + idx
			off = from + len(target)
			spans = append(spans, byteSpan{
				start: source.rawOffset(from),
				end:   source.rawOffset(off),
				repl:  source.replacement(from, off, repl),
			})
		}
		if len(spans) == before {
			return "", editSummary{}, fmt.Errorf("TargetContent not found for chunk %d", i)
		}
	}

	sort.Slice(spans, func(i, j int) bool {
		if spans[i].start != spans[j].start {
			return spans[i].start < spans[j].start
		}
		return spans[i].end < spans[j].end
	})
	for i := 1; i < len(spans); i++ {
		if spans[i].start < spans[i-1].end {
			return "", editSummary{}, errors.New("overlapping replacement chunks")
		}
	}

	oldTotalLines := countLogicalLines(content)

	var b strings.Builder
	b.Grow(len(content))
	ranges := make([]editedLineRange, 0, len(spans))
	cur := 0
	curLine := 1
	for _, sp := range spans {
		prefix := content[cur:sp.start]
		b.WriteString(prefix)
		curLine += strings.Count(prefix, "\n")

		startLine := curLine
		oldNL := strings.Count(content[sp.start:sp.end], "\n")
		newNL := strings.Count(sp.repl, "\n")
		endLine := startLine + newNL
		if newNL > 0 && strings.HasSuffix(sp.repl, "\n") {
			endLine = startLine + newNL - 1
		}
		ranges = append(ranges, editedLineRange{
			StartLine: startLine,
			EndLine:   endLine,
			LineDelta: newNL - oldNL,
		})

		b.WriteString(sp.repl)
		curLine += newNL
		cur = sp.end
	}
	b.WriteString(content[cur:])
	updated := b.String()
	newTotalLines := countLogicalLines(updated)

	return updated, editSummary{
		Replacements: len(spans),
		TotalLines:   newTotalLines,
		LineDelta:    newTotalLines - oldTotalLines,
		Ranges:       ranges,
	}, nil
}

func computeLineStarts(s string) []int {
	starts := []int{0}
	for i := 0; i < len(s); i++ {
		if s[i] == '\n' && i+1 < len(s) {
			starts = append(starts, i+1)
		}
	}
	return starts
}

func (d *Dispatcher) isAuthorizedSymlinkTarget(execCtx ExecContext, p string) bool {
	realTarget, err := filepath.EvalSymlinks(p)
	if err != nil {
		return false
	}
	if d.Folders == nil {
		return false
	}
	return d.Folders.VerifyResolvedPath(execCtx.AccountKey, execCtx.ChatID, realTarget) == nil
}

func (d *Dispatcher) isAuthorizedSymlinkTargetReadOnly(execCtx ExecContext, p string) bool {
	realTarget, err := filepath.EvalSymlinks(p)
	if err != nil {
		return false
	}
	return d.verifyReadOnlyPath(execCtx, realTarget) == nil
}

func (d *Dispatcher) handleFindByName(execCtx ExecContext, args map[string]any) ToolResult {
	rawDir, ok := ArgString(args, "SearchDirectory", "search_directory")
	if !ok || strings.TrimSpace(rawDir) == "" {
		return SoftError("Missing required parameter: SearchDirectory")
	}
	pattern, ok := ArgString(args, "Pattern", "pattern")
	if !ok || strings.TrimSpace(pattern) == "" {
		return SoftError("Missing required parameter: Pattern")
	}
	if strings.ContainsAny(pattern, `/\`) {
		return SoftError("Invalid Pattern: use a file or folder name pattern such as *.pdf, not a path")
	}
	maxDepth, _ := ArgInt(args, "MaxDepth", "max_depth")
	typeFilter, _ := ArgString(args, "Type", "type")
	typeFilter = strings.ToLower(strings.TrimSpace(typeFilter))

	root, err := d.authorizeReadOnly(execCtx, rawDir)
	if err != nil {
		return SoftError("%v", err)
	}
	return d.findByNameBFS(execCtx, root, pattern, typeFilter, maxDepth)
}

func (d *Dispatcher) handleGrepSearch(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if ctx != nil && ctx.Err() != nil {
		return SoftError("GrepSearch canceled: %v", ctx.Err())
	}
	rawPath, ok := ArgString(args, "SearchPath", "search_path")
	if !ok || strings.TrimSpace(rawPath) == "" {
		return SoftError("Missing required parameter: SearchPath")
	}
	query, ok := ArgString(args, "Query", "query")
	if !ok || query == "" {
		return SoftError("Missing required parameter: Query")
	}
	caseInsensitive, _ := ArgBool(args, "CaseInsensitive", "case_insensitive")
	isRegex, _ := ArgBool(args, "IsRegex", "is_regex")

	root, err := d.authorizeReadOnly(execCtx, rawPath)
	if err != nil {
		return SoftError("%v", err)
	}
	info, err := os.Stat(root)
	if err != nil {
		return SoftError("Failed to read %s: %v", root, err)
	}

	var re *regexp.Regexp
	if isRegex {
		pat := query
		if caseInsensitive {
			pat = "(?i)" + pat
		}
		re, err = regexp.Compile(pat)
		if err != nil {
			return SoftError("Invalid regular expression: %v", err)
		}
	}

	var results []map[string]any
	var unreadable []string
	var skippedLarge []string
	truncated := false

	if rgResults, rgTrunc, rgOK := d.runRipgrepSearch(ctx, execCtx, root, info.IsDir(), query, caseInsensitive, isRegex); rgOK {
		if ctx != nil && ctx.Err() != nil {
			return SoftError("GrepSearch canceled: %v", ctx.Err())
		}
		results = rgResults
		truncated = rgTrunc
		unreadable, skippedLarge = d.collectSearchDiagnosticsContext(ctx, execCtx, root, info.IsDir())
	} else {
		results, unreadable, skippedLarge, truncated = d.grepSearchGoFallbackContext(ctx, execCtx, root, info.IsDir(), query, caseInsensitive, re)
	}
	if ctx != nil && ctx.Err() != nil {
		return SoftError("GrepSearch canceled: %v", ctx.Err())
	}

	out := map[string]any{
		"results":     results,
		"match_count": len(results),
		"query":       query,
	}
	if results == nil {
		out["results"] = []map[string]any{}
	}
	var notes []string
	if truncated {
		notes = append(notes, fmt.Sprintf("Results truncated at %d matches.", maxGrepMatches))
	}
	if len(unreadable) > 0 {
		out["unreadable"] = unreadable
		notes = append(notes, fmt.Sprintf("Skipped %d unreadable or unconnected path(s).", len(unreadable)))
	}
	if len(skippedLarge) > 0 {
		out["skipped_large_files"] = skippedLarge
		notes = append(notes, fmt.Sprintf("Skipped %d file(s) exceeding %d bytes.", len(skippedLarge), maxGrepFileBytes))
	}
	if len(notes) > 0 {
		out["note"] = strings.Join(notes, " ")
	}
	return ToolResult{Data: out}
}

func (d *Dispatcher) handleRunCommand(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	if !d.EnableRemoteCommand {
		return SoftError("Running commands is unavailable on this device: remote command execution is disabled.")
	}
	cmdLine, ok := ArgString(args, "CommandLine", "command_line")
	if !ok || strings.TrimSpace(cmdLine) == "" {
		return SoftError("Missing required argument: CommandLine")
	}
	reqNet, _ := ArgBool(args, "RequiresNetworkAccess", "requires_network_access")
	if reqNet && d.NetworkPolicy == proto.NetworkAccessNever {
		return SoftError("Command requires network access, which is disabled by device policy (--network_access=never).")
	}

	var chatFolders []string
	var writableDirs []string
	var taskDir string
	if d.Folders != nil {
		chatFolders = d.Folders.ChatFolders(execCtx.AccountKey, execCtx.ChatID)
		writableDirs = append(writableDirs, chatFolders...)
		if td, err := d.Folders.ChatTaskDir(execCtx.AccountKey, execCtx.ChatID); err == nil && td != "" {
			taskDir = td
			writableDirs = appendUnique(writableDirs, td)
		}
	}

	rawCwd, _ := ArgString(args, "Cwd", "cwd")
	var cwd string
	if strings.TrimSpace(rawCwd) != "" {
		var err error
		cwd, err = d.authorize(execCtx, rawCwd)
		if err != nil {
			return SoftError("%v", err)
		}
	} else if len(chatFolders) > 0 {
		cwd = chatFolders[0]
	} else if d.Folders != nil && !d.Folders.RestrictFileTools() {
		if home, herr := os.UserHomeDir(); herr == nil && strings.TrimSpace(home) != "" {
			cwd = home
		} else {
			cwd = "/"
		}
	} else if len(writableDirs) > 0 {
		cwd = writableDirs[0]
	} else {
		return SoftError("No sandbox directory is connected for this chat.")
	}

	st, err := os.Stat(cwd)
	if err != nil {
		return SoftError("%s: no such directory", cwd)
	}
	if !st.IsDir() {
		return SoftError("%s: not a directory", cwd)
	}

	scratchTmp := ""
	var envExtras []string
	if taskDir != "" {
		scratchTmp = filepath.Join(taskDir, "tmp")
		envExtras = append(envExtras, "GEMINI_WORKSPACE_DIR="+taskDir)
	}
	var readOnlyDirs []string
	if sc := d.skillCacheDir(); sc != "" {
		readOnlyDirs = append(readOnlyDirs, sc)
	}

	waitMs, _ := ArgInt(args, "WaitMsBeforeAsync", "wait_ms_before_async")
	res, err := d.Commands.StartWithOptions(execCtx.ChatID, cmdLine, CommandStartOptions{
		WorkingDir:   cwd,
		WritableDirs: writableDirs,
		ReadOnlyDirs: readOnlyDirs,
		ScratchTmp:   scratchTmp,
		AllowNetwork: reqNet,
		Env:          envExtras,
		WaitMs:       waitMs,
		WaitCtx:      ctx,
	})
	if err != nil {
		return SoftError("Failed to run command: %v", err)
	}
	return ToolResult{Data: res}
}

func (d *Dispatcher) handleCommandStatus(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	id, ok := ArgString(args, "CommandId", "command_id")
	if !ok || strings.TrimSpace(id) == "" {
		return SoftError("Missing required argument: CommandId")
	}
	waitSec, _ := ArgInt(args, "WaitDurationSeconds", "wait_duration_seconds")
	charCap, _ := ArgInt(args, "OutputCharacterCount", "output_character_count")
	res, err := d.Commands.StatusWithContext(ctx, execCtx.ChatID, id, waitSec, charCap)
	if err != nil {
		return SoftError("%v", err)
	}
	return ToolResult{Data: res}
}

func (d *Dispatcher) handleSendCommandInput(ctx context.Context, execCtx ExecContext, args map[string]any) ToolResult {
	id, ok := ArgString(args, "CommandId", "command_id")
	if !ok || strings.TrimSpace(id) == "" {
		return SoftError("Missing required argument: CommandId")
	}
	input, _ := ArgString(args, "Input", "input")
	terminate, _ := ArgBool(args, "Terminate", "terminate")
	waitMs, _ := ArgInt(args, "WaitMs", "wait_ms")
	res, err := d.Commands.SendInputWithContext(ctx, execCtx.ChatID, id, input, terminate, waitMs)
	if err != nil {
		return SoftError("Failed to send input: %v", err)
	}
	return ToolResult{Data: res}
}

func (d *Dispatcher) handleFindFolders(execCtx ExecContext, args map[string]any) ToolResult {
	if d.Folders == nil || !d.Folders.AllowFolderSearch() {
		return SoftError("Local folders and on-device tasks are unavailable because folder search is disabled.")
	}
	folderPat, _ := ArgString(args, "FolderPattern", "folder_pattern")
	filePat, _ := ArgString(args, "FilePattern", "file_pattern")
	folderPat = strings.TrimSpace(folderPat)
	filePat = strings.TrimSpace(filePat)
	if folderPat == "" && filePat == "" {
		return SoftError("Missing required parameter: FolderPattern or FilePattern")
	}
	if strings.ContainsAny(folderPat, `/\`) {
		return SoftError("Invalid FolderPattern: use a folder name pattern, not a path")
	}
	if strings.ContainsAny(filePat, `/\`) {
		return SoftError("Invalid FilePattern: use a file name pattern, not a path")
	}

	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return SoftError("Cannot determine user home directory")
	}
	if _, err := os.ReadDir(home); err != nil {
		return SoftError("Cannot read user home directory: %v", err)
	}

	type dirNode struct {
		path  string
		depth int
	}
	queue := []dirNode{{path: home, depth: 0}}
	deadline := time.Now().Add(findFoldersTimeout)
	var matches []map[string]any
	timedOut := false

	for len(queue) > 0 && len(matches) < maxFindFolderHits {
		if time.Now().After(deadline) {
			timedOut = true
			break
		}
		cur := queue[0]
		queue = queue[1:]

		entries, err := os.ReadDir(cur.path)
		if err != nil {
			continue
		}

		var matchedFiles []string
		var subDirs []string
		for _, e := range entries {
			name := e.Name()
			if strings.HasPrefix(name, ".") || name == "node_modules" || name == "target" || name == "__pycache__" {
				continue
			}
			if e.IsDir() {
				if cur.depth+1 <= maxFindFoldersDepth {
					subDirs = append(subDirs, filepath.Join(cur.path, name))
				}
				continue
			}
			if filePat != "" {
				if ok, _ := filepath.Match(filePat, name); ok {
					matchedFiles = append(matchedFiles, name)
				}
			}
		}

		dirMatched := true
		if folderPat != "" {
			dirMatched, _ = filepath.Match(folderPat, filepath.Base(cur.path))
			if !dirMatched && strings.Contains(strings.ToLower(filepath.Base(cur.path)), strings.ToLower(strings.Trim(folderPat, "*"))) && !strings.ContainsAny(folderPat, "*?[") {
				dirMatched = true
			}
		}
		fileMatched := filePat == "" || len(matchedFiles) > 0
		if cur.depth > 0 && dirMatched && fileMatched {
			matches = append(matches, map[string]any{
				"path":          cur.path,
				"name":          filepath.Base(cur.path),
				"matched_files": matchedFiles,
			})
		}

		sort.Strings(subDirs)
		for _, sd := range subDirs {
			if !isForbiddenSystemPath(sd) {
				queue = append(queue, dirNode{path: sd, depth: cur.depth + 1})
			}
		}
	}

	out := map[string]any{
		"matches": matches,
	}
	if matches == nil {
		out["matches"] = []map[string]any{}
	}
	if timedOut {
		out["note"] = fmt.Sprintf("Stopping after %s with %d match(es); %d directories left to walk.", findFoldersTimeout, len(matches), len(queue))
	}
	return ToolResult{Data: out}
}

func (d *Dispatcher) handleConnectFolders(execCtx ExecContext, args map[string]any) ToolResult {
	if d.Folders == nil {
		return SoftError("No sandbox for this chat")
	}
	paths, hasPaths := ArgStringSlice(args, "Paths", "paths")
	if !hasPaths || len(paths) == 0 {
		return ToolResult{Data: map[string]any{
			"connected_folders": d.Folders.ChatFolders(execCtx.AccountKey, execCtx.ChatID),
		}}
	}

	var results []map[string]any
	for _, raw := range paths {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		status, _, err := d.Folders.AttachFolder(execCtx.ChatID, raw)
		resolved := raw
		if c, rerr := ResolveCanonical(raw); rerr == nil {
			resolved = c
		}
		if err != nil && status == "" {
			status = StatusFailedUnknown
		}
		results = append(results, map[string]any{
			"path":   resolved,
			"status": status,
		})
	}
	connected := d.Folders.ChatFolders(execCtx.AccountKey, execCtx.ChatID)
	if connected == nil {
		connected = []string{}
	}
	if results == nil {
		results = []map[string]any{}
	}
	return ToolResult{Data: map[string]any{
		"connected_folders": connected,
		"results":           results,
	}}
}

func isBinaryData(data []byte) bool {
	sample := data
	if len(sample) > 8192 {
		sample = sample[:8192]
	}
	if bytes.IndexByte(sample, 0) >= 0 {
		return true
	}
	return !utf8.Valid(sample) && len(sample) > 0 && slices.Contains(sample, 0x00)
}
