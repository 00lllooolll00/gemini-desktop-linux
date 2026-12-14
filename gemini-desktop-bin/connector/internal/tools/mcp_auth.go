package tools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/auth"
	"github.com/modelcontextprotocol/go-sdk/oauthex"
	"golang.org/x/oauth2"
)

const (
	defaultMcpOAuthFlowTimeout = 2 * time.Minute
	defaultMcpOAuthFailBackoff = 15 * time.Second
	mcpOAuthRefreshSkew        = 30 * time.Second
)

// McpOAuthConfig mirrors optional OAuth settings in Antigravity / desktop MCP configs.
type McpOAuthConfig struct {
	ClientID     string   `json:"clientId,omitempty"`
	ClientSecret string   `json:"clientSecret,omitempty"`
	Scopes       []string `json:"scopes,omitempty"`
	CallbackPort int      `json:"callbackPort,omitempty"`
	RedirectURI  string   `json:"redirectUri,omitempty"`
}

// DefaultMcpEnvFilePath returns $XDG_CONFIG_HOME/gemini-desktop/mcp.env or ~/.config/gemini-desktop/mcp.env.
func DefaultMcpEnvFilePath() (string, error) {
	if cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); cfgHome != "" {
		return filepath.Join(cfgHome, "gemini-desktop", "mcp.env"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user config directory")
	}
	return filepath.Join(home, ".config", "gemini-desktop", "mcp.env"), nil
}

// DefaultMcpOAuthStorePath returns $XDG_STATE_HOME/gemini-desktop/mcp-oauth.json
// or ~/.local/state/gemini-desktop/mcp-oauth.json.
func DefaultMcpOAuthStorePath() (string, error) {
	if stateHome := strings.TrimSpace(os.Getenv("XDG_STATE_HOME")); stateHome != "" {
		return filepath.Join(stateHome, "gemini-desktop", "mcp-oauth.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return "", errors.New("cannot determine user state directory")
	}
	return filepath.Join(home, ".local", "state", "gemini-desktop", "mcp-oauth.json"), nil
}

// loadDotEnvFile parses a KEY=VALUE dotenv file (supporting comments, optional `export `, and quotes).
// Missing or unreadable files return an empty map without failing MCP startup.
func loadDotEnvFile(filePath string) map[string]string {
	out := map[string]string{}
	filePath = strings.TrimSpace(filePath)
	if filePath == "" {
		return out
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return out
	}
	for _, rawLine := range strings.Split(string(raw), "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "export ") {
			line = strings.TrimSpace(strings.TrimPrefix(line, "export "))
		}
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:eq])
		if key == "" || strings.ContainsAny(key, " \t") {
			continue
		}
		val := strings.TrimSpace(line[eq+1:])
		val = parseDotEnvValue(val)
		out[key] = val
	}
	return out
}

func parseDotEnvValue(raw string) string {
	if len(raw) >= 2 && raw[0] == '\'' && raw[len(raw)-1] == '\'' {
		return raw[1 : len(raw)-1]
	}
	if len(raw) >= 2 && raw[0] == '"' && raw[len(raw)-1] == '"' {
		inner := raw[1 : len(raw)-1]
		var b strings.Builder
		b.Grow(len(inner))
		for i := 0; i < len(inner); i++ {
			if inner[i] == '\\' && i+1 < len(inner) {
				i++
				switch inner[i] {
				case 'n':
					b.WriteByte('\n')
				case 'r':
					b.WriteByte('\r')
				case 't':
					b.WriteByte('\t')
				case '"', '\\', '$':
					b.WriteByte(inner[i])
				default:
					b.WriteByte('\\')
					b.WriteByte(inner[i])
				}
				continue
			}
			b.WriteByte(inner[i])
		}
		return b.String()
	}
	// Strip inline comments preceded by whitespace for unquoted values.
	for i := 0; i < len(raw); i++ {
		if raw[i] == '#' && i > 0 && (raw[i-1] == ' ' || raw[i-1] == '\t') {
			return strings.TrimSpace(raw[:i])
		}
	}
	return raw
}

var vscodeEnvPattern = regexp.MustCompile(`\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}`)

// expandMcpValue expands both ${env:VAR} and standard ${VAR}/$VAR placeholders using lookup.
func expandMcpValue(raw string, lookup func(string) (string, bool)) string {
	if raw == "" {
		return ""
	}
	resolved := vscodeEnvPattern.ReplaceAllStringFunc(raw, func(match string) string {
		sub := vscodeEnvPattern.FindStringSubmatch(match)
		if len(sub) != 2 {
			return match
		}
		if v, ok := lookup(sub[1]); ok {
			return v
		}
		return ""
	})
	return os.Expand(resolved, func(name string) string {
		if v, ok := lookup(name); ok {
			return v
		}
		return ""
	})
}

func resolveMcpEnvLayers(defaultEnvPath, configDir string, cfg McpServerConfig) (lookup func(string) (string, bool), mergedEnv []string) {
	defaultVars := loadDotEnvFile(defaultEnvPath)

	// Base lookup for resolving envFile path and server env values:
	// process env overrides default mcp.env.
	baseLookup := func(key string) (string, bool) {
		if v, ok := os.LookupEnv(key); ok {
			return v, true
		}
		if v, ok := defaultVars[key]; ok {
			return v, true
		}
		return "", false
	}

	var serverFileVars map[string]string
	if rawEnvFile := strings.TrimSpace(cfg.EnvFile); rawEnvFile != "" {
		ef := expandMcpPathWith(rawEnvFile, baseLookup)
		if ef != "" && !filepath.IsAbs(ef) && configDir != "" {
			ef = filepath.Join(configDir, ef)
		}
		serverFileVars = loadDotEnvFile(ef)
	}

	preCfgLookup := func(key string) (string, bool) {
		if v, ok := serverFileVars[key]; ok {
			return v, true
		}
		return baseLookup(key)
	}

	expandedCfgEnv := make(map[string]string, len(cfg.Env))
	for k, v := range cfg.Env {
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		expandedCfgEnv[k] = expandMcpValue(v, preCfgLookup)
	}

	lookup = func(key string) (string, bool) {
		if v, ok := expandedCfgEnv[key]; ok {
			return v, true
		}
		return preCfgLookup(key)
	}

	// Build deduplicated subprocess environment:
	// default mcp.env < os.Environ() < server envFile < server cfg.Env.
	envMap := make(map[string]string, len(defaultVars)+len(serverFileVars)+len(expandedCfgEnv)+32)
	order := make([]string, 0, len(defaultVars)+len(serverFileVars)+len(expandedCfgEnv)+32)
	setKV := func(k, v string) {
		if _, exists := envMap[k]; !exists {
			order = append(order, k)
		}
		envMap[k] = v
	}

	for k, v := range defaultVars {
		setKV(k, v)
	}
	for _, entry := range os.Environ() {
		if eq := strings.IndexByte(entry, '='); eq > 0 {
			setKV(entry[:eq], entry[eq+1:])
		}
	}
	for k, v := range serverFileVars {
		setKV(k, v)
	}
	for k, v := range expandedCfgEnv {
		setKV(k, v)
	}

	mergedEnv = make([]string, 0, len(order))
	for _, k := range order {
		mergedEnv = append(mergedEnv, k+"="+envMap[k])
	}
	return lookup, mergedEnv
}

func expandMcpPathWith(raw string, lookup func(string) (string, bool)) string {
	s := expandMcpValue(strings.TrimSpace(raw), lookup)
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

func canonicalMcpEndpoint(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return strings.TrimRight(strings.TrimSpace(raw), "/")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.Fragment = ""
	if u.Path != "/" {
		u.Path = strings.TrimRight(u.Path, "/")
	}
	return u.String()
}

type mcpOAuthRecord struct {
	Endpoint     string        `json:"endpoint"`
	ServerName   string        `json:"server_name,omitempty"`
	ClientID     string        `json:"client_id,omitempty"`
	ClientSecret string        `json:"client_secret,omitempty"`
	TokenURL     string        `json:"token_url,omitempty"`
	AuthURL      string        `json:"auth_url,omitempty"`
	AuthStyle    int           `json:"auth_style,omitempty"`
	Scopes       []string      `json:"scopes,omitempty"`
	Token        *oauth2.Token `json:"token,omitempty"`
	UpdatedAt    time.Time     `json:"updated_at"`
}

type mcpOAuthStoreFile struct {
	Version int                       `json:"version"`
	Records map[string]mcpOAuthRecord `json:"records"`
}

type mcpOAuthEndpointLock struct {
	mu          sync.Mutex
	lastAttempt time.Time
	lastErr     error
}

type mcpOAuthStore struct {
	mu            sync.Mutex
	path          string
	loaded        bool
	records       map[string]mcpOAuthRecord
	locks         map[string]*mcpOAuthEndpointLock
	openBrowser   func(rawURL string) error
	flowTimeout   time.Duration
	failBackoff   time.Duration
	log           *log.Logger
}

func newMcpOAuthStore(storePath string, logger *log.Logger) *mcpOAuthStore {
	if logger == nil {
		logger = log.Default()
	}
	if strings.TrimSpace(storePath) == "" {
		if p, err := DefaultMcpOAuthStorePath(); err == nil {
			storePath = p
		}
	}
	return &mcpOAuthStore{
		path:        strings.TrimSpace(storePath),
		records:     make(map[string]mcpOAuthRecord),
		locks:       make(map[string]*mcpOAuthEndpointLock),
		openBrowser: openURLInSystemBrowser,
		flowTimeout: defaultMcpOAuthFlowTimeout,
		failBackoff: defaultMcpOAuthFailBackoff,
		log:         logger,
	}
}

func (s *mcpOAuthStore) SetPath(storePath string) {
	s.mu.Lock()
	s.path = strings.TrimSpace(storePath)
	s.loaded = false
	s.records = make(map[string]mcpOAuthRecord)
	s.mu.Unlock()
}

func (s *mcpOAuthStore) SetBrowserOpener(fn func(string) error) {
	s.mu.Lock()
	if fn != nil {
		s.openBrowser = fn
	} else {
		s.openBrowser = openURLInSystemBrowser
	}
	s.mu.Unlock()
}

func (s *mcpOAuthStore) endpointLock(key string) *mcpOAuthEndpointLock {
	s.mu.Lock()
	defer s.mu.Unlock()
	l, ok := s.locks[key]
	if !ok {
		l = &mcpOAuthEndpointLock{}
		s.locks[key] = l
	}
	return l
}

func (s *mcpOAuthStore) ensureLoadedLocked() {
	if s.loaded {
		return
	}
	s.loaded = true
	if s.path == "" {
		return
	}
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return
	}
	var file mcpOAuthStoreFile
	if err := json.Unmarshal(raw, &file); err != nil {
		s.log.Printf("[McpOAuth] Ignoring corrupt token store %s: %v", s.path, err)
		return
	}
	if file.Records != nil {
		s.records = file.Records
	}
}

func (s *mcpOAuthStore) Get(endpoint string) (mcpOAuthRecord, bool) {
	key := canonicalMcpEndpoint(endpoint)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	rec, ok := s.records[key]
	if !ok {
		return mcpOAuthRecord{}, false
	}
	if rec.Token != nil {
		tokCopy := *rec.Token
		rec.Token = &tokCopy
	}
	return rec, true
}

func (s *mcpOAuthStore) HasUsableToken(endpoint string) bool {
	rec, ok := s.Get(endpoint)
	if !ok || rec.Token == nil || rec.Token.AccessToken == "" {
		return false
	}
	if rec.Token.Valid() {
		return true
	}
	return rec.Token.RefreshToken != "" && rec.TokenURL != "" && rec.ClientID != ""
}

func (s *mcpOAuthStore) Put(rec mcpOAuthRecord) error {
	key := canonicalMcpEndpoint(rec.Endpoint)
	rec.Endpoint = key
	rec.UpdatedAt = time.Now().UTC()
	if rec.Token != nil {
		tokCopy := *rec.Token
		rec.Token = &tokCopy
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	s.records[key] = rec
	return s.saveLocked()
}

func (s *mcpOAuthStore) Delete(endpoint string) error {
	key := canonicalMcpEndpoint(endpoint)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	delete(s.records, key)
	return s.saveLocked()
}

func (s *mcpOAuthStore) ClearAll() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loaded = true
	s.records = make(map[string]mcpOAuthRecord)
	return s.saveLocked()
}

func (s *mcpOAuthStore) saveLocked() error {
	if s.path == "" {
		return nil
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(mcpOAuthStoreFile{
		Version: 1,
		Records: s.records,
	}, "", "  ")
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", s.path, time.Now().UnixNano())
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func openURLInSystemBrowser(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
		return fmt.Errorf("refusing to open non-http(s) authorization URL")
	}
	cmd := exec.Command("xdg-open", rawURL)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("launch browser via xdg-open: %w", err)
	}
	go func() {
		_ = cmd.Wait()
	}()
	return nil
}

type persistingTokenSource struct {
	base   oauth2.TokenSource
	store  *mcpOAuthStore
	meta   mcpOAuthRecord
	mu     sync.Mutex
	lastAT string
	lastRT string
	lastEx time.Time
}

func newPersistingTokenSource(store *mcpOAuthStore, meta mcpOAuthRecord, base oauth2.TokenSource, initial *oauth2.Token) oauth2.TokenSource {
	p := &persistingTokenSource{
		base:  oauth2.ReuseTokenSourceWithExpiry(initial, base, mcpOAuthRefreshSkew),
		store: store,
		meta:  meta,
	}
	if initial != nil {
		p.lastAT = initial.AccessToken
		p.lastRT = initial.RefreshToken
		p.lastEx = initial.Expiry
	}
	return p
}

func (p *persistingTokenSource) Token() (*oauth2.Token, error) {
	tok, err := p.base.Token()
	if err != nil {
		return nil, err
	}
	if tok == nil {
		return nil, errors.New("empty OAuth token")
	}
	p.mu.Lock()
	changed := tok.AccessToken != p.lastAT || tok.RefreshToken != p.lastRT || !tok.Expiry.Equal(p.lastEx)
	if changed {
		p.lastAT = tok.AccessToken
		p.lastRT = tok.RefreshToken
		p.lastEx = tok.Expiry
	}
	p.mu.Unlock()
	if changed && p.store != nil {
		rec := p.meta
		tokCopy := *tok
		rec.Token = &tokCopy
		if serr := p.store.Put(rec); serr != nil {
			p.store.log.Printf("[McpOAuth] Failed to persist refreshed token for %s: %v", rec.Endpoint, serr)
		}
	}
	return tok, nil
}

// mcpOAuthHandler implements github.com/modelcontextprotocol/go-sdk/auth.OAuthHandler
// with persistent token caching, automatic refresh, single-flight interactive login,
// and seamless DCR / pre-registered client support for shared Antigravity configs.
type mcpOAuthHandler struct {
	serverName string
	endpoint   string
	oauthCfg   *McpOAuthConfig
	httpClient *http.Client
	store      *mcpOAuthStore
	log        *log.Logger

	mu sync.Mutex
	ts oauth2.TokenSource
}

func newMcpOAuthHandler(serverName, endpoint string, oauthCfg *McpOAuthConfig, httpClient *http.Client, store *mcpOAuthStore, logger *log.Logger) *mcpOAuthHandler {
	if logger == nil {
		logger = log.Default()
	}
	if store == nil {
		store = newMcpOAuthStore("", logger)
	}
	h := &mcpOAuthHandler{
		serverName: serverName,
		endpoint:   canonicalMcpEndpoint(endpoint),
		oauthCfg:   oauthCfg,
		httpClient: httpClient,
		store:      store,
		log:        logger,
	}
	h.hydrateFromStore()
	return h
}

func (h *mcpOAuthHandler) hydrateFromStore() {
	rec, ok := h.store.Get(h.endpoint)
	if !ok || rec.Token == nil || rec.Token.AccessToken == "" {
		return
	}
	if !rec.Token.Valid() && (rec.Token.RefreshToken == "" || rec.TokenURL == "" || rec.ClientID == "") {
		return
	}
	cfg := &oauth2.Config{
		ClientID:     rec.ClientID,
		ClientSecret: rec.ClientSecret,
		Endpoint: oauth2.Endpoint{
			AuthURL:   rec.AuthURL,
			TokenURL:  rec.TokenURL,
			AuthStyle: oauth2.AuthStyle(rec.AuthStyle),
		},
		Scopes: rec.Scopes,
	}
	baseCtx := context.WithValue(context.Background(), oauth2.HTTPClient, h.httpClient)
	baseTS := cfg.TokenSource(baseCtx, rec.Token)
	h.mu.Lock()
	h.ts = newPersistingTokenSource(h.store, rec, baseTS, rec.Token)
	h.mu.Unlock()
}

func (h *mcpOAuthHandler) TokenSource(_ context.Context) (oauth2.TokenSource, error) {
	h.mu.Lock()
	ts := h.ts
	h.mu.Unlock()
	if ts != nil {
		return ts, nil
	}
	h.hydrateFromStore()
	h.mu.Lock()
	ts = h.ts
	h.mu.Unlock()
	return ts, nil
}

func (h *mcpOAuthHandler) Authorize(ctx context.Context, req *http.Request, resp *http.Response) error {
	if resp == nil {
		return errors.New("missing HTTP response for OAuth authorization")
	}
	startedAt := time.Now()
	epLock := h.store.endpointLock(h.endpoint)
	epLock.mu.Lock()
	defer epLock.mu.Unlock()

	// If another concurrent request just refreshed/obtained a token while we waited, reuse it.
	if rec, ok := h.store.Get(h.endpoint); ok && rec.Token != nil && rec.Token.Valid() && rec.UpdatedAt.After(startedAt.Add(-2*time.Second)) {
		_ = resp.Body.Close()
		h.hydrateFromStore()
		return nil
	}

	// Avoid spamming the user's browser on rapid consecutive failures.
	if epLock.lastErr != nil && time.Since(epLock.lastAttempt) < h.store.failBackoff {
		_ = resp.Body.Close()
		return fmt.Errorf("OAuth authorization recently failed for '%s' (retrying after cooldown): %w", h.serverName, epLock.lastErr)
	}

	// If we had an existing cached token and received 401, clear it before interactive login
	// so stale/revoked tokens are replaced cleanly.
	if resp.StatusCode == http.StatusUnauthorized {
		_ = h.store.Delete(h.endpoint)
		h.mu.Lock()
		h.ts = nil
		h.mu.Unlock()
	}

	// Clone response metadata so we can attempt fallback strategies if needed.
	respClone := cloneChallengeResponse(resp)
	_ = resp.Body.Close()

	// Use an interactive-friendly timeout decoupled from short listTools timeouts,
	// while still honoring parent shutdown cancellation if ctx is explicitly canceled.
	flowTimeout := h.store.flowTimeout
	if flowTimeout <= 0 {
		flowTimeout = defaultMcpOAuthFlowTimeout
	}
	flowCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), flowTimeout)
	defer cancel()

	// Perform interactive authorization.
	err := h.runInteractiveAuth(flowCtx, req, respClone)
	epLock.lastAttempt = time.Now()
	epLock.lastErr = err
	return err
}

func cloneChallengeResponse(resp *http.Response) *http.Response {
	hdr := make(http.Header, len(resp.Header))
	for k, vals := range resp.Header {
		cp := make([]string, len(vals))
		copy(cp, vals)
		hdr[k] = cp
	}
	return &http.Response{
		Status:     resp.Status,
		StatusCode: resp.StatusCode,
		Header:     hdr,
		Body:       io.NopCloser(bytes.NewReader(nil)),
		Request:    resp.Request,
	}
}

func (h *mcpOAuthHandler) runInteractiveAuth(ctx context.Context, req *http.Request, challengeResp *http.Response) error {
	ln, redirectURL, callbackPath, err := h.listenCallback()
	if err != nil {
		return err
	}
	defer ln.Close()

	// Strategy selection:
	// - If explicit clientSecret or explicit redirectUri/callbackPort is configured, try PreregisteredClient first (and allow DCR fallback).
	// - Otherwise (including Antigravity shared configs with only a DCR-generated clientId), try DCR first so gemini-desktop-linux registers its own loopback redirect URI cleanly; if the server does not support DCR and a clientId is provided, fall back to PreregisteredClient.
	hasExplicitClient := h.oauthCfg != nil && strings.TrimSpace(h.oauthCfg.ClientID) != ""
	preferPreregistered := hasExplicitClient &&
		(strings.TrimSpace(h.oauthCfg.ClientSecret) != "" ||
			strings.TrimSpace(h.oauthCfg.RedirectURI) != "" ||
			h.oauthCfg.CallbackPort > 0)

	attempts := make([]struct {
		name      string
		useDCR    bool
		usePrereg bool
	}, 0, 2)

	if preferPreregistered {
		attempts = append(attempts, struct {
			name      string
			useDCR    bool
			usePrereg bool
		}{"preregistered+dcr", true, true})
	} else {
		attempts = append(attempts, struct {
			name      string
			useDCR    bool
			usePrereg bool
		}{"dcr", true, false})
		if hasExplicitClient {
			attempts = append(attempts, struct {
				name      string
				useDCR    bool
				usePrereg bool
			}{"preregistered-fallback", false, true})
		}
	}

	var lastErr error
	for _, attempt := range attempts {
		resCh := make(chan authCallbackResult, 1)
		srv := &http.Server{
			Handler:           newOAuthCallbackHandler(h.serverName, callbackPath, resCh),
			ReadHeaderTimeout: 10 * time.Second,
		}
		go func() {
			_ = srv.Serve(ln)
		}()

		sdkCfg := h.buildSDKHandlerConfig(redirectURL, attempt.useDCR, attempt.usePrereg, resCh)
		sdkHandler, herr := auth.NewAuthorizationCodeHandler(sdkCfg)
		if herr != nil {
			_ = srv.Close()
			lastErr = herr
			continue
		}

		h.log.Printf("[McpOAuth] Starting OAuth 2.1 authorization (%s) for '%s' (%s)", attempt.name, h.serverName, h.endpoint)
		aerr := sdkHandler.Authorize(ctx, req, cloneChallengeResponse(challengeResp))
		_ = srv.Close()
		if aerr == nil {
			ts, terr := sdkHandler.TokenSource(ctx)
			if terr != nil {
				return terr
			}
			h.mu.Lock()
			h.ts = ts
			h.mu.Unlock()
			h.log.Printf("[McpOAuth] Authorized MCP server '%s' successfully", h.serverName)
			return nil
		}
		lastErr = aerr
		h.log.Printf("[McpOAuth] Authorization attempt (%s) for '%s' failed: %v", attempt.name, h.serverName, aerr)
		// Re-listen for fallback attempt because srv.Close closed ln.
		if len(attempts) > 1 {
			ln, redirectURL, callbackPath, err = h.listenCallback()
			if err != nil {
				return lastErr
			}
		}
	}
	return lastErr
}

type authCallbackResult struct {
	code string
	state string
	iss  string
	err  error
}

func (h *mcpOAuthHandler) listenCallback() (net.Listener, string, string, error) {
	if h.oauthCfg != nil && strings.TrimSpace(h.oauthCfg.RedirectURI) != "" {
		u, err := url.Parse(strings.TrimSpace(h.oauthCfg.RedirectURI))
		if err != nil {
			return nil, "", "", fmt.Errorf("invalid oauth.redirectUri: %w", err)
		}
		host := u.Hostname()
		if host != "127.0.0.1" && host != "localhost" && host != "::1" {
			return nil, "", "", fmt.Errorf("oauth.redirectUri host must be loopback (got %q)", host)
		}
		port := u.Port()
		if port == "" {
			port = "0"
		}
		ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
		if err != nil {
			return nil, "", "", fmt.Errorf("listen OAuth callback on %s:%s: %w", host, port, err)
		}
		actualPort := ln.Addr().(*net.TCPAddr).Port
		cbPath := u.Path
		if cbPath == "" {
			cbPath = "/oauth/callback"
		}
		redirectURL := fmt.Sprintf("http://%s:%d%s", host, actualPort, cbPath)
		return ln, redirectURL, cbPath, nil
	}

	port := 0
	if h.oauthCfg != nil && h.oauthCfg.CallbackPort > 0 && h.oauthCfg.CallbackPort <= 65535 {
		port = h.oauthCfg.CallbackPort
	}
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return nil, "", "", fmt.Errorf("listen OAuth loopback callback: %w", err)
	}
	actualPort := ln.Addr().(*net.TCPAddr).Port
	const cbPath = "/oauth/callback"
	redirectURL := fmt.Sprintf("http://127.0.0.1:%d%s", actualPort, cbPath)
	return ln, redirectURL, cbPath, nil
}

func newOAuthCallbackHandler(serverName, callbackPath string, resCh chan<- authCallbackResult) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(callbackPath, func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if errCode := strings.TrimSpace(q.Get("error")); errCode != "" {
			desc := strings.TrimSpace(q.Get("error_description"))
			msg := errCode
			if desc != "" {
				msg = errCode + ": " + desc
			}
			select {
			case resCh <- authCallbackResult{err: errors.New(msg)}:
			default:
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, renderOAuthResultHTML(serverName, false, msg))
			return
		}
		code := strings.TrimSpace(q.Get("code"))
		state := strings.TrimSpace(q.Get("state"))
		iss := strings.TrimSpace(q.Get("iss"))
		if code == "" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, renderOAuthResultHTML(serverName, false, "Missing authorization code"))
			return
		}
		select {
		case resCh <- authCallbackResult{code: code, state: state, iss: iss}:
		default:
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, renderOAuthResultHTML(serverName, true, ""))
	})
	return mux
}

func renderOAuthResultHTML(serverName string, ok bool, detail string) string {
	safeName := html.EscapeString(serverName)
	title := fmt.Sprintf("MCP 授权成功 - %s", safeName)
	body := fmt.Sprintf("已完成 <strong>%s</strong> 的 OAuth 授权，可以关闭此页面并返回 Gemini Desktop。", safeName)
	if !ok {
		title = fmt.Sprintf("MCP 授权失败 - %s", safeName)
		body = fmt.Sprintf("<strong>%s</strong> 授权未完成：%s", safeName, html.EscapeString(detail))
	}
	script := ""
	if ok {
		script = "<script>setTimeout(()=>window.close(),1500)</script>"
	}
	return fmt.Sprintf(`<!doctype html><html><head><meta charset="utf-8"><title>%s</title><style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#131314;color:#e3e3e3}.card{max-width:440px;padding:28px 32px;border-radius:16px;background:#1e1f20;border:1px solid #3c4043;text-align:center}h1{font-size:18px;margin:0 0 12px}p{font-size:14px;color:#c4c7c5;line-height:1.6;margin:0}</style></head><body><div class="card"><h1>%s</h1><p>%s</p>%s</div></body></html>`, title, title, body, script)
}

func (h *mcpOAuthHandler) buildSDKHandlerConfig(redirectURL string, useDCR, usePrereg bool, resCh <-chan authCallbackResult) *auth.AuthorizationCodeHandlerConfig {
	cfg := &auth.AuthorizationCodeHandlerConfig{
		RedirectURL:           redirectURL,
		RequestRefreshToken:   true,
		AcceptUnadvertisedIss: true,
		Client:                h.httpClient,
		AuthorizationCodeFetcher: func(ctx context.Context, args *auth.AuthorizationArgs) (*auth.AuthorizationResult, error) {
			h.store.mu.Lock()
			opener := h.store.openBrowser
			h.store.mu.Unlock()
			if opener == nil {
				opener = openURLInSystemBrowser
			}
			if err := opener(args.URL); err != nil {
				return nil, fmt.Errorf("open browser for MCP OAuth: %w", err)
			}
			select {
			case res := <-resCh:
				if res.err != nil {
					return nil, res.err
				}
				return &auth.AuthorizationResult{
					Code:  res.code,
					State: res.state,
					Iss:   res.iss,
				}, nil
			case <-ctx.Done():
				return nil, fmt.Errorf("timed out waiting for browser OAuth callback: %w", ctx.Err())
			}
		},
		NewTokenSource: func(tsCtx context.Context, ocfg *oauth2.Config, tok *oauth2.Token) (oauth2.TokenSource, error) {
			rec := mcpOAuthRecord{
				Endpoint:     h.endpoint,
				ServerName:   h.serverName,
				ClientID:     ocfg.ClientID,
				ClientSecret: ocfg.ClientSecret,
				TokenURL:     ocfg.Endpoint.TokenURL,
				AuthURL:      ocfg.Endpoint.AuthURL,
				AuthStyle:    int(ocfg.Endpoint.AuthStyle),
				Scopes:       append([]string(nil), ocfg.Scopes...),
				Token:        tok,
			}
			if err := h.store.Put(rec); err != nil {
				h.log.Printf("[McpOAuth] Failed to persist token for '%s': %v", h.serverName, err)
			}
			// Bind refresh transport to h.httpClient with background context so the token source
			// remains usable across subsequent tool calls after the authorization context ends.
			refreshCtx := context.WithValue(context.Background(), oauth2.HTTPClient, h.httpClient)
			baseTS := ocfg.TokenSource(refreshCtx, tok)
			return newPersistingTokenSource(h.store, rec, baseTS, tok), nil
		},
	}

	if h.oauthCfg != nil && len(h.oauthCfg.Scopes) > 0 {
		configuredScopes := append([]string(nil), h.oauthCfg.Scopes...)
		cfg.ScopeFilter = func(_ []string) []string {
			return configuredScopes
		}
	}

	if usePrereg && h.oauthCfg != nil && strings.TrimSpace(h.oauthCfg.ClientID) != "" {
		creds := &oauthex.ClientCredentials{
			ClientID: strings.TrimSpace(h.oauthCfg.ClientID),
		}
		if secret := strings.TrimSpace(h.oauthCfg.ClientSecret); secret != "" {
			creds.ClientSecretAuth = &oauthex.ClientSecretAuth{
				ClientSecret: secret,
			}
		}
		cfg.PreregisteredClient = creds
	}

	if useDCR {
		cfg.DynamicClientRegistrationConfig = &auth.DynamicClientRegistrationConfig{
			Metadata: &oauthex.ClientRegistrationMetadata{
				ClientName:      "Gemini Desktop Linux",
				RedirectURIs:    []string{redirectURL},
				GrantTypes:      []string{"authorization_code", "refresh_token"},
				ResponseTypes:   []string{"code"},
				ApplicationType: "native",
			},
		}
	}
	return cfg
}

// oauthHTTPRoundTripper wraps a base RoundTripper for transports without native OAuthHandler
// support (such as legacy SSEClientTransport).
type oauthHTTPRoundTripper struct {
	base    http.RoundTripper
	handler auth.OAuthHandler
}

func (rt *oauthHTTPRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if rt.handler == nil || req.Header.Get("Authorization") != "" {
		return rt.base.RoundTrip(req)
	}

	var bodyBytes []byte
	if req.Body != nil && req.GetBody == nil {
		if b, err := io.ReadAll(req.Body); err == nil {
			bodyBytes = b
			req.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		}
	}

	sendWithToken := func() (*http.Response, error) {
		cloned := req.Clone(req.Context())
		if req.GetBody != nil {
			if b, err := req.GetBody(); err == nil {
				cloned.Body = b
			}
		} else if bodyBytes != nil {
			cloned.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		}
		if ts, err := rt.handler.TokenSource(req.Context()); err == nil && ts != nil {
			if tok, terr := ts.Token(); terr == nil && tok != nil && tok.AccessToken != "" {
				cloned.Header.Set("Authorization", "Bearer "+tok.AccessToken)
			}
		}
		return rt.base.RoundTrip(cloned)
	}

	resp, err := sendWithToken()
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		return resp, nil
	}
	if aerr := rt.handler.Authorize(req.Context(), req, resp); aerr != nil {
		return nil, aerr
	}
	return sendWithToken()
}
