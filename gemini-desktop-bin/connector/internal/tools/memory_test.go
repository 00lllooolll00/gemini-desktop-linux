package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func parseMemoryToolOutput(t *testing.T, res ToolResult) map[string]any {
	t.Helper()
	if errMsg, hasErr := res.Data["error"].(string); hasErr && errMsg != "" {
		t.Fatalf("unexpected tool error: %s", errMsg)
	}
	outStr, ok := res.Data["output"].(string)
	if !ok {
		t.Fatalf("expected output string in tool result, got %#v", res.Data)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(outStr), &parsed); err != nil {
		t.Fatalf("failed to decode tool output JSON: %v\nraw: %s", err, outStr)
	}
	return parsed
}

func TestResolveProjectCanonicalRootAndKey(t *testing.T) {
	base := t.TempDir()
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		realBase = base
	}

	// 1. Standard git repo + nested subdirectory share the same canonical root and key.
	repo := filepath.Join(realBase, "my-repo")
	subDir := filepath.Join(repo, "packages", "web")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if got := ResolveProjectCanonicalRoot(subDir); got != repo {
		t.Fatalf("expected subdir to resolve to git root %q, got %q", repo, got)
	}
	if ComputeProjectKey(ResolveProjectCanonicalRoot(repo)) != ComputeProjectKey(ResolveProjectCanonicalRoot(subDir)) {
		t.Fatalf("expected repo and subdir to produce identical project key")
	}

	// 2. Git worktree (.git file pointing to main/.git/worktrees/wt1 with commondir) merges into main repo root.
	wtGitDir := filepath.Join(repo, ".git", "worktrees", "wt1")
	if err := os.MkdirAll(wtGitDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtGitDir, "commondir"), []byte("../..\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	wtDir := filepath.Join(realBase, "my-repo-wt1")
	if err := os.MkdirAll(wtDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wtDir, ".git"), []byte("gitdir: "+wtGitDir+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := ResolveProjectCanonicalRoot(wtDir); got != repo {
		t.Fatalf("expected git worktree to resolve to main repo %q, got %q", repo, got)
	}

	// 3. Two non-git dirs sharing the same basename produce distinct deterministic project keys.
	feA := filepath.Join(realBase, "work", "frontend")
	feB := filepath.Join(realBase, "personal", "frontend")
	_ = os.MkdirAll(feA, 0o700)
	_ = os.MkdirAll(feB, 0o700)
	keyA := ComputeProjectKey(ResolveProjectCanonicalRoot(feA))
	keyB := ComputeProjectKey(ResolveProjectCanonicalRoot(feB))
	if keyA == keyB {
		t.Fatalf("expected distinct keys for %s and %s, both got %s", feA, feB, keyA)
	}
	if !strings.HasPrefix(keyA, "frontend-") || !strings.HasPrefix(keyB, "frontend-") {
		t.Fatalf("expected readable frontend-<hash> keys, got %q and %q", keyA, keyB)
	}
}

func TestBuiltinMemoryMcpLifecycleAndPinProtection(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	memDir := filepath.Join(stateDir, "memory")
	repoDir := filepath.Join(base, "demo-app")
	subDir := filepath.Join(repoDir, "src")
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatal(err)
	}

	folders, err := NewFolderStore(stateDir, []string{"/tmp"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	folders.SetActiveAccount("acct_1", "")
	// Attach both /tmp and subdir to chat c_chat1; memory must prefer non-tmp subdir and resolve to repoDir.
	if _, _, err := folders.AttachFolder("c_chat1", "/tmp"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := folders.AttachFolder("c_chat1", subDir); err != nil {
		t.Fatal(err)
	}

	memStore, err := NewMemoryStore(memDir, folders, nil)
	if err != nil {
		t.Fatal(err)
	}

	// Missing mcp_config.json still exposes built-in "memory" server.
	mcpMgr := NewMcpManager(filepath.Join(base, "missing_mcp_config.json"), nil)
	mcpMgr.SetMemoryStore(memStore)

	listed := mcpMgr.ListServers(context.Background(), "c_chat1", "")
	srvs, _ := listed["servers"].([]any)
	if len(srvs) != 1 {
		t.Fatalf("expected 1 built-in memory server, got %#v", listed)
	}
	srvMap, _ := srvs[0].(map[string]any)
	if srvMap["name"] != MemoryServerName {
		t.Fatalf("expected server name %q, got %#v", MemoryServerName, srvMap["name"])
	}
	toolsList, _ := srvMap["tools"].([]map[string]any)
	if len(toolsList) != 5 {
		t.Fatalf("expected 5 built-in memory tools, got %d", len(toolsList))
	}

	// Use bare chatID ("chat1") while FolderStore holds "c_chat1" to verify prefix normalization.
	execCtx := ExecContext{AccountKey: "acct_1", ChatID: "chat1"}
	ctx := context.Background()

	// 1. Remember a project fact
	remProj := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "remember", map[string]any{
		"layer":       "project",
		"title":       "Build Commands",
		"description": "Always run make test before committing",
		"body":        "Run `make test` from repository root to validate JS, Go, and Rust.",
	}, false))
	if remProj["id"] != "build-commands" || remProj["layer"] != "project" {
		t.Fatalf("unexpected project remember result: %#v", remProj)
	}
	realRepo, _ := filepath.EvalSymlinks(repoDir)
	if remProj["project_root"] != realRepo {
		t.Fatalf("expected project_root=%q, got %#v", realRepo, remProj["project_root"])
	}

	// 2. Remember a global preference
	remGlob := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "remember", map[string]any{
		"layer":       "global",
		"title":       "C Zero Style",
		"description": "Prefer if (x) / if (!x) over != 0 / == 0",
		"body":        "In C code, write `if (x)` and `if (!x)` instead of comparing against 0.",
	}, false))
	if remGlob["id"] != "c-zero-style" || remGlob["layer"] != "global" {
		t.Fatalf("unexpected global remember result: %#v", remGlob)
	}

	// 3. Duplicate title remember returns soft error advising update_memory
	dupRes := mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "remember", map[string]any{
		"layer":       "project",
		"title":       "Build Commands",
		"description": "dup",
		"body":        "dup body",
	}, false)
	if errMsg, _ := dupRes.Data["error"].(string); !strings.Contains(errMsg, "update_memory") {
		t.Fatalf("expected duplicate error advising update_memory, got %#v", dupRes.Data)
	}

	// 4. Read full memory
	readRes := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "read_memory", map[string]any{
		"layer": "project",
		"id":    "build-commands",
	}, false))
	if !strings.Contains(readRes["body"].(string), "make test") {
		t.Fatalf("unexpected read_memory body: %#v", readRes)
	}

	// 5. List & search across both layers
	listAll := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "list_memories", map[string]any{}, false))
	if listAll["total"].(float64) != 2 {
		t.Fatalf("expected 2 total memories across project+global, got %#v", listAll)
	}
	listSearch := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "list_memories", map[string]any{
		"query": "rust",
	}, false))
	if listSearch["total"].(float64) != 1 {
		t.Fatalf("expected 1 search match for 'rust', got %#v", listSearch)
	}

	// 6. Update unpinned memory
	upd := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "update_memory", map[string]any{
		"layer":       "project",
		"id":          "build-commands",
		"description": "Run make test and make build-arch",
	}, false))
	if upd["description"] != "Run make test and make build-arch" {
		t.Fatalf("unexpected updated description: %#v", upd)
	}

	// 7. Create a user-pinned memory on disk and verify AI cannot update or forget it
	projKey := ComputeProjectKey(realRepo)
	pinnedPath := filepath.Join(memDir, "projects", projKey, "pinned-rule.md")
	pinnedContent := "---\nid: \"pinned-rule\"\ntitle: \"Pinned Rule\"\ndescription: \"Never break ABI\"\nsource: \"user\"\npinned: true\ncreated_at: \"2026-12-28T00:00:00Z\"\nupdated_at: \"2026-12-28T00:00:00Z\"\n---\n\nKeep ABI stable.\n"
	if err := os.WriteFile(pinnedPath, []byte(pinnedContent), 0o600); err != nil {
		t.Fatal(err)
	}

	updPinned := mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "update_memory", map[string]any{
		"layer": "project",
		"id":    "pinned-rule",
		"body":  "tampered",
	}, false)
	if errMsg, _ := updPinned.Data["error"].(string); !strings.Contains(errMsg, "pinned") {
		t.Fatalf("expected pinned protection on update_memory, got %#v", updPinned.Data)
	}
	delPinned := mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "forget_memory", map[string]any{
		"layer": "project",
		"id":    "pinned-rule",
	}, true)
	if errMsg, _ := delPinned.Data["error"].(string); !strings.Contains(errMsg, "pinned") {
		t.Fatalf("expected pinned protection on forget_memory, got %#v", delPinned.Data)
	}
	if _, err := os.Stat(pinnedPath); err != nil {
		t.Fatalf("pinned file must remain on disk: %v", err)
	}

	// 8. Traversal IDs are rejected
	travRes := mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "read_memory", map[string]any{
		"layer": "global",
		"id":    "../projects/evil",
	}, false)
	if errMsg, _ := travRes.Data["error"].(string); !strings.Contains(errMsg, "Invalid memory id") {
		t.Fatalf("expected traversal rejection, got %#v", travRes.Data)
	}

	// 9. Forget unpinned memory succeeds
	delRes := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, execCtx, MemoryServerName, "forget_memory", map[string]any{
		"layer": "project",
		"id":    "build-commands",
	}, true))
	if delRes["deleted"] != true {
		t.Fatalf("expected deleted=true, got %#v", delRes)
	}

	// 10. mcp-overrides.json can disable built-in memory server if user explicitly opts out
	ovPath := filepath.Join(base, "mcp-overrides.json")
	if err := os.WriteFile(ovPath, []byte(`{"mcpServers":{"memory":{"disabled":true}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	mcpMgr.SetOverridesPath(ovPath)
	listedAfterDisable := mcpMgr.ListServers(ctx, "c_chat1", "")
	if srvsAfter, _ := listedAfterDisable["servers"].([]any); len(srvsAfter) != 0 {
		t.Fatalf("expected built-in memory server to honor disabled override, got %#v", listedAfterDisable)
	}
}

func TestTmpOnlyChatHasNoProjectMemoryScope(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	memDir := filepath.Join(stateDir, "memory")
	repoDir := filepath.Join(base, "real-project")
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}

	folders, err := NewFolderStore(stateDir, []string{"/tmp"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	folders.SetActiveAccount("acct_1", "")
	if _, _, err := folders.AttachFolder("c_tmp_chat", "/tmp"); err != nil {
		t.Fatal(err)
	}

	memStore, err := NewMemoryStore(memDir, folders, nil)
	if err != nil {
		t.Fatal(err)
	}
	mcpMgr := NewMcpManager(filepath.Join(base, "missing_mcp_config.json"), nil)
	mcpMgr.SetMemoryStore(memStore)

	// Seed a legacy stale /tmp project memory file on disk to ensure it is never surfaced.
	tmpRoot := ResolveProjectCanonicalRoot("/tmp")
	staleDir := filepath.Join(memDir, "projects", ComputeProjectKey(tmpRoot))
	if err := os.MkdirAll(staleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stalePath := filepath.Join(staleDir, "stale-tmp-note.md")
	staleContent := "---\nid: \"stale-tmp-note\"\ntitle: \"Stale Tmp Note\"\ndescription: \"Old ephemeral note\"\nsource: \"assistant\"\npinned: false\ncreated_at: \"2026-12-28T00:00:00Z\"\nupdated_at: \"2026-12-28T00:00:00Z\"\n---\n\nShould never leak into new /tmp chats.\n"
	if err := os.WriteFile(stalePath, []byte(staleContent), 0o600); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	tmpExecCtx := ExecContext{AccountKey: "acct_1", ChatID: "tmp_chat"}

	// 1. Default layer ("project") and explicit layer="project" must be rejected for /tmp-only chats.
	for _, args := range []map[string]any{
		{"title": "Temp Fact", "description": "Temp desc", "body": "Should fail"},
		{"layer": "project", "title": "Temp Fact", "description": "Temp desc", "body": "Should fail"},
	} {
		res := mcpMgr.ExecuteToolWithExecContext(ctx, tmpExecCtx, MemoryServerName, "remember", args, false)
		errMsg, _ := res.Data["error"].(string)
		if !strings.Contains(errMsg, "temporary scratch folder (/tmp)") || !strings.Contains(errMsg, "layer='global'") {
			t.Fatalf("expected ephemeral /tmp rejection error, got %#v", res.Data)
		}
	}
	if _, err := os.Stat(filepath.Join(staleDir, "temp-fact.md")); !os.IsNotExist(err) {
		t.Fatalf("expected no new memory file written under /tmp project dir, stat err=%v", err)
	}

	// 2. Global memory still works in /tmp-only chats.
	remGlob := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, tmpExecCtx, MemoryServerName, "remember", map[string]any{
		"layer":       "global",
		"title":       "Language Preference",
		"description": "Always reply in Simplified Chinese",
		"body":        "Use Simplified Chinese for all responses.",
	}, false))
	if remGlob["layer"] != "global" || remGlob["id"] != "language-preference" {
		t.Fatalf("unexpected global remember result in /tmp chat: %#v", remGlob)
	}

	// 3. list_memories(layer="all") returns only global entries and does NOT leak legacy /tmp project entries.
	listAll := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, tmpExecCtx, MemoryServerName, "list_memories", map[string]any{}, false))
	if listAll["total"].(float64) != 1 {
		t.Fatalf("expected only 1 global memory (no stale /tmp project memory), got %#v", listAll)
	}
	note, _ := listAll["project_note"].(string)
	if !strings.Contains(note, "temporary scratch folder (/tmp)") {
		t.Fatalf("expected project_note explaining /tmp scratch chat, got %#v", listAll)
	}

	// 4. Direct project read/list/update/forget are all rejected on /tmp-only chats.
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"list_memories", map[string]any{"layer": "project"}},
		{"read_memory", map[string]any{"layer": "project", "id": "stale-tmp-note"}},
		{"update_memory", map[string]any{"layer": "project", "id": "stale-tmp-note", "body": "new"}},
		{"forget_memory", map[string]any{"layer": "project", "id": "stale-tmp-note"}},
	} {
		res := mcpMgr.ExecuteToolWithExecContext(ctx, tmpExecCtx, MemoryServerName, tc.tool, tc.args, tc.tool == "forget_memory")
		errMsg, _ := res.Data["error"].(string)
		if !strings.Contains(errMsg, "temporary scratch folder (/tmp)") {
			t.Fatalf("%s on /tmp-only chat should fail with ephemeral error, got %#v", tc.tool, res.Data)
		}
	}

	// 5. Fallback defaultDirs (/tmp) on a brand-new unattached chat also rejects project memory.
	brandNewExecCtx := ExecContext{AccountKey: "acct_1", ChatID: "brand_new_chat"}
	fallbackRes := mcpMgr.ExecuteToolWithExecContext(ctx, brandNewExecCtx, MemoryServerName, "remember", map[string]any{
		"layer": "project",
		"title": "Fallback Tmp",
		"body":  "Should also fail",
	}, false)
	if errMsg, _ := fallbackRes.Data["error"].(string); !strings.Contains(errMsg, "temporary scratch folder (/tmp)") {
		t.Fatalf("expected default /tmp fallback chat to reject project memory, got %#v", fallbackRes.Data)
	}

	// 6. Once a real project folder is attached alongside /tmp, project memory works normally.
	if _, _, err := folders.AttachFolder("c_tmp_chat", repoDir); err != nil {
		t.Fatal(err)
	}
	remReal := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, tmpExecCtx, MemoryServerName, "remember", map[string]any{
		"layer":       "project",
		"title":       "Real Project Fact",
		"description": "Repo specific rule",
		"body":        "Always run tests before release.",
	}, false))
	realRepo, _ := filepath.EvalSymlinks(repoDir)
	if remReal["project_root"] != realRepo {
		t.Fatalf("expected project_root=%q after attaching real folder, got %#v", realRepo, remReal)
	}
}

func TestVirtualGroupMemoryScopeAndPriority(t *testing.T) {
	base := t.TempDir()
	stateDir := filepath.Join(base, "state")
	memDir := filepath.Join(stateDir, "memory")
	cfgPath := filepath.Join(base, "chat-folders.json")
	repoDir := filepath.Join(base, "real-repo")
	if err := os.MkdirAll(filepath.Join(repoDir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}

	writeCfg := func(chatIDs []string) {
		t.Helper()
		payload := map[string]any{
			"version": 1,
			"accounts": map[string]any{
				"acct_1": map[string]any{
					"virtualFolders": []map[string]any{
						{
							"id":      "vf_ops",
							"name":    "Server Ops",
							"pinned":  false,
							"chatIds": chatIDs,
						},
					},
				},
			},
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeCfg([]string{"chat_ops_1"})

	folders, err := NewFolderStore(stateDir, []string{"/tmp"}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	folders.SetActiveAccount("acct_1", "")
	if _, _, err := folders.AttachFolder("c_chat_ops_1", "/tmp"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := folders.AttachFolder("c_chat_plain", "/tmp"); err != nil {
		t.Fatal(err)
	}

	memStore, err := NewMemoryStore(memDir, folders, nil)
	if err != nil {
		t.Fatal(err)
	}
	memStore.SetChatFoldersConfigPath(cfgPath)

	mcpMgr := NewMcpManager(filepath.Join(base, "missing_mcp_config.json"), nil)
	mcpMgr.SetMemoryStore(memStore)
	ctx := context.Background()

	opsCtx1 := ExecContext{AccountKey: "acct_1", ChatID: "c_chat_ops_1"}
	plainCtx := ExecContext{AccountKey: "acct_1", ChatID: "c_chat_plain"}

	// 1. /tmp chat assigned to virtual group stores project memory under memory/groups/vf_ops/.
	rem := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, opsCtx1, MemoryServerName, "remember", map[string]any{
		"layer":       "project",
		"title":       "SSH Bastion",
		"description": "Use proxy jump host bastion.internal",
		"body":        "Always connect via `ssh -J bastion.internal` for prod hosts.",
	}, false))
	if rem["id"] != "ssh-bastion" || rem["virtual_group_id"] != "vf_ops" || rem["virtual_group_name"] != "Server Ops" {
		t.Fatalf("unexpected virtual group remember result: %#v", rem)
	}
	if _, err := os.Stat(filepath.Join(memDir, "groups", "vf_ops", "ssh-bastion.md")); err != nil {
		t.Fatalf("expected virtual group memory file on disk: %v", err)
	}
	scopeRaw, err := os.ReadFile(filepath.Join(memDir, "groups", "vf_ops", ".scope.json"))
	if err != nil || !strings.Contains(string(scopeRaw), `"virtual:vf_ops"`) {
		t.Fatalf("expected virtual .scope.json metadata, err=%v raw=%s", err, string(scopeRaw))
	}

	// 2. Unassigned /tmp chat cannot see or write virtual group memory.
	plainList := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, plainCtx, MemoryServerName, "list_memories", map[string]any{}, false))
	if plainList["total"].(float64) != 0 {
		t.Fatalf("plain /tmp chat must not see virtual group memory, got %#v", plainList)
	}
	plainRem := mcpMgr.ExecuteToolWithExecContext(ctx, plainCtx, MemoryServerName, "remember", map[string]any{
		"layer": "project",
		"title": "Should Fail",
		"body":  "No virtual group",
	}, false)
	if errMsg, _ := plainRem.Data["error"].(string); !strings.Contains(errMsg, "temporary scratch folder (/tmp)") {
		t.Fatalf("expected plain /tmp chat to reject project remember, got %#v", plainRem.Data)
	}

	// 3. Adding a new chat to chat-folders.json immediately shares the same virtual group memory (cache invalidates on file change).
	writeCfg([]string{"chat_ops_2", "chat_ops_1"})
	opsCtx2 := ExecContext{AccountKey: "acct_1", ChatID: "chat_ops_2"}
	readFromChat2 := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, opsCtx2, MemoryServerName, "read_memory", map[string]any{
		"layer": "project",
		"id":    "ssh-bastion",
	}, false))
	if !strings.Contains(readFromChat2["body"].(string), "bastion.internal") || readFromChat2["virtual_group_id"] != "vf_ops" {
		t.Fatalf("expected second chat in virtual group to read shared memory, got %#v", readFromChat2)
	}

	// 4. Another signed-in account with the same chatID does not leak acct_1's virtual group.
	otherAcctCtx := ExecContext{AccountKey: "acct_2", ChatID: "chat_ops_2"}
	otherAcctRes := mcpMgr.ExecuteToolWithExecContext(ctx, otherAcctCtx, MemoryServerName, "read_memory", map[string]any{
		"layer": "project",
		"id":    "ssh-bastion",
	}, false)
	if errMsg, _ := otherAcctRes.Data["error"].(string); errMsg == "" {
		t.Fatalf("expected different account to not access acct_1 virtual group, got %#v", otherAcctRes.Data)
	}

	// 5. Real non-/tmp local folder takes priority over virtual group when explicitly attached.
	if _, _, err := folders.AttachFolder("c_chat_ops_1", repoDir); err != nil {
		t.Fatal(err)
	}
	remLocal := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, opsCtx1, MemoryServerName, "remember", map[string]any{
		"layer":       "project",
		"title":       "Repo Fact",
		"description": "Belongs to local repo",
		"body":        "Stored in local project scope.",
	}, false))
	realRepo, _ := filepath.EvalSymlinks(repoDir)
	if remLocal["project_root"] != realRepo {
		t.Fatalf("expected local repo to take priority over virtual group, got %#v", remLocal)
	}
	if _, hasVG := remLocal["virtual_group_id"]; hasVG {
		t.Fatalf("local repo remember must not report virtual_group_id, got %#v", remLocal)
	}

	// 6. Update & forget work on virtual group memories.
	upd := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, opsCtx2, MemoryServerName, "update_memory", map[string]any{
		"layer":       "project",
		"id":          "ssh-bastion",
		"description": "Updated bastion rule",
	}, false))
	if upd["description"] != "Updated bastion rule" || upd["virtual_group_id"] != "vf_ops" {
		t.Fatalf("unexpected virtual group update result: %#v", upd)
	}
	del := parseMemoryToolOutput(t, mcpMgr.ExecuteToolWithExecContext(ctx, opsCtx2, MemoryServerName, "forget_memory", map[string]any{
		"layer": "project",
		"id":    "ssh-bastion",
	}, true))
	if del["deleted"] != true || del["virtual_group_id"] != "vf_ops" {
		t.Fatalf("unexpected virtual group forget result: %#v", del)
	}
}
