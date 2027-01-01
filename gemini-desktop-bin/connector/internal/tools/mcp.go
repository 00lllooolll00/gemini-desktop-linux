package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/mcp"

	"gemini-connector/internal/proto"
)

const (
	defaultMcpListTimeout = 30 * time.Second
	defaultMcpCallTimeout = 60 * time.Second
	maxMcpMessageBytes    = 32 << 20
	maxMcpStderrBytes     = 8 << 10
	maxListMcpBytes       = 64 * 1024
	maxMcpOutputBytes     = 256 * 1024
	maxMcpListPages       = 20
	mcpStopGrace          = 250 * time.Millisecond
	defaultMcpIdleTTL     = 3 * time.Minute
	defaultMcpListCacheTTL = 15 * time.Minute
	maxMcpListConcurrency = 8
)

// McpConfig mirrors the standard desktop/Antigravity MCP JSON structure.
type McpConfig struct {
	Servers map[string]McpServerConfig `json:"mcpServers"`
}

// McpServerConfig describes a local stdio or remote Streamable HTTP / SSE MCP server.
type McpServerConfig struct {
	Type           string            `json:"type,omitempty"`
	Command        string            `json:"command,omitempty"`
	Args           []string          `json:"args,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
	EnvFile        string            `json:"envFile,omitempty"`
	Cwd            string            `json:"cwd,omitempty"`
	ServerURL      string            `json:"serverUrl,omitempty"`
	URL            string            `json:"url,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	OAuth          *McpOAuthConfig   `json:"oauth,omitempty"`
	DisplayName    string            `json:"displayName,omitempty"`
	Description    string            `json:"description,omitempty"`
	Disabled       bool              `json:"disabled,omitempty"`
	TimeoutSeconds int               `json:"timeoutSeconds,omitempty"`
	ToolPrefix     string            `json:"toolPrefix,omitempty"`
	ExcludeTools   []string          `json:"excludeTools,omitempty"`
}

// McpServerOverride applies Gemini Desktop-only per-server overrides without modifying
// a shared Antigravity mcp_config.json file.
type McpServerOverride struct {
	Disabled     *bool    `json:"disabled,omitempty"`
	Description  string   `json:"description,omitempty"`
	ToolPrefix   string   `json:"toolPrefix,omitempty"`
	ExcludeTools []string `json:"excludeTools,omitempty"`
}

// DefaultMcpOverridesPath returns $XDG_CONFIG_HOME/gemini-desktop/mcp-overrides.json
// or ~/.config/gemini-desktop/mcp-overrides.json.
func DefaultMcpOverridesPath() (string, error) {
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(cfgHome, "gemini-desktop", "mcp-overrides.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user config directory")
	}
	return filepath.Join(home, ".config", "gemini-desktop", "mcp-overrides.json"), nil
}

func (c McpServerConfig) remoteURL() string {
	return c.remoteURLWith(os.LookupEnv)
}

func (c McpServerConfig) remoteURLWith(lookup func(string) (string, bool)) string {
	if u := expandMcpValue(strings.TrimSpace(c.ServerURL), lookup); u != "" {
		return u
	}
	return expandMcpValue(strings.TrimSpace(c.URL), lookup)
}

// AntigravityMcpConfigPath returns ~/.gemini/config/mcp_config.json.
func AntigravityMcpConfigPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user home directory")
	}
	return filepath.Join(home, ".gemini", "config", "mcp_config.json"), nil
}

// DefaultMcpConfigPath returns $XDG_CONFIG_HOME/gemini-desktop/mcp_config.json
// or ~/.config/gemini-desktop/mcp_config.json.
func DefaultMcpConfigPath() (string, error) {
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(cfgHome, "gemini-desktop", "mcp_config.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user config directory")
	}
	return filepath.Join(home, ".config", "gemini-desktop", "mcp_config.json"), nil
}

// ResolveMcpConfigPath returns the Antigravity or Gemini Desktop MCP config path.
func ResolveMcpConfigPath(useAntigravity bool) (string, error) {
	if useAntigravity {
		return AntigravityMcpConfigPath()
	}
	return DefaultMcpConfigPath()
}

type mcpClientKey struct {
	chatID string
	server string
}

type mcpClientEntry struct {
	client *mcpClient
	cfgSig string
}

type mcpListCacheEntry struct {
	cfgSig    string
	tools     []mcpToolDef
	expiresAt time.Time
}

type idleConnCloser interface {
	CloseIdleConnections()
}

// McpManager manages MCP server connections cached per chat via the official MCP Go SDK.
type McpManager struct {
	configPath    string
	overridesPath string
	envFilePath   string
	oauthStore    *mcpOAuthStore
	imageStore    *mcpImageStore
	log           *log.Logger

	mu                sync.Mutex
	attachments       *AttachmentManager
	memory            *MemoryStore
	hasLoaded         bool
	lastExists        bool
	lastMod           time.Time
	lastSize          int64
	lastOverrideExist bool
	lastOverrideMod   time.Time
	lastOverrideSize  int64
	servers           map[string]McpServerConfig
	overrides         map[string]McpServerOverride
	clients           map[mcpClientKey]*mcpClientEntry
	listCacheTTL      time.Duration
	listCache         map[string]mcpListCacheEntry
	nowFn             func() time.Time
	idleTTL           time.Duration
	idleTimers        map[string]*time.Timer
	onIdleCleanup     func()
}

// NewMcpManager creates an McpManager reading configPath (or DefaultMcpConfigPath when empty).
func NewMcpManager(configPath string, logger *log.Logger) *McpManager {
	trimmedCfg := strings.TrimSpace(configPath)
	useDefaultOverrides := trimmedCfg == ""
	if trimmedCfg == "" {
		if p, err := DefaultMcpConfigPath(); err == nil {
			trimmedCfg = p
		}
	} else {
		if defP, err := DefaultMcpConfigPath(); err == nil && filepath.Clean(trimmedCfg) == filepath.Clean(defP) {
			useDefaultOverrides = true
		} else if agP, err := AntigravityMcpConfigPath(); err == nil && filepath.Clean(trimmedCfg) == filepath.Clean(agP) {
			useDefaultOverrides = true
		}
	}
	if logger == nil {
		logger = log.Default()
	}
	envPath, _ := DefaultMcpEnvFilePath()
	overridesPath := ""
	if useDefaultOverrides {
		if p, err := DefaultMcpOverridesPath(); err == nil {
			overridesPath = strings.TrimSpace(p)
		}
	}
	return &McpManager{
		configPath:    trimmedCfg,
		overridesPath: overridesPath,
		envFilePath:   strings.TrimSpace(envPath),
		oauthStore:    newMcpOAuthStore("", logger),
		imageStore:    newMcpImageStore(""),
		log:           logger,
		servers:       make(map[string]McpServerConfig),
		clients:       make(map[mcpClientKey]*mcpClientEntry),
		listCacheTTL:  defaultMcpListCacheTTL,
		listCache:     make(map[string]mcpListCacheEntry),
		nowFn:         time.Now,
		idleTTL:       defaultMcpIdleTTL,
		idleTimers:    make(map[string]*time.Timer),
	}
}

// SetOverridesPath configures an optional mcp-overrides.json path (used for per-server
// toolPrefix / excludeTools overrides without touching shared Antigravity mcp_config.json).
func (m *McpManager) SetOverridesPath(overridesPath string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.overridesPath = strings.TrimSpace(overridesPath)
	m.hasLoaded = false
	m.lastOverrideExist = false
	m.lastOverrideMod = time.Time{}
	m.lastOverrideSize = 0
	clear(m.listCache)
	m.mu.Unlock()
}

// SetStateDir configures where MCP OAuth tokens (mcp-oauth.json) and cached MCP preview images (mcp-images/) are persisted.
func (m *McpManager) SetStateDir(stateDir string) {
	if m == nil {
		return
	}
	stateDir = strings.TrimSpace(stateDir)
	if stateDir == "" {
		return
	}
	m.mu.Lock()
	store := m.oauthStore
	imgStore := m.imageStore
	m.mu.Unlock()
	if store != nil {
		store.SetPath(filepath.Join(stateDir, "mcp-oauth.json"))
	}
	if imgStore != nil {
		imgStore.SetStateDir(stateDir)
	}
}

// SetEnvFilePath overrides the default ~/.config/gemini-desktop/mcp.env path.
func (m *McpManager) SetEnvFilePath(envPath string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.envFilePath = strings.TrimSpace(envPath)
	clear(m.listCache)
	m.mu.Unlock()
}

// SetOAuthBrowserOpener overrides the browser launcher used for interactive MCP OAuth flows.
func (m *McpManager) SetOAuthBrowserOpener(fn func(string) error) {
	if m == nil {
		return
	}
	m.mu.Lock()
	store := m.oauthStore
	m.mu.Unlock()
	if store != nil {
		store.SetBrowserOpener(fn)
	}
}

// ClearOAuthCache removes all persisted MCP OAuth tokens and closes cached clients.
func (m *McpManager) ClearOAuthCache() error {
	if m == nil {
		return nil
	}
	m.CloseAll()
	if m.oauthStore != nil {
		return m.oauthStore.ClearAll()
	}
	return nil
}

// SetIdleTTL configures how long cached MCP clients stay warm after ScheduleStopChat.
func (m *McpManager) SetIdleTTL(d time.Duration) {
	if m == nil {
		return
	}
	if d < 0 {
		d = 0
	}
	m.mu.Lock()
	m.idleTTL = d
	m.mu.Unlock()
}

// SetOnIdleCleanup registers a callback invoked after idle MCP clients or
// temporary list_mcp probe clients are closed.
func (m *McpManager) SetOnIdleCleanup(fn func()) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.onIdleCleanup = fn
	m.mu.Unlock()
}

// SetListCacheTTL configures the TTL for cached list_mcp tool metadata.
// Non-positive durations disable tool-list caching.
func (m *McpManager) SetListCacheTTL(d time.Duration) {
	if m == nil {
		return
	}
	if d < 0 {
		d = 0
	}
	m.mu.Lock()
	m.listCacheTTL = d
	if d == 0 {
		clear(m.listCache)
	}
	m.mu.Unlock()
}

// ClearListCache invalidates all cached list_mcp tool metadata entries.
func (m *McpManager) ClearListCache() {
	if m == nil {
		return
	}
	m.mu.Lock()
	clear(m.listCache)
	m.mu.Unlock()
}

func (m *McpManager) nowLocked() time.Time {
	if m.nowFn != nil {
		return m.nowFn()
	}
	return time.Now()
}

func cloneMcpToolDefs(src []mcpToolDef) []mcpToolDef {
	if len(src) == 0 {
		return nil
	}
	out := make([]mcpToolDef, len(src))
	copy(out, src)
	return out
}

func (m *McpManager) getCachedToolList(serverName, cfgSig string) ([]mcpToolDef, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.listCacheTTL <= 0 || m.listCache == nil {
		return nil, false
	}
	ent, ok := m.listCache[serverName]
	if !ok {
		return nil, false
	}
	if ent.cfgSig != cfgSig || !m.nowLocked().Before(ent.expiresAt) {
		delete(m.listCache, serverName)
		return nil, false
	}
	return cloneMcpToolDefs(ent.tools), true
}

func (m *McpManager) putCachedToolList(serverName, cfgSig string, tools []mcpToolDef) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.listCacheTTL <= 0 {
		return
	}
	if m.listCache == nil {
		m.listCache = make(map[string]mcpListCacheEntry)
	}
	m.listCache[serverName] = mcpListCacheEntry{
		cfgSig:    cfgSig,
		tools:     cloneMcpToolDefs(tools),
		expiresAt: m.nowLocked().Add(m.listCacheTTL),
	}
}

func (m *McpManager) getOnIdleCleanup() func() {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	fn := m.onIdleCleanup
	m.mu.Unlock()
	return fn
}

func (m *McpManager) cancelIdleTimerLocked(chatKey string) {
	if timer, ok := m.idleTimers[chatKey]; ok {
		timer.Stop()
		delete(m.idleTimers, chatKey)
	}
}

func (m *McpManager) cancelAllIdleTimersLocked() {
	for chatKey, timer := range m.idleTimers {
		timer.Stop()
		delete(m.idleTimers, chatKey)
	}
}

// SetAttachments configures the AttachmentManager used to upload multimodal MCP outputs.
func (m *McpManager) SetAttachments(attachments *AttachmentManager) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.attachments = attachments
	m.mu.Unlock()
}

// SetMemoryStore attaches the built-in Kettu-style MemoryStore as virtual MCP server "memory".
func (m *McpManager) SetMemoryStore(store *MemoryStore) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.memory = store
	m.mu.Unlock()
}

func (m *McpManager) getMemoryStore() *MemoryStore {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	store := m.memory
	m.mu.Unlock()
	return store
}

func (m *McpManager) isBuiltinMemoryDisabled() bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	ovPath := m.overridesPath
	cached := m.overrides
	loaded := m.hasLoaded
	m.mu.Unlock()
	if loaded && cached != nil {
		if ov, ok := cached[MemoryServerName]; ok && ov.Disabled != nil && *ov.Disabled {
			return true
		}
		return false
	}
	if ovPath != "" {
		if overrides, err := loadMcpOverridesFile(ovPath); err == nil {
			if ov, ok := overrides[MemoryServerName]; ok && ov.Disabled != nil && *ov.Disabled {
				return true
			}
		}
	}
	return false
}

func (m *McpManager) getAttachments() *AttachmentManager {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	att := m.attachments
	m.mu.Unlock()
	return att
}

// SetConfigPath switches the active MCP config file and closes all cached clients.
func (m *McpManager) SetConfigPath(configPath string) {
	configPath = strings.TrimSpace(configPath)
	m.mu.Lock()
	if m.configPath == configPath {
		m.mu.Unlock()
		return
	}
	m.configPath = configPath
	if defP, err := DefaultMcpConfigPath(); err == nil && filepath.Clean(configPath) == filepath.Clean(defP) {
		if ov, oerr := DefaultMcpOverridesPath(); oerr == nil {
			m.overridesPath = strings.TrimSpace(ov)
		}
	} else if agP, err := AntigravityMcpConfigPath(); err == nil && filepath.Clean(configPath) == filepath.Clean(agP) {
		if ov, oerr := DefaultMcpOverridesPath(); oerr == nil {
			m.overridesPath = strings.TrimSpace(ov)
		}
	}
	m.hasLoaded = false
	m.lastExists = false
	m.lastMod = time.Time{}
	m.lastSize = 0
	m.lastOverrideExist = false
	m.lastOverrideMod = time.Time{}
	m.lastOverrideSize = 0
	m.servers = make(map[string]McpServerConfig)
	clear(m.listCache)
	m.cancelAllIdleTimersLocked()
	var toClose []*mcpClient
	for k, ent := range m.clients {
		toClose = append(toClose, ent.client)
		delete(m.clients, k)
	}
	m.mu.Unlock()
	m.log.Printf("[McpTools] Switched MCP config path to %s", configPath)
	closeMcpClientsAsync(toClose)
}

func normalizeChatKey(chatID string) string {
	chatID = strings.TrimSpace(chatID)
	if chatID == "" {
		return "default"
	}
	return chatID
}

func configSignature(cfg McpServerConfig) string {
	b, _ := json.Marshal(cfg)
	return string(b)
}

func loadMcpOverridesFile(filePath string) (map[string]McpServerOverride, error) {
	if strings.TrimSpace(filePath) == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	if len(bytesTrimSpace(raw)) == 0 {
		return nil, nil
	}
	var wrapped struct {
		Servers map[string]McpServerOverride `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &wrapped); err == nil && len(wrapped.Servers) > 0 {
		return wrapped.Servers, nil
	}
	var flat map[string]McpServerOverride
	if err := json.Unmarshal(raw, &flat); err != nil {
		return nil, err
	}
	delete(flat, "mcpServers")
	return flat, nil
}

func isMcpToolExcluded(rawToolName string, patterns []string) bool {
	if len(patterns) == 0 {
		return false
	}
	lowerName := strings.ToLower(strings.TrimSpace(rawToolName))
	if lowerName == "" {
		return true
	}
	for _, rawPat := range patterns {
		pat := strings.ToLower(strings.TrimSpace(rawPat))
		if pat == "" {
			continue
		}
		if pat == lowerName {
			return true
		}
		if matched, err := path.Match(pat, lowerName); err == nil && matched {
			return true
		}
	}
	return false
}

func exposedMcpToolName(rawToolName, prefix string) string {
	p := strings.TrimSpace(prefix)
	if p == "" || strings.HasPrefix(rawToolName, p) {
		return rawToolName
	}
	return p + rawToolName
}

func resolveUpstreamMcpToolName(requestedName, prefix string) string {
	p := strings.TrimSpace(prefix)
	if p != "" && strings.HasPrefix(requestedName, p) {
		trimmed := strings.TrimPrefix(requestedName, p)
		if trimmed != "" {
			return trimmed
		}
	}
	return requestedName
}

func (m *McpManager) reloadConfig() map[string]McpServerConfig {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.configPath == "" {
		return map[string]McpServerConfig{}
	}
	ovExist := false
	var ovMod time.Time
	var ovSize int64
	if m.overridesPath != "" {
		if ovInfo, ovErr := os.Stat(m.overridesPath); ovErr == nil {
			ovExist = true
			ovMod = ovInfo.ModTime()
			ovSize = ovInfo.Size()
		}
	}
	ovUnchanged := ovExist == m.lastOverrideExist && (!ovExist || (ovMod.Equal(m.lastOverrideMod) && ovSize == m.lastOverrideSize))

	info, err := os.Stat(m.configPath)
	if err != nil {
		if os.IsNotExist(err) {
			var toClose []*mcpClient
			if !m.hasLoaded || m.lastExists {
				for k, ent := range m.clients {
					toClose = append(toClose, ent.client)
					delete(m.clients, k)
				}
			}
			m.hasLoaded = true
			m.lastExists = false
			m.lastMod = time.Time{}
			m.lastSize = 0
			m.lastOverrideExist = ovExist
			m.lastOverrideMod = ovMod
			m.lastOverrideSize = ovSize
			m.servers = make(map[string]McpServerConfig)
			clear(m.listCache)
			if overrides, ovErr := loadMcpOverridesFile(m.overridesPath); ovErr == nil {
				m.overrides = overrides
			} else {
				m.overrides = nil
			}
			closeMcpClientsAsync(toClose)
			return map[string]McpServerConfig{}
		}
		m.log.Printf("[McpTools] Failed to stat MCP config %s: %v", m.configPath, err)
		return copyServerMap(m.servers)
	}

	if m.hasLoaded && m.lastExists && info.ModTime().Equal(m.lastMod) && info.Size() == m.lastSize && ovUnchanged {
		return copyServerMap(m.servers)
	}

	raw, err := os.ReadFile(m.configPath)
	if err != nil {
		m.log.Printf("[McpTools] Failed to read MCP config %s: %v", m.configPath, err)
		return copyServerMap(m.servers)
	}

	var cfg McpConfig
	if len(bytesTrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			m.log.Printf("[McpTools] Failed to parse MCP config %s: %v", m.configPath, err)
			m.hasLoaded = true
			m.lastExists = true
			m.lastMod = info.ModTime()
			m.lastSize = info.Size()
			m.lastOverrideExist = ovExist
			m.lastOverrideMod = ovMod
			m.lastOverrideSize = ovSize
			m.servers = make(map[string]McpServerConfig)
			clear(m.listCache)
			var toClose []*mcpClient
			for k, ent := range m.clients {
				toClose = append(toClose, ent.client)
				delete(m.clients, k)
			}
			closeMcpClientsAsync(toClose)
			return map[string]McpServerConfig{}
		}
	}

	overrides, ovErr := loadMcpOverridesFile(m.overridesPath)
	if ovErr != nil {
		m.log.Printf("[McpTools] Failed to parse MCP overrides %s: %v", m.overridesPath, ovErr)
	}

	next := make(map[string]McpServerConfig, len(cfg.Servers))
	for name, srv := range cfg.Servers {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if ov, ok := overrides[name]; ok {
			if ov.Disabled != nil {
				srv.Disabled = *ov.Disabled
			}
			if strings.TrimSpace(ov.Description) != "" {
				srv.Description = ov.Description
			}
			if strings.TrimSpace(ov.ToolPrefix) != "" {
				srv.ToolPrefix = strings.TrimSpace(ov.ToolPrefix)
			}
			if len(ov.ExcludeTools) > 0 {
				srv.ExcludeTools = append(append([]string(nil), srv.ExcludeTools...), ov.ExcludeTools...)
			}
		}
		next[name] = srv
	}

	m.lastOverrideExist = ovExist
	m.lastOverrideMod = ovMod
	m.lastOverrideSize = ovSize
	m.overrides = overrides

	var toClose []*mcpClient
	for k, ent := range m.clients {
		srv, ok := next[k.server]
		if !ok || srv.Disabled || ent.cfgSig != configSignature(srv) {
			toClose = append(toClose, ent.client)
			delete(m.clients, k)
		}
	}
	for name, cached := range m.listCache {
		srv, ok := next[name]
		if !ok || srv.Disabled || cached.cfgSig != configSignature(srv) {
			delete(m.listCache, name)
		}
	}
	closeMcpClientsAsync(toClose)

	m.hasLoaded = true
	m.lastExists = true
	m.lastMod = info.ModTime()
	m.lastSize = info.Size()
	m.servers = next
	return copyServerMap(m.servers)
}

func bytesTrimSpace(b []byte) string {
	return strings.TrimSpace(string(b))
}

func closeMcpClientsAsync(clients []*mcpClient) {
	if len(clients) == 0 {
		return
	}
	if len(clients) == 1 {
		if clients[0] != nil {
			_ = clients[0].Close()
		}
		return
	}
	var wg sync.WaitGroup
	for _, c := range clients {
		if c == nil {
			continue
		}
		wg.Add(1)
		go func(client *mcpClient) {
			defer wg.Done()
			_ = client.Close()
		}(c)
	}
	wg.Wait()
}

func copyServerMap(src map[string]McpServerConfig) map[string]McpServerConfig {
	out := make(map[string]McpServerConfig, len(src))
	for k, v := range src {
		out[k] = v
	}
	return out
}

func (m *McpManager) getOrStartClient(ctx context.Context, chatID, serverName string, srv McpServerConfig) (*mcpClient, error) {
	key := mcpClientKey{chatID: normalizeChatKey(chatID), server: serverName}
	sig := configSignature(srv)

	m.mu.Lock()
	ent, ok := m.clients[key]
	if ok && ent.client != nil && ent.cfgSig == sig && !ent.client.isClosed() {
		m.cancelIdleTimerLocked(key.chatID)
		client := ent.client
		m.mu.Unlock()
		return client, nil
	}
	var stale *mcpClient
	if ok && ent.client != nil {
		stale = ent.client
		delete(m.clients, key)
		m.log.Printf("[McpTools] Cached client for '%s' in chat '%s' disconnected, restarting", serverName, key.chatID)
	}
	m.mu.Unlock()

	if stale != nil {
		_ = stale.Close()
	}

	m.mu.Lock()
	envPath := m.envFilePath
	cfgDir := filepath.Dir(m.configPath)
	oauthStore := m.oauthStore
	m.mu.Unlock()

	client, err := startMcpClientWithDeps(ctx, serverName, srv, envPath, cfgDir, oauthStore, m.log)
	if err != nil {
		m.log.Printf("[McpTools] Failed to start MCP server '%s': %v", serverName, err)
		return nil, err
	}

	m.mu.Lock()
	if prev, exists := m.clients[key]; exists && prev.client != nil && !prev.client.isClosed() && prev.cfgSig == sig {
		m.cancelIdleTimerLocked(key.chatID)
		existing := prev.client
		m.mu.Unlock()
		_ = client.Close()
		return existing, nil
	}
	m.cancelIdleTimerLocked(key.chatID)
	m.clients[key] = &mcpClientEntry{client: client, cfgSig: sig}
	m.log.Printf("[McpTools] Started and cached MCP client for '%s' in chat '%s'", serverName, key.chatID)
	m.mu.Unlock()
	return client, nil
}

func (m *McpManager) evictClient(chatID, serverName string, target *mcpClient) {
	key := mcpClientKey{chatID: normalizeChatKey(chatID), server: serverName}
	m.mu.Lock()
	ent, ok := m.clients[key]
	var toClose *mcpClient
	if ok && (target == nil || ent.client == target) {
		toClose = ent.client
		delete(m.clients, key)
	}
	m.mu.Unlock()
	if toClose != nil {
		_ = toClose.Close()
	}
}

// ScheduleStopChat keeps cached MCP clients warm until idleTTL elapses without reuse.
func (m *McpManager) ScheduleStopChat(chatID string) {
	if m == nil {
		return
	}
	chatKey := normalizeChatKey(chatID)
	m.mu.Lock()
	count := 0
	for k := range m.clients {
		if k.chatID == chatKey {
			count++
		}
	}
	if count == 0 {
		m.cancelIdleTimerLocked(chatKey)
		m.mu.Unlock()
		return
	}
	ttl := m.idleTTL
	if ttl <= 0 {
		m.mu.Unlock()
		m.StopChat(chatID)
		return
	}
	m.cancelIdleTimerLocked(chatKey)
	m.log.Printf("[McpTools] Keeping %d MCP client(s) warm for chat '%s' (%s idle TTL)", count, chatKey, ttl)
	var timer *time.Timer
	timer = time.AfterFunc(ttl, func() {
		m.mu.Lock()
		if m.idleTimers[chatKey] != timer {
			m.mu.Unlock()
			return
		}
		delete(m.idleTimers, chatKey)
		var toClose []*mcpClient
		for k, ent := range m.clients {
			if k.chatID == chatKey {
				toClose = append(toClose, ent.client)
				delete(m.clients, k)
			}
		}
		if len(toClose) > 0 {
			m.log.Printf("[McpTools] Stopping %d idle MCP client(s) for chat '%s'", len(toClose), chatKey)
		}
		onCleanup := m.onIdleCleanup
		m.mu.Unlock()
		closeMcpClientsAsync(toClose)
		if len(toClose) > 0 && onCleanup != nil {
			onCleanup()
		}
	})
	m.idleTimers[chatKey] = timer
	m.mu.Unlock()
}

// StopChat closes and removes all cached MCP clients belonging to chatID.
func (m *McpManager) StopChat(chatID string) {
	chatKey := normalizeChatKey(chatID)
	m.mu.Lock()
	m.cancelIdleTimerLocked(chatKey)
	var toClose []*mcpClient
	for k, ent := range m.clients {
		if k.chatID == chatKey {
			toClose = append(toClose, ent.client)
			delete(m.clients, k)
		}
	}
	if len(toClose) > 0 {
		m.log.Printf("[McpTools] Stopping %d MCP client(s) for chat '%s'", len(toClose), chatKey)
	}
	m.mu.Unlock()
	closeMcpClientsAsync(toClose)
}

// CloseAll closes all cached MCP clients and clears cached tool metadata.
func (m *McpManager) CloseAll() {
	m.mu.Lock()
	m.cancelAllIdleTimersLocked()
	clear(m.listCache)
	var toClose []*mcpClient
	for k, ent := range m.clients {
		toClose = append(toClose, ent.client)
		delete(m.clients, k)
	}
	m.mu.Unlock()
	closeMcpClientsAsync(toClose)
}

func (m *McpManager) getExistingClient(chatID, serverName, sig string) (*mcpClient, bool) {
	key := mcpClientKey{chatID: normalizeChatKey(chatID), server: serverName}
	m.mu.Lock()
	ent, ok := m.clients[key]
	if ok && ent.client != nil && ent.cfgSig == sig && !ent.client.isClosed() {
		m.cancelIdleTimerLocked(key.chatID)
		client := ent.client
		m.mu.Unlock()
		return client, true
	}
	var stale *mcpClient
	if ok && ent.client != nil {
		stale = ent.client
		delete(m.clients, key)
	}
	m.mu.Unlock()
	if stale != nil {
		_ = stale.Close()
	}
	return nil, false
}

// ListServers implements upstream ListMcpTool: returns {"servers": [...]}.
func (m *McpManager) ListServers(ctx context.Context, chatID, serverFilter string) map[string]any {
	return m.ListServersWithOptions(ctx, chatID, serverFilter, false)
}

// ListServersWithOptions lists MCP servers and tools, optionally bypassing cached tool metadata.
func (m *McpManager) ListServersWithOptions(ctx context.Context, chatID, serverFilter string, bypassCache bool) map[string]any {
	serversCfg := m.reloadConfig()
	serverFilter = strings.TrimSpace(serverFilter)

	names := make([]string, 0, len(serversCfg)+1)
	for name, srv := range serversCfg {
		if srv.Disabled {
			continue
		}
		if serverFilter != "" && name != serverFilter {
			continue
		}
		names = append(names, name)
	}

	memStore := m.getMemoryStore()
	_, hasExternalMemory := serversCfg[MemoryServerName]
	includeBuiltinMemory := memStore != nil && !hasExternalMemory && !m.isBuiltinMemoryDisabled() &&
		(serverFilter == "" || serverFilter == MemoryServerName)
	if includeBuiltinMemory {
		names = append(names, MemoryServerName)
	}
	sort.Strings(names)

	if len(names) == 0 {
		return map[string]any{"servers": []any{}}
	}

	var probedClosed atomic.Bool

	listOne := func(name string) map[string]any {
		if includeBuiltinMemory && name == MemoryServerName {
			return memStore.ServerEntry()
		}
		srv := serversCfg[name]
		entry := map[string]any{
			"name":  name,
			"tools": []map[string]any{},
		}
		if dn := strings.TrimSpace(srv.DisplayName); dn != "" {
			entry["displayName"] = dn
		}
		desc := strings.TrimSpace(srv.Description)
		sig := configSignature(srv)

		var listed []mcpToolDef
		var err error
		if !bypassCache {
			if cached, ok := m.getCachedToolList(name, sig); ok {
				listed = cached
				goto formatTools
			}
		}

		{
			listCtx, cancel := context.WithTimeout(ctx, m.effectiveListTimeout(srv))
			if existing, ok := m.getExistingClient(chatID, name, sig); ok {
				listed, err = existing.listTools(listCtx)
				if err != nil {
					m.evictClient(chatID, name, existing)
				}
			} else {
				m.mu.Lock()
				envPath := m.envFilePath
				cfgDir := filepath.Dir(m.configPath)
				oauthStore := m.oauthStore
				m.mu.Unlock()

				var probeClient *mcpClient
				probeClient, err = startMcpClientWithDeps(listCtx, name, srv, envPath, cfgDir, oauthStore, m.log)
				if err == nil {
					listed, err = probeClient.listTools(listCtx)
					_ = probeClient.Close()
					probedClosed.Store(true)
				}
			}
			cancel()
		}

		if err != nil {
			m.log.Printf("[McpTools] Failed to list tools for '%s': %v", name, err)
			errSuffix := fmt.Sprintf(" (Failed to load tools: %v)", err)
			if desc != "" {
				entry["description"] = desc + errSuffix
			} else {
				entry["description"] = strings.TrimPrefix(errSuffix, " ")
			}
			return entry
		}
		m.putCachedToolList(name, sig, listed)

	formatTools:
		if desc != "" {
			entry["description"] = desc
		}

		toolMaps := make([]map[string]any, 0, len(listed))
		for _, td := range listed {
			if td.Name == "" || isMcpToolExcluded(td.Name, srv.ExcludeTools) {
				continue
			}
			tm := map[string]any{
				"name": exposedMcpToolName(td.Name, srv.ToolPrefix),
				"toolAnnotations": map[string]any{
					"destructiveHint": td.DestructiveHint,
				},
			}
			if td.Description != "" {
				tm["description"] = td.Description
			}
			if len(td.InputSchema) > 0 {
				tm["inputSchema"] = td.InputSchema
			}
			toolMaps = append(toolMaps, tm)
		}
		entry["tools"] = toolMaps
		return entry
	}

	entries := make([]map[string]any, len(names))
	if len(names) == 1 {
		entries[0] = listOne(names[0])
	} else {
		workers := len(names)
		if workers > maxMcpListConcurrency {
			workers = maxMcpListConcurrency
		}
		sem := make(chan struct{}, workers)
		var wg sync.WaitGroup
		for i, name := range names {
			wg.Add(1)
			go func(idx int, srvName string) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				entries[idx] = listOne(srvName)
			}(i, name)
		}
		wg.Wait()
	}

	if probedClosed.Load() {
		if onCleanup := m.getOnIdleCleanup(); onCleanup != nil {
			onCleanup()
		}
	}

	enforceListMcpBudget(entries, maxListMcpBytes)
	out := make([]any, len(entries))
	for i, e := range entries {
		out[i] = e
	}
	return map[string]any{"servers": out}
}

func enforceListMcpBudget(entries []map[string]any, maxBytes int) {
	payloadSize := func() int {
		b, err := json.Marshal(map[string]any{"servers": entries})
		if err != nil {
			return 0
		}
		return len(b)
	}
	if payloadSize() <= maxBytes {
		return
	}
	for _, srv := range entries {
		toolsList, _ := srv["tools"].([]map[string]any)
		for _, tm := range toolsList {
			delete(tm, "inputSchema")
		}
	}
	if payloadSize() <= maxBytes {
		return
	}
	const omittedNotice = " (Tool descriptions omitted to fit the output limit.)"
	for _, srv := range entries {
		toolsList, _ := srv["tools"].([]map[string]any)
		if len(toolsList) == 0 {
			continue
		}
		for _, tm := range toolsList {
			delete(tm, "description")
		}
		if desc, _ := srv["description"].(string); desc != "" {
			if !strings.Contains(desc, omittedNotice) {
				srv["description"] = desc + omittedNotice
			}
		} else {
			srv["description"] = strings.TrimSpace(omittedNotice)
		}
	}
}

// ExecuteTool implements upstream ExecuteMcpTool: returns {"server", "tool", "output"}
// (plus any multimodal Attachments) or SoftError.
func (m *McpManager) ExecuteTool(ctx context.Context, chatID, serverName, toolName string, args map[string]any, destructiveHint bool) ToolResult {
	return m.ExecuteToolWithExecContext(ctx, ExecContext{ChatID: chatID}, serverName, toolName, args, destructiveHint)
}

// ExecuteToolWithExecContext executes an MCP tool with full ExecContext (AccountKey + ChatID),
// handling built-in virtual MCP servers (such as "memory") as well as configured external servers.
func (m *McpManager) ExecuteToolWithExecContext(ctx context.Context, execCtx ExecContext, serverName, toolName string, args map[string]any, destructiveHint bool) ToolResult {
	serversCfg := m.reloadConfig()
	if serverName == MemoryServerName {
		if _, hasExternal := serversCfg[MemoryServerName]; !hasExternal {
			if memStore := m.getMemoryStore(); memStore != nil && !m.isBuiltinMemoryDisabled() {
				m.log.Printf("[McpTools] Calling built-in memory tool '%s' (chat '%s')", toolName, normalizeChatKey(execCtx.ChatID))
				return memStore.ExecuteTool(ctx, execCtx, toolName, args)
			}
		}
	}
	srv, ok := serversCfg[serverName]
	if !ok || srv.Disabled {
		return SoftError("Unknown MCP server: '%s'. Use list_mcp to see available servers.", serverName)
	}
	chatID := execCtx.ChatID

	upstreamToolName := resolveUpstreamMcpToolName(toolName, srv.ToolPrefix)
	if isMcpToolExcluded(upstreamToolName, srv.ExcludeTools) {
		return SoftError("MCP tool '%s' on server '%s' is excluded by configuration.", toolName, serverName)
	}

	m.log.Printf("[McpTools] Calling '%s' (upstream '%s') on server '%s' (destructiveHint: %v)", toolName, upstreamToolName, serverName, destructiveHint)

	callCtx, cancel := context.WithTimeout(ctx, m.effectiveCallTimeout(srv))
	defer cancel()

	client, err := m.getOrStartClient(callCtx, chatID, serverName, srv)
	if err != nil {
		return SoftError("Failed to start MCP server '%s': %v", serverName, err)
	}

	output, atts, isErr, err := client.callTool(callCtx, m.getAttachments(), m.imageStore, chatID, serverName, upstreamToolName, args)
	if err != nil {
		m.evictClient(chatID, serverName, client)
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(callCtx.Err(), context.DeadlineExceeded) {
			m.log.Printf("[McpTools] Timed out calling '%s' on server '%s'", toolName, serverName)
			return SoftError("Tool execution timed out on client: '%s' on server '%s'", toolName, serverName)
		}
		return SoftError("MCP tool '%s' on server '%s' failed: %v", toolName, serverName, err)
	}
	if isErr {
		return SoftError("MCP tool '%s' on server '%s' returned error: %s", toolName, serverName, output)
	}

	return ToolResult{
		Data: map[string]any{
			"server": serverName,
			"tool":   toolName,
			"output": truncateMcpOutput(output, maxMcpOutputBytes),
		},
		Attachments: atts,
	}
}

func (m *McpManager) needsInteractiveOAuthTimeout(srv McpServerConfig) bool {
	if srv.OAuth == nil {
		return false
	}
	if expandMcpPath(srv.Command) != "" {
		return false
	}
	for k := range srv.Headers {
		if strings.EqualFold(strings.TrimSpace(k), "authorization") {
			return false
		}
	}
	m.mu.Lock()
	envPath := m.envFilePath
	cfgDir := filepath.Dir(m.configPath)
	store := m.oauthStore
	m.mu.Unlock()
	lookup, _ := resolveMcpEnvLayers(envPath, cfgDir, srv)
	endpoint := srv.remoteURLWith(lookup)
	if endpoint == "" || store == nil {
		return false
	}
	return !store.HasUsableToken(endpoint)
}

func (m *McpManager) effectiveListTimeout(srv McpServerConfig) time.Duration {
	base := mcpListTimeout(srv)
	if m != nil && m.needsInteractiveOAuthTimeout(srv) {
		want := defaultMcpOAuthFlowTimeout + 15*time.Second
		if want > base {
			return want
		}
	}
	return base
}

func (m *McpManager) effectiveCallTimeout(srv McpServerConfig) time.Duration {
	base := mcpCallTimeout(srv)
	if m != nil && m.needsInteractiveOAuthTimeout(srv) {
		want := defaultMcpOAuthFlowTimeout + 15*time.Second
		if want > base {
			return want
		}
	}
	return base
}

func mcpListTimeout(srv McpServerConfig) time.Duration {
	if srv.TimeoutSeconds > 0 {
		d := time.Duration(srv.TimeoutSeconds) * time.Second
		if d < defaultMcpListTimeout {
			return d
		}
	}
	return defaultMcpListTimeout
}

func mcpCallTimeout(srv McpServerConfig) time.Duration {
	if srv.TimeoutSeconds > 0 {
		return time.Duration(srv.TimeoutSeconds) * time.Second
	}
	return defaultMcpCallTimeout
}

func truncateMcpOutput(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + fmt.Sprintf("\n[...output truncated at %d bytes]", maxBytes)
}

type mcpToolDef struct {
	Name            string
	Description     string
	InputSchema     map[string]any
	DestructiveHint bool
}

type ringStderr struct {
	mu  sync.Mutex
	buf []byte
	max int
}

func (r *ringStderr) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.max <= 0 {
		return len(p), nil
	}
	if len(p) >= r.max {
		r.buf = append(r.buf[:0], p[len(p)-r.max:]...)
		return len(p), nil
	}
	if len(r.buf)+len(p) > r.max {
		drop := len(r.buf) + len(p) - r.max
		r.buf = append([]byte(nil), r.buf[drop:]...)
	}
	r.buf = append(r.buf, p...)
	return len(p), nil
}

func (r *ringStderr) Tail() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return strings.TrimSpace(string(r.buf))
}

type mcpClient struct {
	name       string
	client     *mcp.Client
	session    *mcp.ClientSession
	pgid       int
	stderr     *ringStderr
	idleCloser idleConnCloser
	waitDone   chan struct{}

	mu     sync.Mutex
	closed bool
}

func newSDKClient() *mcp.Client {
	return mcp.NewClient(&mcp.Implementation{
		Name:    "gemini-desktop-linux",
		Version: "1.24.6",
	}, nil)
}

func newMCPClientWrapper(name string, client *mcp.Client, session *mcp.ClientSession, pgid int, stderr *ringStderr) *mcpClient {
	c := &mcpClient{
		name:     name,
		client:   client,
		session:  session,
		pgid:     pgid,
		stderr:   stderr,
		waitDone: make(chan struct{}),
	}
	go func() {
		if session != nil {
			_ = session.Wait()
		}
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		close(c.waitDone)
	}()
	return c
}

func (c *mcpClient) isClosed() bool {
	if c == nil || c.session == nil {
		return true
	}
	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if closed {
		return true
	}
	select {
	case <-c.waitDone:
		return true
	default:
		return false
	}
}

func (c *mcpClient) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	if c.closed && c.session == nil && c.idleCloser == nil {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	sess := c.session
	pgid := c.pgid
	closer := c.idleCloser
	c.idleCloser = nil
	c.mu.Unlock()

	var err error
	if sess != nil {
		err = sess.Close()
	}
	if pgid > 0 {
		// Reap any child processes remaining in the server process group.
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}
	if c.waitDone != nil {
		<-c.waitDone
	}
	if closer != nil {
		closer.CloseIdleConnections()
	}
	return err
}

func (c *mcpClient) listTools(ctx context.Context) ([]mcpToolDef, error) {
	if c.isClosed() {
		return nil, errors.New("MCP client closed")
	}
	var all []mcpToolDef
	cursor := ""
	for page := 0; page < maxMcpListPages; page++ {
		params := &mcp.ListToolsParams{}
		if cursor != "" {
			params.Cursor = cursor
		}
		res, err := c.session.ListTools(ctx, params)
		if err != nil {
			return nil, err
		}
		for _, item := range res.Tools {
			if item == nil {
				continue
			}
			td := mcpToolDef{
				Name:        item.Name,
				Description: item.Description,
				InputSchema: normalizeInputSchema(item.InputSchema),
			}
			if item.Annotations != nil && item.Annotations.DestructiveHint != nil {
				td.DestructiveHint = *item.Annotations.DestructiveHint
			}
			all = append(all, td)
		}
		if res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}
	return all, nil
}

func normalizeInputSchema(raw any) map[string]any {
	if raw == nil {
		return nil
	}
	if m, ok := raw.(map[string]any); ok {
		return m
	}
	b, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return nil
	}
	return out
}

func (c *mcpClient) callTool(ctx context.Context, attachments *AttachmentManager, imageStore *mcpImageStore, chatID, serverName, toolName string, args map[string]any) (string, []ToolAttachment, bool, error) {
	if c.isClosed() {
		return "", nil, false, errors.New("MCP client closed")
	}
	if args == nil {
		args = map[string]any{}
	}
	res, err := c.session.CallTool(ctx, &mcp.CallToolParams{
		Name:      toolName,
		Arguments: args,
	})
	if err != nil {
		return "", nil, false, err
	}

	var parts []string
	var atts []ToolAttachment
	attIdx := 0

	for _, content := range res.Content {
		switch blk := content.(type) {
		case *mcp.TextContent:
			parts = append(parts, blk.Text)
		case *mcp.ImageContent:
			attIdx++
			mt := normalizeMimeType(blk.MIMEType)
			if mt == "" {
				mt = "image/png"
			}
			if res.IsError || len(blk.Data) == 0 {
				parts = append(parts, fmt.Sprintf("[image: %s, %d bytes]", mt, len(blk.Data)))
				continue
			}
			name := fmt.Sprintf("%s_%s_%d%s", sanitizeFileToken(serverName), sanitizeFileToken(toolName), attIdx, ExtensionForMIME(mt))
			att, meta, aerr := buildMcpAttachment(ctx, attachments, blk.Data, mt, name)
			if aerr != nil {
				parts = append(parts, fmt.Sprintf("[image %s (%d bytes) attachment failed: %v]", mt, len(blk.Data), aerr))
				continue
			}
			atts = append(atts, att)
			previewTag := ""
			if imageStore != nil && isPreviewableImageMIME(mt) {
				if rec, serr := imageStore.Save(chatID, serverName, toolName, mt, blk.Data); serr == nil && rec.FileName != "" {
					previewTag = fmt.Sprintf(" | local_preview=%s", rec.FileName)
				}
			}
			if meta.Resized {
				parts = append(parts, fmt.Sprintf("[attached image %s: %s (%dx%d -> %dx%d, %d bytes)%s]", att.Name, att.MimeType, meta.OriginalWidth, meta.OriginalHeight, meta.Width, meta.Height, meta.FinalBytes, previewTag))
			} else {
				parts = append(parts, fmt.Sprintf("[attached image %s: %s (%d bytes)%s]", att.Name, att.MimeType, len(blk.Data), previewTag))
			}
		case *mcp.AudioContent:
			attIdx++
			mt := normalizeMimeType(blk.MIMEType)
			if mt == "" {
				mt = "audio/wav"
			}
			if res.IsError || len(blk.Data) == 0 {
				parts = append(parts, fmt.Sprintf("[audio: %s, %d bytes]", mt, len(blk.Data)))
				continue
			}
			name := fmt.Sprintf("%s_%s_%d%s", sanitizeFileToken(serverName), sanitizeFileToken(toolName), attIdx, ExtensionForMIME(mt))
			att, _, aerr := buildMcpAttachment(ctx, attachments, blk.Data, mt, name)
			if aerr != nil {
				parts = append(parts, fmt.Sprintf("[audio %s (%d bytes) attachment failed: %v]", mt, len(blk.Data), aerr))
				continue
			}
			atts = append(atts, att)
			parts = append(parts, fmt.Sprintf("[attached audio %s: %s (%d bytes)]", att.Name, att.MimeType, len(blk.Data)))
		case *mcp.EmbeddedResource:
			if blk.Resource == nil {
				continue
			}
			if blk.Resource.Text != "" {
				parts = append(parts, blk.Resource.Text)
				continue
			}
			if len(blk.Resource.Blob) > 0 {
				mt := normalizeMimeType(blk.Resource.MIMEType)
				if mt == "" {
					if sniffed, ok := DetectMultimodalMime(blk.Resource.URI, blk.Resource.Blob); ok {
						mt = sniffed
					}
				}
				if !res.IsError && isMultimodalMIME(mt) {
					attIdx++
					name := mcpResourceFilename(blk.Resource.URI, serverName, toolName, attIdx, mt)
					att, _, aerr := buildMcpAttachment(ctx, attachments, blk.Resource.Blob, mt, name)
					if aerr != nil {
						parts = append(parts, fmt.Sprintf("[resource %s (%s, %d bytes) attachment failed: %v]", blk.Resource.URI, mt, len(blk.Resource.Blob), aerr))
						continue
					}
					atts = append(atts, att)
					previewTag := ""
					if imageStore != nil && isPreviewableImageMIME(mt) {
						if rec, serr := imageStore.Save(chatID, serverName, toolName, mt, blk.Resource.Blob); serr == nil && rec.FileName != "" {
							previewTag = fmt.Sprintf(" | local_preview=%s", rec.FileName)
						}
					}
					parts = append(parts, fmt.Sprintf("[attached resource %s: %s (%d bytes)%s]", att.Name, att.MimeType, len(blk.Resource.Blob), previewTag))
					continue
				}
				parts = append(parts, fmt.Sprintf("[resource: %s (%s, %d bytes)]", blk.Resource.URI, mt, len(blk.Resource.Blob)))
				continue
			}
			if blk.Resource.URI != "" {
				parts = append(parts, fmt.Sprintf("[resource: %s (%s)]", blk.Resource.URI, blk.Resource.MIMEType))
			}
		case *mcp.ResourceLink:
			if blk.URI != "" {
				parts = append(parts, fmt.Sprintf("[resource_link: %s (%s)]", blk.URI, blk.Name))
			}
		default:
			if b, merr := json.Marshal(content); merr == nil {
				parts = append(parts, string(b))
			}
		}
	}
	if len(parts) == 0 && res.StructuredContent != nil {
		if b, merr := json.MarshalIndent(res.StructuredContent, "", "  "); merr == nil {
			parts = append(parts, string(b))
		}
	}
	if res.IsError {
		return strings.Join(parts, "\n"), nil, true, nil
	}
	return strings.Join(parts, "\n"), atts, false, nil
}

func buildMcpAttachment(ctx context.Context, attachments *AttachmentManager, data []byte, mimeType, fileName string) (ToolAttachment, ImageReduceMeta, error) {
	mgr := attachments
	if mgr == nil {
		mgr = &AttachmentManager{}
	}
	return mgr.BuildAttachment(ctx, data, mimeType, fileName, proto.FileSourceToolGenerated)
}

func mcpResourceFilename(rawURI, serverName, toolName string, idx int, mimeType string) string {
	if u, err := url.Parse(rawURI); err == nil {
		base := strings.TrimSpace(path.Base(u.Path))
		if base != "" && base != "." && base != "/" {
			return base
		}
	}
	return fmt.Sprintf("%s_%s_%d%s", sanitizeFileToken(serverName), sanitizeFileToken(toolName), idx, ExtensionForMIME(mimeType))
}

func sanitizeFileToken(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "mcp"
	}
	return b.String()
}

func expandMcpPath(raw string) string {
	s := os.ExpandEnv(strings.TrimSpace(raw))
	if s == "~" || strings.HasPrefix(s, "~/") {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if s == "~" {
				return home
			}
			return filepath.Join(home, s[2:])
		}
	}
	return s
}

func startMcpClient(ctx context.Context, name string, cfg McpServerConfig) (*mcpClient, error) {
	envPath, _ := DefaultMcpEnvFilePath()
	return startMcpClientWithDeps(ctx, name, cfg, envPath, "", nil, nil)
}

func startMcpClientWithDeps(ctx context.Context, name string, cfg McpServerConfig, envFilePath, configDir string, oauthStore *mcpOAuthStore, logger *log.Logger) (*mcpClient, error) {
	lookup, mergedEnv := resolveMcpEnvLayers(envFilePath, configDir, cfg)
	if expandMcpPathWith(cfg.Command, lookup) != "" {
		return startStdioMcpClient(ctx, name, cfg, lookup, mergedEnv)
	}
	if cfg.remoteURLWith(lookup) != "" {
		return startHTTPMcpClient(ctx, name, cfg, lookup, oauthStore, logger)
	}
	return nil, errors.New("MCP server config must specify command or serverUrl/url")
}

func startStdioMcpClient(ctx context.Context, name string, cfg McpServerConfig, lookup func(string) (string, bool), mergedEnv []string) (*mcpClient, error) {
	cmdPath := expandMcpPathWith(cfg.Command, lookup)
	if cmdPath == "" {
		return nil, errors.New("empty command in MCP server config")
	}
	args := make([]string, len(cfg.Args))
	for i, a := range cfg.Args {
		args[i] = expandMcpValue(a, lookup)
	}

	cmd := exec.Command(cmdPath, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if cwd := expandMcpPathWith(cfg.Cwd, lookup); cwd != "" {
		cmd.Dir = cwd
	}
	if len(mergedEnv) > 0 {
		cmd.Env = mergedEnv
	}

	stderrBuf := &ringStderr{max: maxMcpStderrBytes}
	cmd.Stderr = stderrBuf

	sdkClient := newSDKClient()
	tr := &mcp.CommandTransport{
		Command:           cmd,
		TerminateDuration: mcpStopGrace,
		MaxLineLength:     maxMcpMessageBytes,
	}
	session, err := sdkClient.Connect(ctx, tr, nil)
	if err != nil {
		if cmd.Process != nil && cmd.Process.Pid > 0 {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		tail := stderrBuf.Tail()
		if tail != "" {
			return nil, fmt.Errorf("%w (stderr: %s)", err, tail)
		}
		return nil, err
	}
	pgid := 0
	if cmd.Process != nil {
		pgid = cmd.Process.Pid
	}
	return newMCPClientWrapper(name, sdkClient, session, pgid, stderrBuf), nil
}

type headerRoundTripper struct {
	base    http.RoundTripper
	headers map[string]string
}

func (rt *headerRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if len(rt.headers) == 0 {
		return rt.base.RoundTrip(req)
	}
	cloned := req.Clone(req.Context())
	for k, v := range rt.headers {
		if cloned.Header.Get(k) == "" {
			cloned.Header.Set(k, v)
		}
	}
	return rt.base.RoundTrip(cloned)
}

func expandMcpOAuthConfig(cfg *McpOAuthConfig, lookup func(string) (string, bool)) *McpOAuthConfig {
	if cfg == nil {
		return nil
	}
	out := &McpOAuthConfig{
		ClientID:     expandMcpValue(strings.TrimSpace(cfg.ClientID), lookup),
		ClientSecret: expandMcpValue(strings.TrimSpace(cfg.ClientSecret), lookup),
		CallbackPort: cfg.CallbackPort,
		RedirectURI:  expandMcpValue(strings.TrimSpace(cfg.RedirectURI), lookup),
	}
	if len(cfg.Scopes) > 0 {
		out.Scopes = make([]string, 0, len(cfg.Scopes))
		for _, sc := range cfg.Scopes {
			sc = strings.TrimSpace(expandMcpValue(sc, lookup))
			if sc != "" {
				out.Scopes = append(out.Scopes, sc)
			}
		}
	}
	return out
}

func hasAuthorizationHeader(headers map[string]string) bool {
	for k, v := range headers {
		if strings.EqualFold(strings.TrimSpace(k), "authorization") && strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

func startHTTPMcpClient(ctx context.Context, name string, cfg McpServerConfig, lookup func(string) (string, bool), oauthStore *mcpOAuthStore, logger *log.Logger) (*mcpClient, error) {
	endpoint := cfg.remoteURLWith(lookup)
	if endpoint == "" {
		return nil, errors.New("empty serverUrl in MCP server config")
	}
	headers := make(map[string]string, len(cfg.Headers))
	for k, v := range cfg.Headers {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		headers[k] = expandMcpValue(v, lookup)
	}

	var baseTransport *http.Transport
	if dt, ok := http.DefaultTransport.(*http.Transport); ok {
		baseTransport = dt.Clone()
	} else {
		baseTransport = &http.Transport{}
	}
	baseTransport.Proxy = http.ProxyFromEnvironment

	headerRT := &headerRoundTripper{
		base:    baseTransport,
		headers: headers,
	}
	httpClient := &http.Client{
		Transport: headerRT,
	}

	var oauthHandler auth.OAuthHandler
	if !hasAuthorizationHeader(headers) {
		oauthHTTPClient := &http.Client{Transport: baseTransport}
		oauthHandler = newMcpOAuthHandler(name, endpoint, expandMcpOAuthConfig(cfg.OAuth, lookup), oauthHTTPClient, oauthStore, logger)
	}
	sseHTTPClient := httpClient
	if oauthHandler != nil {
		sseHTTPClient = &http.Client{
			Transport: &oauthHTTPRoundTripper{
				base:    headerRT,
				handler: oauthHandler,
			},
		}
	}

	sdkClient := newSDKClient()
	if strings.EqualFold(strings.TrimSpace(cfg.Type), "sse") {
		tr := &mcp.SSEClientTransport{
			Endpoint:     endpoint,
			HTTPClient:   sseHTTPClient,
			MaxEventSize: maxMcpMessageBytes,
		}
		session, err := sdkClient.Connect(ctx, tr, nil)
		if err != nil {
			baseTransport.CloseIdleConnections()
			return nil, err
		}
		c := newMCPClientWrapper(name, sdkClient, session, 0, nil)
		c.idleCloser = baseTransport
		return c, nil
	}

	streamTr := &mcp.StreamableClientTransport{
		Endpoint:     endpoint,
		HTTPClient:   httpClient,
		OAuthHandler: oauthHandler,
		MaxEventSize: maxMcpMessageBytes,
	}
	session, err := sdkClient.Connect(ctx, streamTr, nil)
	if err == nil {
		c := newMCPClientWrapper(name, sdkClient, session, 0, nil)
		c.idleCloser = baseTransport
		return c, nil
	}

	// Fallback to legacy HTTP+SSE transport when explicitly pointed at an SSE endpoint
	// or when Streamable HTTP is rejected (never retry on OAuth/401 failures).
	if ctx.Err() == nil && shouldFallbackToSSE(endpoint, err) {
		sseTr := &mcp.SSEClientTransport{
			Endpoint:     endpoint,
			HTTPClient:   sseHTTPClient,
			MaxEventSize: maxMcpMessageBytes,
		}
		if sseSess, sseErr := sdkClient.Connect(ctx, sseTr, nil); sseErr == nil {
			c := newMCPClientWrapper(name, sdkClient, sseSess, 0, nil)
			c.idleCloser = baseTransport
			return c, nil
		}
	}
	baseTransport.CloseIdleConnections()
	return nil, err
}

func shouldFallbackToSSE(endpoint string, err error) bool {
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "oauth") || strings.Contains(msg, "401") || strings.Contains(msg, "unauthorized") {
		return false
	}
	if u, perr := url.Parse(endpoint); perr == nil {
		if strings.HasSuffix(strings.ToLower(strings.TrimRight(u.Path, "/")), "/sse") {
			return true
		}
	}
	return strings.Contains(msg, "404") ||
		strings.Contains(msg, "405") ||
		strings.Contains(msg, "method not allowed") ||
		strings.Contains(msg, "not found")
}
