package tools

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	// MemoryServerName is the built-in virtual MCP server name exposed to Gemini.
	MemoryServerName = "memory"

	maxMemoryEntriesPerScope = 200
	maxMemoryTitleRunes      = 120
	maxMemoryDescRunes       = 240
	maxMemoryBodyRunes       = 16000
	maxMemoryFileBytes       = 256 * 1024
	defaultListMemoryLimit   = 50
	maxListMemoryLimit       = 100
)

// MemoryEntry represents a single Kettu-style Markdown memory note.
type MemoryEntry struct {
	ID          string `json:"id"`
	Layer       string `json:"layer"`
	Title       string `json:"title"`
	Description string `json:"description"`
	Body        string `json:"body,omitempty"`
	Source      string `json:"source"`
	Pinned      bool   `json:"pinned"`
	CreatedAt   string `json:"created_at"`
	UpdatedAt   string `json:"updated_at"`
}

type memoryScopeMetadata struct {
	ScopeKey      string   `json:"scopeKey"`
	CanonicalRoot string   `json:"canonicalRoot,omitempty"`
	ProjectKey    string   `json:"projectKey,omitempty"`
	Label         string   `json:"label,omitempty"`
	Folders       []string `json:"folders,omitempty"`
}

type chatFoldersConfigFile struct {
	Version  int                               `json:"version"`
	Accounts map[string]*chatFoldersConfigAcct `json:"accounts"`
}

type chatFoldersConfigAcct struct {
	VirtualFolders []virtualFolderConfig `json:"virtualFolders"`
}

type virtualFolderConfig struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Pinned  bool     `json:"pinned"`
	ChatIDs []string `json:"chatIds"`
}

type memoryScopeTarget struct {
	Layer            string
	CanonicalRoot    string
	ProjectKey       string
	VirtualGroupID   string
	VirtualGroupName string
	DirPath          string
}

func (t memoryScopeTarget) applyResponseMeta(res map[string]any) {
	if t.CanonicalRoot != "" {
		res["project_root"] = t.CanonicalRoot
	}
	if t.VirtualGroupID != "" {
		res["virtual_group_id"] = t.VirtualGroupID
		if t.VirtualGroupName != "" {
			res["virtual_group_name"] = t.VirtualGroupName
		}
	}
}

// MemoryStore manages zero-intrusion XDG Markdown memories for the built-in "memory" MCP server.
type MemoryStore struct {
	mu                    sync.Mutex
	rootDir               string
	folders               *FolderStore
	log                   *log.Logger
	chatFoldersConfigPath string
	chatFoldersModTime    time.Time
	chatFoldersSize       int64
	chatFoldersCache      *chatFoldersConfigFile
}

// DefaultChatFoldersConfigPath returns $XDG_CONFIG_HOME/gemini-desktop/chat-folders.json
// (or ~/.config/gemini-desktop/chat-folders.json), matching Electron linux.cjs.
func DefaultChatFoldersConfigPath() string {
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(filepath.Clean(ExpandPath(cfgHome)), "gemini-desktop", "chat-folders.json")
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	return filepath.Join(home, ".config", "gemini-desktop", "chat-folders.json")
}

// SetChatFoldersConfigPath overrides the chat-folders.json path used for virtual project lookup.
func (s *MemoryStore) SetChatFoldersConfigPath(p string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.chatFoldersConfigPath = strings.TrimSpace(p)
	s.chatFoldersCache = nil
	s.chatFoldersModTime = time.Time{}
	s.chatFoldersSize = 0
}

// DefaultMemoryDir returns $GEMINI_MEMORY_DIR, or <DefaultStateBaseDir>/memory.
func DefaultMemoryDir() (string, error) {
	if envDir := strings.TrimSpace(os.Getenv("GEMINI_MEMORY_DIR")); envDir != "" {
		return filepath.Clean(ExpandPath(envDir)), nil
	}
	base, err := DefaultStateBaseDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "memory"), nil
}

// NewMemoryStore initializes a MemoryStore rooted at rootDir (or DefaultMemoryDir when empty).
func NewMemoryStore(rootDir string, folders *FolderStore, logger *log.Logger) (*MemoryStore, error) {
	dir := strings.TrimSpace(rootDir)
	if dir == "" {
		var err error
		dir, err = DefaultMemoryDir()
		if err != nil {
			return nil, err
		}
	} else {
		dir = filepath.Clean(ExpandPath(dir))
	}
	if logger == nil {
		logger = log.Default()
	}
	return &MemoryStore{
		rootDir:               dir,
		folders:               folders,
		log:                   logger,
		chatFoldersConfigPath: DefaultChatFoldersConfigPath(),
	}, nil
}

// RootDir returns the configured memory storage root directory.
func (s *MemoryStore) RootDir() string {
	if s == nil {
		return ""
	}
	return s.rootDir
}

// ResolveProjectCanonicalRoot walks upward from dirPath to find a Git repository root
// (merging subdirectories and git worktrees into one shared project key).
// Non-Git directories resolve to their own canonicalized path.
func ResolveProjectCanonicalRoot(dirPath string) string {
	trimmed := strings.TrimSpace(dirPath)
	if trimmed == "" {
		return ""
	}
	cur := filepath.Clean(ExpandPath(trimmed))
	if abs, err := filepath.Abs(cur); err == nil {
		cur = abs
	}
	if real, err := filepath.EvalSymlinks(cur); err == nil && real != "" {
		cur = real
	}

	orig := cur
	for depth := 0; depth < 64; depth++ {
		gitPath := filepath.Join(cur, ".git")
		info, err := os.Lstat(gitPath)
		if err == nil {
			if info.IsDir() {
				return cur
			}
			if info.Mode().IsRegular() {
				if root := resolveGitFileRoot(cur, gitPath); root != "" {
					return root
				}
				return cur
			}
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return orig
}

func resolveGitFileRoot(dir, gitFilePath string) string {
	raw, err := os.ReadFile(gitFilePath)
	if err != nil || len(raw) == 0 {
		return ""
	}
	if len(raw) > 4096 {
		raw = raw[:4096]
	}
	var gitDir string
	for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		trimmed := strings.TrimSpace(line)
		if len(trimmed) > 7 && strings.EqualFold(trimmed[:7], "gitdir:") {
			gitDir = strings.TrimSpace(trimmed[7:])
			break
		}
	}
	if gitDir == "" {
		return ""
	}
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(dir, gitDir)
	}
	gitDir = filepath.Clean(gitDir)
	if real, err := filepath.EvalSymlinks(gitDir); err == nil && real != "" {
		gitDir = real
	}

	// Standard git worktree points to <main>/.git/worktrees/<name> and contains a commondir file.
	if commonRaw, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		commonRel := strings.TrimSpace(string(commonRaw))
		if commonRel != "" {
			commonDir := commonRel
			if !filepath.IsAbs(commonDir) {
				commonDir = filepath.Join(gitDir, commonDir)
			}
			commonDir = filepath.Clean(commonDir)
			if real, err := filepath.EvalSymlinks(commonDir); err == nil && real != "" {
				commonDir = real
			}
			if filepath.Base(commonDir) == ".git" {
				mainRoot := filepath.Dir(commonDir)
				if mainRoot != "" && mainRoot != "/" {
					return mainRoot
				}
			}
		}
	}

	// Fallback if commondir is absent: detect /.git/worktrees/ in path.
	slashed := filepath.ToSlash(gitDir)
	if idx := strings.Index(slashed, "/.git/worktrees/"); idx > 0 {
		mainRoot := filepath.FromSlash(slashed[:idx])
		if real, err := filepath.EvalSymlinks(mainRoot); err == nil && real != "" {
			return real
		}
		return mainRoot
	}
	return ""
}

// ComputeProjectKey returns a deterministic, collision-free directory name "<slug>-<sha256[:8]>"
// matching the Electron JS implementation identically.
func ComputeProjectKey(canonicalRoot string) string {
	clean := filepath.Clean(strings.TrimSpace(canonicalRoot))
	base := "root"
	if clean != "/" && clean != "." && clean != "" {
		base = filepath.Base(clean)
	}
	slug := sanitizeSlug(base, "workspace", 48)
	sum := sha256.Sum256([]byte(clean))
	hash8 := hex.EncodeToString(sum[:4])
	return slug + "-" + hash8
}

// SanitizeMemoryEntryID turns a title or explicit ID into a safe, portable entry ID (without .md).
func SanitizeMemoryEntryID(raw, fallback string) string {
	s := strings.TrimSpace(raw)
	if len(s) > 3 && strings.EqualFold(s[len(s)-3:], ".md") {
		s = s[:len(s)-3]
	}
	return sanitizeSlug(s, fallback, 64)
}

func sanitizeSlug(raw, fallback string, maxRunes int) string {
	s := strings.TrimSpace(raw)
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		switch {
		case r >= 'A' && r <= 'Z':
			b.WriteRune(r + ('a' - 'A'))
			prevDash = false
		case r < 0x20 || unicode.IsSpace(r) || strings.ContainsRune(`/\\:*?"<>|[]`, r):
			if !prevDash && b.Len() > 0 {
				b.WriteByte('-')
				prevDash = true
			}
		default:
			if r == '-' {
				if !prevDash && b.Len() > 0 {
					b.WriteByte('-')
					prevDash = true
				}
			} else {
				b.WriteRune(r)
				prevDash = false
			}
		}
	}
	out := strings.Trim(b.String(), "-.")
	out = truncateRunes(out, maxRunes)
	out = strings.Trim(out, "-.")
	if out == "" || out == "." || out == ".." {
		return fallback
	}
	return out
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes])
}

func randomShortHex() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
}

func isTmpMemoryDir(p string) bool {
	c := filepath.Clean(strings.TrimSpace(p))
	if c == "/tmp" || c == "/var/tmp" {
		return true
	}
	if real, err := filepath.EvalSymlinks(c); err == nil && real != "" {
		real = filepath.Clean(real)
		if real == "/tmp" || real == "/var/tmp" {
			return true
		}
	}
	if sysTmp := strings.TrimSpace(os.TempDir()); sysTmp != "" {
		cleanSysTmp := filepath.Clean(sysTmp)
		if c == cleanSysTmp {
			return true
		}
		if realSys, err := filepath.EvalSymlinks(cleanSysTmp); err == nil && realSys != "" && c == filepath.Clean(realSys) {
			return true
		}
	}
	return false
}

const errEphemeralTmpProjectMemory = "this chat is only attached to a temporary scratch folder (/tmp) and has no persistent project memory; use layer='global' for cross-project user preferences, attach a real project folder, or start the chat in a virtual project group"

func normalizeBareChatID(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) > 2 && strings.HasPrefix(s, "c_") {
		s = s[2:]
	}
	return s
}

func (s *MemoryStore) loadChatFoldersConfigLocked() *chatFoldersConfigFile {
	cfgPath := strings.TrimSpace(s.chatFoldersConfigPath)
	if cfgPath == "" {
		return nil
	}
	info, err := os.Stat(cfgPath)
	if err != nil || info.IsDir() {
		s.chatFoldersCache = nil
		s.chatFoldersModTime = time.Time{}
		s.chatFoldersSize = 0
		return nil
	}
	if s.chatFoldersCache != nil && info.ModTime().Equal(s.chatFoldersModTime) && info.Size() == s.chatFoldersSize {
		return s.chatFoldersCache
	}
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		return nil
	}
	var parsed chatFoldersConfigFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil
	}
	s.chatFoldersCache = &parsed
	s.chatFoldersModTime = info.ModTime()
	s.chatFoldersSize = info.Size()
	return s.chatFoldersCache
}

func findVirtualGroupInAccount(acct *chatFoldersConfigAcct, bareChatID string) (virtualFolderConfig, bool) {
	if acct == nil || bareChatID == "" {
		return virtualFolderConfig{}, false
	}
	for _, vf := range acct.VirtualFolders {
		id := strings.TrimSpace(vf.ID)
		if id == "" {
			continue
		}
		for _, cid := range vf.ChatIDs {
			if normalizeBareChatID(cid) == bareChatID {
				return vf, true
			}
		}
	}
	return virtualFolderConfig{}, false
}

func (s *MemoryStore) resolveVirtualGroupForExecLocked(execCtx ExecContext) (memoryScopeTarget, bool) {
	bareChatID := normalizeBareChatID(execCtx.ChatID)
	if bareChatID == "" {
		return memoryScopeTarget{}, false
	}
	cfg := s.loadChatFoldersConfigLocked()
	if cfg == nil || len(cfg.Accounts) == 0 {
		return memoryScopeTarget{}, false
	}

	var candidates []string
	explicitAcct := strings.TrimSpace(execCtx.AccountKey)
	if explicitAcct != "" && explicitAcct != "default" {
		candidates = append(candidates, explicitAcct)
	} else {
		if explicitAcct != "" {
			candidates = append(candidates, explicitAcct)
		}
		if s.folders != nil {
			if active := strings.TrimSpace(s.folders.ActiveAccount()); active != "" && !containsString(candidates, active) {
				candidates = append(candidates, active)
			}
		}
	}
	for _, acctKey := range candidates {
		if vf, ok := findVirtualGroupInAccount(cfg.Accounts[acctKey], bareChatID); ok {
			slug := sanitizeSlug(vf.ID, "group", 64)
			name := strings.TrimSpace(vf.Name)
			if name == "" {
				name = vf.ID
			}
			return memoryScopeTarget{
				Layer:            "project",
				ProjectKey:       slug,
				VirtualGroupID:   strings.TrimSpace(vf.ID),
				VirtualGroupName: name,
				DirPath:          filepath.Join(s.rootDir, "groups", slug),
			}, true
		}
	}

	// Only scan other account partitions when no explicit signed-in account key is present.
	if explicitAcct == "" || explicitAcct == "default" {
		keys := make([]string, 0, len(cfg.Accounts))
		for k := range cfg.Accounts {
			if !containsString(candidates, k) {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		for _, k := range keys {
			if vf, ok := findVirtualGroupInAccount(cfg.Accounts[k], bareChatID); ok {
				slug := sanitizeSlug(vf.ID, "group", 64)
				name := strings.TrimSpace(vf.Name)
				if name == "" {
					name = vf.ID
				}
				return memoryScopeTarget{
					Layer:            "project",
					ProjectKey:       slug,
					VirtualGroupID:   strings.TrimSpace(vf.ID),
					VirtualGroupName: name,
					DirPath:          filepath.Join(s.rootDir, "groups", slug),
				}, true
			}
		}
	}
	return memoryScopeTarget{}, false
}

func (s *MemoryStore) resolveProjectForExec(execCtx ExecContext) (memoryScopeTarget, error) {
	var attached []string
	if s.folders != nil {
		attached = s.folders.AttachedFoldersForChat(execCtx.AccountKey, execCtx.ChatID)
		if len(attached) == 0 {
			attached = s.folders.ChatFolders(execCtx.AccountKey, execCtx.ChatID)
		}
	}
	var chosen string
	sawTmpOnly := false
	for _, d := range attached {
		if strings.TrimSpace(d) == "" {
			continue
		}
		if isTmpMemoryDir(d) {
			sawTmpOnly = true
			continue
		}
		chosen = d
		break
	}
	if strings.TrimSpace(chosen) != "" {
		canonicalRoot := ResolveProjectCanonicalRoot(chosen)
		if !isTmpMemoryDir(canonicalRoot) {
			projectKey := ComputeProjectKey(canonicalRoot)
			return memoryScopeTarget{
				Layer:         "project",
				CanonicalRoot: canonicalRoot,
				ProjectKey:    projectKey,
				DirPath:       filepath.Join(s.rootDir, "projects", projectKey),
			}, nil
		}
		sawTmpOnly = true
	}

	if vgTarget, ok := s.resolveVirtualGroupForExecLocked(execCtx); ok {
		return vgTarget, nil
	}

	if s.folders == nil {
		return memoryScopeTarget{}, errors.New("no project folder store available; use layer='global' instead")
	}
	if sawTmpOnly {
		return memoryScopeTarget{}, errors.New(errEphemeralTmpProjectMemory)
	}
	return memoryScopeTarget{}, errors.New("no project folder is attached to this chat; attach a project folder, assign it to a virtual project group, or use layer='global'")
}

func (s *MemoryStore) resolveLayerDir(execCtx ExecContext, layer string) (memoryScopeTarget, error) {
	normLayer := strings.ToLower(strings.TrimSpace(layer))
	switch normLayer {
	case "global":
		return memoryScopeTarget{
			Layer:   "global",
			DirPath: filepath.Join(s.rootDir, "global"),
		}, nil
	case "project":
		return s.resolveProjectForExec(execCtx)
	default:
		return memoryScopeTarget{}, fmt.Errorf("invalid layer %q: expected 'project' or 'global'", layer)
	}
}

func parseMemoryMarkdown(raw, fallbackID, layer string, modTime, createTime time.Time) MemoryEntry {
	text := strings.ReplaceAll(raw, "\r\n", "\n")
	entry := MemoryEntry{
		ID:        fallbackID,
		Layer:     layer,
		Title:     fallbackID,
		Source:    "user",
		Pinned:    false,
		CreatedAt: createTime.UTC().Format(time.RFC3339),
		UpdatedAt: modTime.UTC().Format(time.RFC3339),
	}

	body := text
	if strings.HasPrefix(text, "---\n") {
		rest := text[4:]
		endIdx := strings.Index(rest, "\n---\n")
		endLen := 5
		if endIdx < 0 && strings.HasSuffix(rest, "\n---") {
			endIdx = len(rest) - 4
			endLen = 4
		}
		if endIdx >= 0 {
			fmBlock := rest[:endIdx]
			body = rest[endIdx+endLen:]
			for _, line := range strings.Split(fmBlock, "\n") {
				colon := strings.IndexByte(line, ':')
				if colon <= 0 {
					continue
				}
				k := strings.ToLower(strings.TrimSpace(line[:colon]))
				v := parseFrontmatterValue(strings.TrimSpace(line[colon+1:]))
				switch k {
				case "id":
					if v != "" {
						entry.ID = v
					}
				case "title":
					if v != "" {
						entry.Title = v
					}
				case "description":
					if v != "" {
						entry.Description = v
					}
				case "source":
					if v == "assistant" || v == "user" {
						entry.Source = v
					}
				case "pinned":
					entry.Pinned = strings.EqualFold(v, "true") || v == "1"
				case "created_at":
					if v != "" {
						entry.CreatedAt = v
					}
				case "updated_at":
					if v != "" {
						entry.UpdatedAt = v
					}
				}
			}
		}
	} else {
		// Plain markdown without frontmatter: check first H1 heading as title.
		for _, line := range strings.Split(text, "\n") {
			t := strings.TrimSpace(line)
			if t == "" {
				continue
			}
			if strings.HasPrefix(t, "# ") {
				if h := strings.TrimSpace(t[2:]); h != "" {
					entry.Title = h
				}
			}
			break
		}
	}

	entry.Body = truncateRunes(strings.TrimSpace(body), maxMemoryBodyRunes)
	entry.Title = truncateRunes(strings.TrimSpace(entry.Title), maxMemoryTitleRunes)
	if entry.Title == "" {
		entry.Title = fallbackID
	}
	entry.Description = truncateRunes(collapseSingleLine(entry.Description), maxMemoryDescRunes)
	if entry.Description == "" {
		entry.Description = deriveMemoryDescription(entry.Body, entry.Title)
	}
	return entry
}

func parseFrontmatterValue(raw string) string {
	if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		var unq string
		if err := json.Unmarshal([]byte(raw), &unq); err == nil {
			return unq
		}
		return raw[1 : len(raw)-1]
	}
	if len(raw) >= 2 && raw[0] == '\'' && raw[len(raw)-1] == '\'' {
		return strings.ReplaceAll(raw[1:len(raw)-1], "''", "'")
	}
	return raw
}

func collapseSingleLine(s string) string {
	fields := strings.Fields(strings.ReplaceAll(s, "\r\n", "\n"))
	return strings.Join(fields, " ")
}

func deriveMemoryDescription(body, fallback string) string {
	for _, line := range strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n") {
		clean := strings.TrimSpace(line)
		clean = strings.TrimLeft(clean, "#>-*• \t")
		clean = strings.TrimSpace(clean)
		if clean != "" {
			return truncateRunes(collapseSingleLine(clean), 140)
		}
	}
	return truncateRunes(collapseSingleLine(fallback), 140)
}

func formatMemoryMarkdown(entry MemoryEntry) string {
	quote := func(s string) string {
		b, _ := json.Marshal(collapseSingleLine(s))
		return string(b)
	}
	var b strings.Builder
	b.WriteString("---\n")
	b.WriteString("id: " + quote(entry.ID) + "\n")
	b.WriteString("title: " + quote(entry.Title) + "\n")
	b.WriteString("description: " + quote(entry.Description) + "\n")
	src := "user"
	if entry.Source == "assistant" {
		src = "assistant"
	}
	b.WriteString("source: " + quote(src) + "\n")
	if entry.Pinned {
		b.WriteString("pinned: true\n")
	} else {
		b.WriteString("pinned: false\n")
	}
	b.WriteString("created_at: " + quote(entry.CreatedAt) + "\n")
	b.WriteString("updated_at: " + quote(entry.UpdatedAt) + "\n")
	b.WriteString("---\n\n")
	body := strings.TrimSpace(entry.Body)
	if body != "" {
		b.WriteString(body)
		b.WriteString("\n")
	}
	return b.String()
}

func safeMemoryFilePath(dirPath, rawID string) (string, string, error) {
	trimmed := strings.TrimSpace(rawID)
	if trimmed == "" || strings.Contains(trimmed, "..") || strings.ContainsAny(trimmed, `/\`) || strings.IndexByte(trimmed, 0) >= 0 {
		return "", "", errors.New("invalid memory id")
	}
	if len(trimmed) > 3 && strings.EqualFold(trimmed[len(trimmed)-3:], ".md") {
		trimmed = trimmed[:len(trimmed)-3]
	}
	if trimmed == "" || strings.HasPrefix(trimmed, ".") {
		return "", "", errors.New("invalid memory id")
	}
	absDir := filepath.Clean(dirPath)
	target := filepath.Join(absDir, trimmed+".md")
	rel, err := filepath.Rel(absDir, target)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) || strings.ContainsRune(rel, filepath.Separator) {
		return "", "", errors.New("invalid memory id")
	}
	return trimmed, target, nil
}

func writeFileAtomic0600(targetPath string, content []byte) error {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmpPath := fmt.Sprintf("%s.tmp.%d.%s", targetPath, os.Getpid(), randomShortHex())
	if err := os.WriteFile(tmpPath, content, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func (s *MemoryStore) writeScopeMeta(target memoryScopeTarget) {
	if target.DirPath == "" || target.ProjectKey == "" {
		return
	}
	metaPath := filepath.Join(target.DirPath, ".scope.json")
	var meta memoryScopeMetadata
	if target.VirtualGroupID != "" {
		label := target.VirtualGroupName
		if label == "" {
			label = target.VirtualGroupID
		}
		meta = memoryScopeMetadata{
			ScopeKey:   "virtual:" + target.VirtualGroupID,
			ProjectKey: target.ProjectKey,
			Label:      label,
		}
	} else if target.CanonicalRoot != "" {
		meta = memoryScopeMetadata{
			ScopeKey:      "local:" + target.CanonicalRoot,
			CanonicalRoot: target.CanonicalRoot,
			ProjectKey:    target.ProjectKey,
			Label:         filepath.Base(target.CanonicalRoot),
		}
	} else {
		return
	}
	if raw, err := os.ReadFile(metaPath); err == nil {
		var prev memoryScopeMetadata
		if json.Unmarshal(raw, &prev) == nil {
			if prev.Label != "" && target.VirtualGroupName == "" {
				meta.Label = prev.Label
			}
			meta.Folders = prev.Folders
		}
	}
	if target.CanonicalRoot != "" && !containsString(meta.Folders, target.CanonicalRoot) {
		meta.Folders = append(meta.Folders, target.CanonicalRoot)
	}
	if b, err := json.MarshalIndent(meta, "", "  "); err == nil {
		_ = writeFileAtomic0600(metaPath, append(b, '\n'))
	}
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func readEntriesFromDir(dirPath, layer string) []MemoryEntry {
	dirEntries, err := os.ReadDir(dirPath)
	if err != nil {
		return nil
	}
	out := make([]MemoryEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if de.IsDir() || strings.HasPrefix(name, ".") || !strings.HasSuffix(strings.ToLower(name), ".md") {
			continue
		}
		full := filepath.Join(dirPath, name)
		info, err := os.Stat(full)
		if err != nil || !info.Mode().IsRegular() || info.Size() > maxMemoryFileBytes {
			continue
		}
		raw, err := os.ReadFile(full)
		if err != nil {
			continue
		}
		fallbackID := name[:len(name)-3]
		ent := parseMemoryMarkdown(string(raw), fallbackID, layer, info.ModTime(), info.ModTime())
		ent.ID = fallbackID // filename stem is always the canonical addressable ID
		out = append(out, ent)
		if len(out) >= maxMemoryEntriesPerScope {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Pinned != out[j].Pinned {
			return out[i].Pinned
		}
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// ServerEntry returns the virtual MCP server descriptor for ListMcpServers.
func (s *MemoryStore) ServerEntry() map[string]any {
	return map[string]any{
		"name":        MemoryServerName,
		"displayName": "Memory",
		"description": "Built-in persistent cross-session memory (Kettu-style thin index + Markdown store). Stores durable facts in 'project' (current workspace/git repo) or 'global' (all projects) layers. Never store secrets or session work logs.",
		"tools": []map[string]any{
			{
				"name":        "remember",
				"description": "Save one durable fact that will help future sessions. Default to layer='project' for repo-specific or virtual-project-group facts (requires a real non-/tmp project folder or an assigned virtual project group); use layer='global' only for cross-project user preferences. Plain temporary /tmp chats have no project memory layer. Never store secrets, tokens, or temporary work logs.",
				"toolAnnotations": map[string]any{
					"destructiveHint": false,
				},
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"layer": map[string]any{
							"type":        "string",
							"enum":        []string{"project", "global"},
							"description": "Memory layer: 'project' (current repository/workspace, default) or 'global' (all projects).",
						},
						"title": map[string]any{
							"type":        "string",
							"description": "Short name for the fact (max 120 chars).",
						},
						"description": map[string]any{
							"type":        "string",
							"description": "One-line summary shown in the memory index so future sessions know when it matters (max 240 chars).",
						},
						"body": map[string]any{
							"type":        "string",
							"description": "The fact in Markdown, including why it holds and how to apply it.",
						},
						"id": map[string]any{
							"type":        "string",
							"description": "Optional explicit slug id; auto-generated from title when omitted.",
						},
					},
					"required": []string{"title", "description", "body"},
				},
			},
			{
				"name":        "read_memory",
				"description": "Read one memory entry in full by its layer ('project' or 'global') and id (the token in [brackets] in the memory index).",
				"toolAnnotations": map[string]any{
					"destructiveHint": false,
				},
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"layer": map[string]any{
							"type":        "string",
							"enum":        []string{"project", "global"},
							"description": "Memory layer: 'project' or 'global'.",
						},
						"id": map[string]any{
							"type":        "string",
							"description": "Entry id as shown in brackets in the memory index or list_memories.",
						},
					},
					"required": []string{"layer", "id"},
				},
			},
			{
				"name":        "list_memories",
				"description": "List or search memory entries (returns compact index metadata: layer, id, title, description, pinned, updated_at).",
				"toolAnnotations": map[string]any{
					"destructiveHint": false,
				},
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"layer": map[string]any{
							"type":        "string",
							"enum":        []string{"project", "global", "all"},
							"description": "Layer to list: 'project', 'global', or 'all' (default).",
						},
						"query": map[string]any{
							"type":        "string",
							"description": "Optional case-insensitive substring search across id, title, description, and body.",
						},
						"offset": map[string]any{
							"type":        "integer",
							"description": "Pagination offset (default 0).",
						},
						"limit": map[string]any{
							"type":        "integer",
							"description": "Maximum entries to return (1..100, default 50).",
						},
					},
				},
			},
			{
				"name":        "update_memory",
				"description": "Update an existing memory entry's title, description, or body in place. Cannot modify entries pinned by the user.",
				"toolAnnotations": map[string]any{
					"destructiveHint": false,
				},
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"layer": map[string]any{
							"type":        "string",
							"enum":        []string{"project", "global"},
							"description": "Memory layer: 'project' or 'global'.",
						},
						"id": map[string]any{
							"type":        "string",
							"description": "Entry id to update.",
						},
						"title": map[string]any{
							"type":        "string",
							"description": "New short title (optional).",
						},
						"description": map[string]any{
							"type":        "string",
							"description": "New one-line index summary (optional).",
						},
						"body": map[string]any{
							"type":        "string",
							"description": "New Markdown body (optional).",
						},
					},
					"required": []string{"layer", "id"},
				},
			},
			{
				"name":        "forget_memory",
				"description": "Delete an obsolete or incorrect memory entry. Cannot delete entries pinned by the user.",
				"toolAnnotations": map[string]any{
					"destructiveHint": true,
				},
				"inputSchema": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"layer": map[string]any{
							"type":        "string",
							"enum":        []string{"project", "global"},
							"description": "Memory layer: 'project' or 'global'.",
						},
						"id": map[string]any{
							"type":        "string",
							"description": "Entry id to delete.",
						},
					},
					"required": []string{"layer", "id"},
				},
			},
		},
	}
}

// ExecuteTool dispatches a built-in "memory" MCP tool call.
func (s *MemoryStore) ExecuteTool(_ context.Context, execCtx ExecContext, toolName string, args map[string]any) ToolResult {
	if s == nil {
		return SoftError("Built-in memory store is unavailable.")
	}
	if args == nil {
		args = map[string]any{}
	}
	switch strings.TrimSpace(toolName) {
	case "remember":
		return s.toolRemember(execCtx, args)
	case "read_memory":
		return s.toolReadMemory(execCtx, args)
	case "list_memories":
		return s.toolListMemories(execCtx, args)
	case "update_memory":
		return s.toolUpdateMemory(execCtx, args)
	case "forget_memory":
		return s.toolForgetMemory(execCtx, args)
	default:
		return SoftError("Unknown tool '%s' on built-in MCP server '%s'. Available tools: remember, read_memory, list_memories, update_memory, forget_memory.", toolName, MemoryServerName)
	}
}

func memoryOK(toolName string, payload any) ToolResult {
	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return SoftError("Failed to marshal memory response: %v", err)
	}
	return ToolResult{
		Data: map[string]any{
			"server": MemoryServerName,
			"tool":   toolName,
			"output": string(b),
		},
	}
}

func (s *MemoryStore) toolRemember(execCtx ExecContext, args map[string]any) ToolResult {
	layerRaw, _ := ArgString(args, "layer")
	if strings.TrimSpace(layerRaw) == "" {
		layerRaw = "project"
	}
	title, _ := ArgString(args, "title")
	description, _ := ArgString(args, "description")
	body, _ := ArgString(args, "body", "content")
	explicitID, _ := ArgString(args, "id")

	title = truncateRunes(strings.TrimSpace(title), maxMemoryTitleRunes)
	body = truncateRunes(strings.TrimSpace(body), maxMemoryBodyRunes)
	description = truncateRunes(collapseSingleLine(description), maxMemoryDescRunes)
	if title == "" {
		return SoftError("Missing required parameter: title")
	}
	if body == "" {
		return SoftError("Missing required parameter: body")
	}
	if description == "" {
		description = deriveMemoryDescription(body, title)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	target, err := s.resolveLayerDir(execCtx, layerRaw)
	if err != nil {
		return SoftError("%v", err)
	}
	layer := target.Layer
	dirPath := target.DirPath

	existingEntries := readEntriesFromDir(dirPath, layer)
	if len(existingEntries) >= maxMemoryEntriesPerScope {
		return SoftError("Memory layer '%s' is full (%d entries). Forget or merge old entries before adding new ones.", layer, maxMemoryEntriesPerScope)
	}

	var id string
	if strings.TrimSpace(explicitID) != "" {
		id = SanitizeMemoryEntryID(explicitID, "")
		if id == "" {
			return SoftError("Invalid memory id: %q", explicitID)
		}
	} else {
		id = SanitizeMemoryEntryID(title, "mem-"+randomShortHex())
	}

	normID, targetPath, err := safeMemoryFilePath(dirPath, id)
	if err != nil {
		return SoftError("Invalid memory id: %v", err)
	}

	if _, statErr := os.Stat(targetPath); statErr == nil {
		if strings.TrimSpace(explicitID) != "" {
			return SoftError("Memory '%s' already exists in layer '%s'. Use update_memory to modify it.", normID, layer)
		}
		// Check if existing entry has the same title (case-insensitive) to prevent duplicates.
		if raw, rerr := os.ReadFile(targetPath); rerr == nil {
			cur := parseMemoryMarkdown(string(raw), normID, layer, time.Now(), time.Now())
			if strings.EqualFold(strings.TrimSpace(cur.Title), title) {
				return SoftError("Memory '%s' (%q) already exists in layer '%s'. Use update_memory to modify it.", normID, cur.Title, layer)
			}
		}
		// Disambiguate slug collision for distinct title.
		base := truncateRunes(normID, 56)
		found := false
		for suffix := 2; suffix <= 99; suffix++ {
			cand := fmt.Sprintf("%s-%d", base, suffix)
			cid, cpath, cerr := safeMemoryFilePath(dirPath, cand)
			if cerr != nil {
				continue
			}
			if _, serr := os.Stat(cpath); os.IsNotExist(serr) {
				normID = cid
				targetPath = cpath
				found = true
				break
			}
		}
		if !found {
			return SoftError("Could not allocate unique memory id for title %q.", title)
		}
	}

	now := time.Now().UTC().Format(time.RFC3339)
	entry := MemoryEntry{
		ID:          normID,
		Layer:       layer,
		Title:       title,
		Description: description,
		Body:        body,
		Source:      "assistant",
		Pinned:      false,
		CreatedAt:   now,
		UpdatedAt:   now,
	}

	if err := writeFileAtomic0600(targetPath, []byte(formatMemoryMarkdown(entry))); err != nil {
		return SoftError("Failed to save memory '%s': %v", normID, err)
	}
	if layer == "project" {
		s.writeScopeMeta(target)
	}

	res := map[string]any{
		"ok":          true,
		"layer":       layer,
		"id":          entry.ID,
		"title":       entry.Title,
		"description": entry.Description,
		"updated_at":  entry.UpdatedAt,
	}
	target.applyResponseMeta(res)
	return memoryOK("remember", res)
}

func (s *MemoryStore) toolReadMemory(execCtx ExecContext, args map[string]any) ToolResult {
	layerRaw, _ := ArgString(args, "layer")
	idRaw, _ := ArgString(args, "id")
	if strings.TrimSpace(layerRaw) == "" {
		return SoftError("Missing required parameter: layer ('project' or 'global')")
	}
	if strings.TrimSpace(idRaw) == "" {
		return SoftError("Missing required parameter: id")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	target, err := s.resolveLayerDir(execCtx, layerRaw)
	if err != nil {
		return SoftError("%v", err)
	}
	layer := target.Layer
	dirPath := target.DirPath
	normID, targetPath, err := safeMemoryFilePath(dirPath, idRaw)
	if err != nil {
		return SoftError("Invalid memory id: %v", err)
	}
	info, err := os.Stat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return SoftError("Memory '%s' not found in layer '%s'.", normID, layer)
		}
		return SoftError("Failed to read memory '%s': %v", normID, err)
	}
	if info.Size() > maxMemoryFileBytes {
		return SoftError("Memory '%s' exceeds maximum supported size.", normID)
	}
	raw, err := os.ReadFile(targetPath)
	if err != nil {
		return SoftError("Failed to read memory '%s': %v", normID, err)
	}
	entry := parseMemoryMarkdown(string(raw), normID, layer, info.ModTime(), info.ModTime())
	entry.ID = normID

	res := map[string]any{
		"ok":          true,
		"layer":       entry.Layer,
		"id":          entry.ID,
		"title":       entry.Title,
		"description": entry.Description,
		"body":        entry.Body,
		"source":      entry.Source,
		"pinned":      entry.Pinned,
		"created_at":  entry.CreatedAt,
		"updated_at":  entry.UpdatedAt,
	}
	target.applyResponseMeta(res)
	return memoryOK("read_memory", res)
}

func (s *MemoryStore) toolListMemories(execCtx ExecContext, args map[string]any) ToolResult {
	layerRaw, _ := ArgString(args, "layer")
	layerFilter := strings.ToLower(strings.TrimSpace(layerRaw))
	if layerFilter == "" {
		layerFilter = "all"
	}
	if layerFilter != "all" && layerFilter != "project" && layerFilter != "global" {
		return SoftError("Invalid layer %q: expected 'project', 'global', or 'all'", layerRaw)
	}
	query, _ := ArgString(args, "query")
	queryLower := strings.ToLower(strings.TrimSpace(query))

	offset, _ := ArgInt(args, "offset")
	if offset < 0 {
		offset = 0
	}
	limit, hasLimit := ArgInt(args, "limit")
	if !hasLimit || limit <= 0 {
		limit = defaultListMemoryLimit
	}
	if limit > maxListMemoryLimit {
		limit = maxListMemoryLimit
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	var all []MemoryEntry
	var projTarget memoryScopeTarget
	var projectErr string

	if layerFilter == "project" || layerFilter == "all" {
		t, err := s.resolveProjectForExec(execCtx)
		if err != nil {
			if layerFilter == "project" {
				return SoftError("%v", err)
			}
			projectErr = err.Error()
		} else {
			projTarget = t
			all = append(all, readEntriesFromDir(t.DirPath, "project")...)
		}
	}
	if layerFilter == "global" || layerFilter == "all" {
		all = append(all, readEntriesFromDir(filepath.Join(s.rootDir, "global"), "global")...)
	}

	filtered := make([]MemoryEntry, 0, len(all))
	for _, e := range all {
		if queryLower != "" {
			hay := strings.ToLower(e.ID + "\n" + e.Title + "\n" + e.Description + "\n" + e.Body)
			if !strings.Contains(hay, queryLower) {
				continue
			}
		}
		filtered = append(filtered, e)
	}

	total := len(filtered)
	start := offset
	if start > total {
		start = total
	}
	end := start + limit
	if end > total {
		end = total
	}

	items := make([]map[string]any, 0, end-start)
	for _, e := range filtered[start:end] {
		items = append(items, map[string]any{
			"layer":       e.Layer,
			"id":          e.ID,
			"title":       e.Title,
			"description": e.Description,
			"pinned":      e.Pinned,
			"source":      e.Source,
			"updated_at":  e.UpdatedAt,
		})
	}

	res := map[string]any{
		"ok":     true,
		"total":  total,
		"offset": start,
		"limit":  limit,
		"items":  items,
	}
	projTarget.applyResponseMeta(res)
	if projectErr != "" {
		res["project_note"] = projectErr
	}
	return memoryOK("list_memories", res)
}

func (s *MemoryStore) toolUpdateMemory(execCtx ExecContext, args map[string]any) ToolResult {
	layerRaw, _ := ArgString(args, "layer")
	idRaw, _ := ArgString(args, "id")
	if strings.TrimSpace(layerRaw) == "" {
		return SoftError("Missing required parameter: layer ('project' or 'global')")
	}
	if strings.TrimSpace(idRaw) == "" {
		return SoftError("Missing required parameter: id")
	}

	newTitle, hasTitle := ArgString(args, "title")
	newDesc, hasDesc := ArgString(args, "description")
	newBody, hasBody := ArgString(args, "body", "content")
	if !hasTitle && !hasDesc && !hasBody {
		return SoftError("Provide at least one field to update: title, description, or body.")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	target, err := s.resolveLayerDir(execCtx, layerRaw)
	if err != nil {
		return SoftError("%v", err)
	}
	layer := target.Layer
	dirPath := target.DirPath
	normID, targetPath, err := safeMemoryFilePath(dirPath, idRaw)
	if err != nil {
		return SoftError("Invalid memory id: %v", err)
	}
	info, err := os.Stat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return SoftError("Memory '%s' not found in layer '%s'.", normID, layer)
		}
		return SoftError("Failed to read memory '%s': %v", normID, err)
	}
	raw, err := os.ReadFile(targetPath)
	if err != nil {
		return SoftError("Failed to read memory '%s': %v", normID, err)
	}
	entry := parseMemoryMarkdown(string(raw), normID, layer, info.ModTime(), info.ModTime())
	entry.ID = normID

	if entry.Pinned {
		return SoftError("Memory '%s' is pinned by the user and protected from AI edits. Ask the user to unpin or edit it manually.", normID)
	}

	if hasTitle {
		cleanTitle := truncateRunes(strings.TrimSpace(newTitle), maxMemoryTitleRunes)
		if cleanTitle == "" {
			return SoftError("title cannot be empty")
		}
		entry.Title = cleanTitle
	}
	if hasBody {
		cleanBody := truncateRunes(strings.TrimSpace(newBody), maxMemoryBodyRunes)
		if cleanBody == "" {
			return SoftError("body cannot be empty")
		}
		entry.Body = cleanBody
	}
	if hasDesc {
		cleanDesc := truncateRunes(collapseSingleLine(newDesc), maxMemoryDescRunes)
		if cleanDesc == "" {
			cleanDesc = deriveMemoryDescription(entry.Body, entry.Title)
		}
		entry.Description = cleanDesc
	}
	entry.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	if err := writeFileAtomic0600(targetPath, []byte(formatMemoryMarkdown(entry))); err != nil {
		return SoftError("Failed to update memory '%s': %v", normID, err)
	}
	if layer == "project" {
		s.writeScopeMeta(target)
	}

	res := map[string]any{
		"ok":          true,
		"layer":       entry.Layer,
		"id":          entry.ID,
		"title":       entry.Title,
		"description": entry.Description,
		"updated_at":  entry.UpdatedAt,
	}
	target.applyResponseMeta(res)
	return memoryOK("update_memory", res)
}

func (s *MemoryStore) toolForgetMemory(execCtx ExecContext, args map[string]any) ToolResult {
	layerRaw, _ := ArgString(args, "layer")
	idRaw, _ := ArgString(args, "id")
	if strings.TrimSpace(layerRaw) == "" {
		return SoftError("Missing required parameter: layer ('project' or 'global')")
	}
	if strings.TrimSpace(idRaw) == "" {
		return SoftError("Missing required parameter: id")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	target, err := s.resolveLayerDir(execCtx, layerRaw)
	if err != nil {
		return SoftError("%v", err)
	}
	layer := target.Layer
	dirPath := target.DirPath
	normID, targetPath, err := safeMemoryFilePath(dirPath, idRaw)
	if err != nil {
		return SoftError("Invalid memory id: %v", err)
	}
	info, err := os.Stat(targetPath)
	if err != nil {
		if os.IsNotExist(err) {
			return SoftError("Memory '%s' not found in layer '%s'.", normID, layer)
		}
		return SoftError("Failed to read memory '%s': %v", normID, err)
	}
	raw, err := os.ReadFile(targetPath)
	if err == nil {
		entry := parseMemoryMarkdown(string(raw), normID, layer, info.ModTime(), info.ModTime())
		if entry.Pinned {
			return SoftError("Memory '%s' is pinned by the user and protected from AI deletion. Ask the user to unpin or delete it manually.", normID)
		}
	}
	if err := os.Remove(targetPath); err != nil {
		return SoftError("Failed to delete memory '%s': %v", normID, err)
	}

	res := map[string]any{
		"ok":      true,
		"layer":   layer,
		"id":      normID,
		"deleted": true,
	}
	target.applyResponseMeta(res)
	return memoryOK("forget_memory", res)
}
