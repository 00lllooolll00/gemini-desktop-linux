package tools

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	mcpImagesDirName   = "mcp-images"
	mcpImagesIndexName = "index.json"
	mcpImagesMaxCount  = 200
	mcpImagesMaxAge    = 7 * 24 * time.Hour
	mcpImagesMaxBytes  = 20 << 20 // 20 MiB per cached preview image
)

var validMcpImageNameRe = regexp.MustCompile(`^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$`)

// McpImageRecord describes a cached MCP tool output image for local desktop rendering.
type McpImageRecord struct {
	ID        string `json:"id"`
	FileName  string `json:"fileName"`
	ChatID    string `json:"chatId"`
	Server    string `json:"server"`
	Tool      string `json:"tool"`
	MimeType  string `json:"mimeType"`
	Size      int    `json:"size"`
	CreatedAt int64  `json:"createdAt"`
}

type mcpImageIndexFile struct {
	Version int              `json:"version"`
	Images  []McpImageRecord `json:"images"`
}

// mcpImageStore persists MCP-returned images locally under <stateDir>/mcp-images
// so the Electron desktop renderer can display them inline safely without third-party uploads.
type mcpImageStore struct {
	mu       sync.Mutex
	dir      string
	maxCount int
	maxAge   time.Duration
}

func newMcpImageStore(stateDir string) *mcpImageStore {
	dir := ""
	if strings.TrimSpace(stateDir) != "" {
		dir = filepath.Join(strings.TrimSpace(stateDir), mcpImagesDirName)
	} else if base, err := DefaultStateBaseDir(); err == nil && strings.TrimSpace(base) != "" {
		dir = filepath.Join(base, mcpImagesDirName)
	}
	return &mcpImageStore{
		dir:      dir,
		maxCount: mcpImagesMaxCount,
		maxAge:   mcpImagesMaxAge,
	}
}

func (s *mcpImageStore) SetStateDir(stateDir string) {
	if s == nil {
		return
	}
	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" {
		return
	}
	s.mu.Lock()
	s.dir = filepath.Join(stateDir, mcpImagesDirName)
	s.mu.Unlock()
}

func (s *mcpImageStore) Dir() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dir
}

func isPreviewableImageMIME(mimeType string) bool {
	switch normalizeMimeType(mimeType) {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return true
	default:
		return false
	}
}

func previewExtensionForMIME(mimeType string) string {
	switch normalizeMimeType(mimeType) {
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	default:
		return ".png"
	}
}

func randomHexToken(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	}
	return hex.EncodeToString(b)
}

func shortFileToken(s string, maxLen int) string {
	tok := sanitizeFileToken(s)
	if len(tok) > maxLen {
		return tok[:maxLen]
	}
	return tok
}

// Save writes raw image bytes to <stateDir>/mcp-images/ and records metadata in index.json.
func (s *mcpImageStore) Save(chatID, serverName, toolName, mimeType string, data []byte) (McpImageRecord, error) {
	if s == nil {
		return McpImageRecord{}, fmt.Errorf("image store not initialized")
	}
	mimeType = normalizeMimeType(mimeType)
	if !isPreviewableImageMIME(mimeType) {
		return McpImageRecord{}, fmt.Errorf("unsupported preview image mime: %s", mimeType)
	}
	if len(data) == 0 || len(data) > mcpImagesMaxBytes {
		return McpImageRecord{}, fmt.Errorf("invalid image size: %d bytes", len(data))
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if s.dir == "" {
		return McpImageRecord{}, fmt.Errorf("empty image cache dir")
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return McpImageRecord{}, err
	}

	now := time.Now()
	nowMs := now.UnixMilli()
	fileName := fmt.Sprintf("mcp_img_%d_%s_%s_%s%s",
		nowMs,
		randomHexToken(4),
		shortFileToken(serverName, 24),
		shortFileToken(toolName, 32),
		previewExtensionForMIME(mimeType),
	)
	if !validMcpImageNameRe.MatchString(fileName) {
		fileName = fmt.Sprintf("mcp_img_%d_%s%s", nowMs, randomHexToken(4), previewExtensionForMIME(mimeType))
	}

	targetPath := filepath.Join(s.dir, fileName)
	tmpImg := fmt.Sprintf("%s.tmp.%d", targetPath, now.UnixNano())
	if err := os.WriteFile(tmpImg, data, 0o600); err != nil {
		return McpImageRecord{}, err
	}
	if err := os.Rename(tmpImg, targetPath); err != nil {
		_ = os.Remove(tmpImg)
		return McpImageRecord{}, err
	}

	rec := McpImageRecord{
		ID:        fileName,
		FileName:  fileName,
		ChatID:    normalizeChatKey(chatID),
		Server:    strings.TrimSpace(serverName),
		Tool:      strings.TrimSpace(toolName),
		MimeType:  mimeType,
		Size:      len(data),
		CreatedAt: nowMs,
	}

	idx := s.loadIndexLocked()
	idx.Images = append(idx.Images, rec)
	s.pruneLocked(&idx, now)
	if err := s.saveIndexLocked(idx); err != nil {
		return rec, err
	}
	return rec, nil
}

func (s *mcpImageStore) loadIndexLocked() mcpImageIndexFile {
	idxPath := filepath.Join(s.dir, mcpImagesIndexName)
	raw, err := os.ReadFile(idxPath)
	if err != nil {
		return mcpImageIndexFile{Version: 1}
	}
	var idx mcpImageIndexFile
	if err := json.Unmarshal(raw, &idx); err != nil {
		return mcpImageIndexFile{Version: 1}
	}
	if idx.Version == 0 {
		idx.Version = 1
	}
	return idx
}

func (s *mcpImageStore) pruneLocked(idx *mcpImageIndexFile, now time.Time) {
	cutoffMs := int64(0)
	if s.maxAge > 0 {
		cutoffMs = now.Add(-s.maxAge).UnixMilli()
	}

	kept := make([]McpImageRecord, 0, len(idx.Images))
	var removeFiles []string
	for _, rec := range idx.Images {
		if !validMcpImageNameRe.MatchString(rec.FileName) {
			continue
		}
		if cutoffMs > 0 && rec.CreatedAt > 0 && rec.CreatedAt < cutoffMs {
			removeFiles = append(removeFiles, rec.FileName)
			continue
		}
		kept = append(kept, rec)
	}

	sort.SliceStable(kept, func(i, j int) bool {
		return kept[i].CreatedAt < kept[j].CreatedAt
	})

	if s.maxCount > 0 && len(kept) > s.maxCount {
		dropCount := len(kept) - s.maxCount
		for _, rec := range kept[:dropCount] {
			removeFiles = append(removeFiles, rec.FileName)
		}
		kept = append([]McpImageRecord(nil), kept[dropCount:]...)
	}

	idx.Images = kept
	for _, fn := range removeFiles {
		_ = os.Remove(filepath.Join(s.dir, fn))
	}
}

func (s *mcpImageStore) saveIndexLocked(idx mcpImageIndexFile) error {
	idx.Version = 1
	payload, err := json.MarshalIndent(idx, "", "  ")
	if err != nil {
		return err
	}
	idxPath := filepath.Join(s.dir, mcpImagesIndexName)
	tmpPath := fmt.Sprintf("%s.tmp.%d", idxPath, time.Now().UnixNano())
	if err := os.WriteFile(tmpPath, payload, 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, idxPath); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
