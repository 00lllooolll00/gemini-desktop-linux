package tools

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoadDotEnvAndExpandMcpValue(t *testing.T) {
	for _, k := range []string{"DEEPSEEK_API_KEY", "QUOTED_VAL", "SINGLE_VAL", "INLINE_COMMENT", "OVERRIDE_KEY", "EXPLICIT_KEY", "PLAIN_VAR"} {
		if prev, ok := os.LookupEnv(k); ok {
			_ = os.Unsetenv(k)
			key, val := k, prev
			t.Cleanup(func() { _ = os.Setenv(key, val) })
		}
	}
	dir := t.TempDir()
	envFile := filepath.Join(dir, "mcp.env")
	content := strings.Join([]string{
		"# comment line",
		"DEEPSEEK_API_KEY=sk-from-mcp-env",
		`export QUOTED_VAL="hello world # not comment"`,
		"SINGLE_VAL='raw $NOT_EXPANDED'",
		"INLINE_COMMENT=abc123 # trailing comment",
	}, "\n")
	if err := os.WriteFile(envFile, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	parsed := loadDotEnvFile(envFile)
	if parsed["DEEPSEEK_API_KEY"] != "sk-from-mcp-env" {
		t.Fatalf("DEEPSEEK_API_KEY=%q", parsed["DEEPSEEK_API_KEY"])
	}
	if parsed["QUOTED_VAL"] != "hello world # not comment" {
		t.Fatalf("QUOTED_VAL=%q", parsed["QUOTED_VAL"])
	}
	if parsed["SINGLE_VAL"] != "raw $NOT_EXPANDED" {
		t.Fatalf("SINGLE_VAL=%q", parsed["SINGLE_VAL"])
	}
	if parsed["INLINE_COMMENT"] != "abc123" {
		t.Fatalf("INLINE_COMMENT=%q", parsed["INLINE_COMMENT"])
	}

	serverEnvFile := filepath.Join(dir, "server.env")
	if err := os.WriteFile(serverEnvFile, []byte("OVERRIDE_KEY=from-server-file\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg := McpServerConfig{
		EnvFile: "server.env",
		Env: map[string]string{
			"EXPLICIT_KEY": "Bearer ${env:DEEPSEEK_API_KEY}",
			"PLAIN_VAR":    "${OVERRIDE_KEY}",
		},
	}
	lookup, merged := resolveMcpEnvLayers(envFile, dir, cfg)

	if got := expandMcpValue("${env:DEEPSEEK_API_KEY}", lookup); got != "sk-from-mcp-env" {
		t.Fatalf("expand ${env:DEEPSEEK_API_KEY} = %q", got)
	}
	if got := expandMcpValue("Bearer ${env:EXPLICIT_KEY}", lookup); got != "Bearer Bearer sk-from-mcp-env" {
		t.Fatalf("expand EXPLICIT_KEY = %q", got)
	}
	if got := expandMcpValue("${PLAIN_VAR}", lookup); got != "from-server-file" {
		t.Fatalf("expand PLAIN_VAR = %q", got)
	}

	foundDeepseek := false
	for _, kv := range merged {
		if kv == "DEEPSEEK_API_KEY=sk-from-mcp-env" {
			foundDeepseek = true
		}
	}
	if !foundDeepseek {
		t.Fatalf("expected merged subprocess env to inherit DEEPSEEK_API_KEY from mcp.env")
	}
}

func TestMcpHTTPWithOAuthDCRPersistenceAndRefresh(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "state")
	cfgPath := filepath.Join(dir, "mcp_config.json")

	var registerCount atomic.Int32
	var authorizeCount atomic.Int32
	var tokenExchangeCount atomic.Int32
	var refreshCount atomic.Int32

	const (
		dcrClientID     = "dcr-client-123"
		dcrClientSecret = "dcr-secret-456"
		accessToken1    = "at-initial-token"
		accessToken2    = "at-refreshed-token"
		refreshToken1   = "rt-token-1"
	)

	var issuedCode string
	var issuedChallenge string
	var issuedRedirect string

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/oauth-protected-resource/docs":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"resource":              srv.URL + "/docs",
				"authorization_servers": []string{srv.URL + "/docs"},
				"scopes_supported":      []string{"read:user"},
			})
			return

		case "/.well-known/oauth-authorization-server/docs":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer":                                     srv.URL + "/docs",
				"authorization_endpoint":                     srv.URL + "/docs/authorize",
				"token_endpoint":                             srv.URL + "/docs/token",
				"registration_endpoint":                      srv.URL + "/docs/register",
				"scopes_supported":                           []string{"read:user"},
				"response_types_supported":                   []string{"code"},
				"grant_types_supported":                      []string{"authorization_code", "refresh_token"},
				"token_endpoint_auth_methods_supported":      []string{"client_secret_post", "client_secret_basic"},
				"code_challenge_methods_supported":           []string{"S256"},
				"authorization_response_iss_parameter_supported": true,
			})
			return

		case "/docs/register":
			registerCount.Add(1)
			var meta map[string]any
			_ = json.NewDecoder(r.Body).Decode(&meta)
			meta["client_id"] = dcrClientID
			meta["client_secret"] = dcrClientSecret
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(meta)
			return

		case "/docs/authorize":
			authorizeCount.Add(1)
			q := r.URL.Query()
			if q.Get("client_id") != dcrClientID {
				http.Error(w, "unexpected client_id: "+q.Get("client_id"), http.StatusBadRequest)
				return
			}
			if q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" {
				http.Error(w, "missing PKCE S256", http.StatusBadRequest)
				return
			}
			issuedCode = "auth-code-xyz"
			issuedChallenge = q.Get("code_challenge")
			issuedRedirect = q.Get("redirect_uri")

			cb, err := url.Parse(issuedRedirect)
			if err != nil {
				http.Error(w, "bad redirect_uri", http.StatusBadRequest)
				return
			}
			cbQ := cb.Query()
			cbQ.Set("code", issuedCode)
			cbQ.Set("state", q.Get("state"))
			cbQ.Set("iss", srv.URL+"/docs")
			cb.RawQuery = cbQ.Encode()
			http.Redirect(w, r, cb.String(), http.StatusFound)
			return

		case "/docs/token":
			if err := r.ParseForm(); err != nil {
				http.Error(w, "bad form", http.StatusBadRequest)
				return
			}
			cid, csec, ok := r.BasicAuth()
			if !ok {
				cid = r.FormValue("client_id")
				csec = r.FormValue("client_secret")
			}
			if cid != dcrClientID || csec != dcrClientSecret {
				http.Error(w, "invalid client credentials", http.StatusUnauthorized)
				return
			}
			switch r.FormValue("grant_type") {
			case "authorization_code":
				tokenExchangeCount.Add(1)
				if r.FormValue("code") != issuedCode {
					http.Error(w, "invalid code", http.StatusBadRequest)
					return
				}
				sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
				gotChallenge := base64.RawURLEncoding.EncodeToString(sum[:])
				if gotChallenge != issuedChallenge {
					http.Error(w, "invalid PKCE verifier", http.StatusBadRequest)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token":  accessToken1,
					"token_type":    "Bearer",
					"expires_in":    3600,
					"refresh_token": refreshToken1,
					"scope":         "read:user",
				})
				return
			case "refresh_token":
				refreshCount.Add(1)
				if r.FormValue("refresh_token") != refreshToken1 {
					http.Error(w, "invalid refresh token", http.StatusBadRequest)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token":  accessToken2,
					"token_type":    "Bearer",
					"expires_in":    3600,
					"refresh_token": refreshToken1,
				})
				return
			default:
				http.Error(w, "unsupported grant_type", http.StatusBadRequest)
				return
			}

		case "/docs":
			authHdr := r.Header.Get("Authorization")
			if authHdr != "Bearer "+accessToken1 && authHdr != "Bearer "+accessToken2 {
				w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer error="invalid_token", resource_metadata="%s/.well-known/oauth-protected-resource/docs"`, srv.URL))
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, `{"error":"invalid_token"}`)
				return
			}
			if r.Method == http.MethodGet {
				// No standalone SSE needed for this test server.
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			var rpcReq struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			if err := json.NewDecoder(r.Body).Decode(&rpcReq); err != nil {
				http.Error(w, "bad json", http.StatusBadRequest)
				return
			}
			if len(rpcReq.ID) == 0 || string(rpcReq.ID) == "null" {
				w.WriteHeader(http.StatusAccepted)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			switch rpcReq.Method {
			case "initialize":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpcReq.ID,
					"result": map[string]any{
						"protocolVersion": testMcpProtocolVersion,
						"capabilities":    map[string]any{"tools": map[string]any{}},
						"serverInfo":      map[string]any{"name": "oauth-mock", "version": "1.0"},
					},
				})
			case "tools/list":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpcReq.ID,
					"result": map[string]any{
						"tools": []map[string]any{
							{"name": "search_docs", "description": "Search docs", "inputSchema": map[string]any{"type": "object"}},
						},
					},
				})
			case "tools/call":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpcReq.ID,
					"result": map[string]any{
						"content": []map[string]any{
							{"type": "text", "text": "authorized-with:" + strings.TrimPrefix(authHdr, "Bearer ")},
						},
					},
				})
			default:
				http.Error(w, "unknown method", http.StatusBadRequest)
			}
			return
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Config mimics Antigravity's shared mcp_config.json with only an Antigravity clientId.
	cfgJSON, _ := json.Marshal(McpConfig{
		Servers: map[string]McpServerConfig{
			"espressif-docs": {
				Type: "http",
				URL:  srv.URL + "/docs",
				OAuth: &McpOAuthConfig{
					ClientID: "antigravity-foreign-client-id",
				},
			},
		},
	})
	if err := os.WriteFile(cfgPath, cfgJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	simulateBrowser := func(authURL string) error {
		go func() {
			client := &http.Client{Timeout: 5 * time.Second}
			resp, err := client.Get(authURL)
			if err == nil && resp != nil {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}
		}()
		return nil
	}

	logger := log.New(io.Discard, "", 0)
	mgr1 := NewMcpManager(cfgPath, logger)
	mgr1.SetStateDir(stateDir)
	mgr1.SetEnvFilePath(filepath.Join(dir, "missing.env"))
	mgr1.SetOAuthBrowserOpener(simulateBrowser)
	defer mgr1.CloseAll()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	// 1. First connection triggers DCR + interactive OAuth + persists token.
	listed := mgr1.ListServers(ctx, "chat-oauth", "")
	servers, _ := listed["servers"].([]any)
	if len(servers) != 1 {
		t.Fatalf("expected 1 server, got %#v", listed)
	}
	srvMap := servers[0].(map[string]any)
	toolsList, _ := srvMap["tools"].([]map[string]any)
	if len(toolsList) != 1 || toolsList[0]["name"] != "search_docs" {
		t.Fatalf("expected search_docs tool after OAuth, got %#v", srvMap)
	}
	if registerCount.Load() != 1 || authorizeCount.Load() != 1 || tokenExchangeCount.Load() != 1 {
		t.Fatalf("expected 1 DCR/auth/exchange, got reg=%d auth=%d tok=%d",
			registerCount.Load(), authorizeCount.Load(), tokenExchangeCount.Load())
	}

	// Verify token file persisted with 0600 permissions.
	storePath := filepath.Join(stateDir, "mcp-oauth.json")
	info, err := os.Stat(storePath)
	if err != nil {
		t.Fatalf("expected persisted token store: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on token store, got %o", info.Mode().Perm())
	}

	// 2. Restarting McpManager reuses persisted token without popping browser again.
	mgr2 := NewMcpManager(cfgPath, logger)
	mgr2.SetStateDir(stateDir)
	mgr2.SetEnvFilePath(filepath.Join(dir, "missing.env"))
	mgr2.SetOAuthBrowserOpener(func(string) error {
		t.Errorf("unexpected interactive browser popup on cached token")
		return fmt.Errorf("unexpected browser popup")
	})
	defer mgr2.CloseAll()

	res := mgr2.ExecuteTool(ctx, "chat-oauth-2", "espressif-docs", "search_docs", nil, false)
	if out, _ := res.Data["output"].(string); out != "authorized-with:"+accessToken1 {
		t.Fatalf("expected cached token output, got %#v", res.Data)
	}

	// 3. Force cached token expiry and verify silent refresh_token flow (still no browser popup).
	rec, ok := mgr2.oauthStore.Get(srv.URL + "/docs")
	if !ok || rec.Token == nil {
		t.Fatal("missing stored OAuth record")
	}
	rec.Token.Expiry = time.Now().Add(-5 * time.Minute)
	if err := mgr2.oauthStore.Put(rec); err != nil {
		t.Fatal(err)
	}

	mgr3 := NewMcpManager(cfgPath, logger)
	mgr3.SetStateDir(stateDir)
	mgr3.SetEnvFilePath(filepath.Join(dir, "missing.env"))
	mgr3.SetOAuthBrowserOpener(func(string) error {
		t.Errorf("unexpected interactive browser popup during refresh")
		return fmt.Errorf("unexpected browser popup")
	})
	defer mgr3.CloseAll()

	res2 := mgr3.ExecuteTool(ctx, "chat-oauth-3", "espressif-docs", "search_docs", nil, false)
	if out, _ := res2.Data["output"].(string); out != "authorized-with:"+accessToken2 {
		t.Fatalf("expected refreshed token output, got %#v", res2.Data)
	}
	if refreshCount.Load() != 1 {
		t.Fatalf("expected 1 silent token refresh, got %d", refreshCount.Load())
	}
}
