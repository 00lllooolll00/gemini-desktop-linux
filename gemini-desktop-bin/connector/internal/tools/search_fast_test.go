package tools

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

func TestAtomicWritePreservesFilePermissions(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ctx := context.Background()
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	scriptPath := filepath.Join(workDir, "run.sh")
	if err := os.WriteFile(scriptPath, []byte("#!/bin/sh\necho old\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	res := disp.Dispatch(ctx, ec, "ReplaceFileContent", map[string]any{
		"TargetFile":         scriptPath,
		"TargetContent":      "echo old",
		"ReplacementContent": "echo new",
	})
	if res.Data["error"] != nil {
		t.Fatalf("ReplaceFileContent failed: %#v", res.Data)
	}
	st, err := os.Stat(scriptPath)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o755 {
		t.Fatalf("expected 0755 preserved after ReplaceFileContent, got %o", st.Mode().Perm())
	}

	res2 := disp.Dispatch(ctx, ec, "WriteToFile", map[string]any{
		"TargetFile": scriptPath,
		"Content":    "#!/bin/sh\necho overwritten\n",
		"Overwrite":  true,
	})
	if res2.Data["error"] != nil {
		t.Fatalf("WriteToFile failed: %#v", res2.Data)
	}
	st2, err := os.Stat(scriptPath)
	if err != nil {
		t.Fatal(err)
	}
	if st2.Mode().Perm() != 0o755 {
		t.Fatalf("expected 0755 preserved after WriteToFile overwrite, got %o", st2.Mode().Perm())
	}
}

func TestViewFileStreamsOversizedTextSlice(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ctx := context.Background()
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	bigLog := filepath.Join(workDir, "big.log")
	f, err := os.Create(bigLog)
	if err != nil {
		t.Fatal(err)
	}
	// Write > 4 MiB (~5 MiB) of lines.
	padding := strings.Repeat("x", 90)
	for i := 1; i <= 55000; i++ {
		if _, err := fmt.Fprintf(f, "line-%05d %s\n", i, padding); err != nil {
			f.Close()
			t.Fatal(err)
		}
	}
	f.Close()

	// Without StartLine/EndLine, still rejects oversized whole-file view.
	whole := disp.Dispatch(ctx, ec, "ViewFile", map[string]any{"AbsolutePath": bigLog})
	if msg, _ := whole.Data["error"].(string); !strings.Contains(msg, "run_command") {
		t.Fatalf("expected oversized whole-file error, got %#v", whole.Data)
	}

	// With StartLine/EndLine, streams directly and returns exact slice.
	sliced := disp.Dispatch(ctx, ec, "ViewFile", map[string]any{
		"AbsolutePath": bigLog,
		"StartLine":    50000,
		"EndLine":      50002,
	})
	if sliced.Data["error"] != nil {
		t.Fatalf("expected streaming slice to succeed, got %#v", sliced.Data)
	}
	content, _ := sliced.Data["content"].(string)
	if !strings.Contains(content, "50000: line-50000") || !strings.Contains(content, "50002: line-50002") || strings.Contains(content, "50003:") {
		t.Fatalf("unexpected streamed slice content: %q", content)
	}
}

func TestFindByNameBFSOrderAndSkipsBuildDirs(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ctx := context.Background()
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	paths := []string{
		"a/b/c/deep.go",
		"root.go",
		"pkg/mid.go",
		"node_modules/pkg/noise.go",
		"target/debug/noise.go",
		".venv/lib/noise.go",
	}
	for _, rel := range paths {
		full := filepath.Join(workDir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("package x\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	res := disp.Dispatch(ctx, ec, "FindByName", map[string]any{
		"SearchDirectory": workDir,
		"Pattern":         "*.go",
	})
	if res.Data["error"] != nil {
		t.Fatalf("FindByName failed: %#v", res.Data)
	}
	matches, _ := res.Data["matches"].([]string)
	want := []string{
		filepath.Join(workDir, "root.go"),
		filepath.Join(workDir, "pkg/mid.go"),
		filepath.Join(workDir, "a/b/c/deep.go"),
	}
	if !slices.Equal(matches, want) {
		t.Fatalf("BFS matches = %v, want %v", matches, want)
	}
}

func TestGrepSearchRipgrepAndGoFallbackConsistency(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ctx := context.Background()
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	srcFile := filepath.Join(workDir, "main.go")
	if err := os.WriteFile(srcFile, []byte("const flag = \"--dash-query\"\nconst other = \"HELLO_WORLD\"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	noiseFile := filepath.Join(workDir, "target", "artifact.txt")
	if err := os.MkdirAll(filepath.Dir(noiseFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(noiseFile, []byte("--dash-query\nHELLO_WORLD\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Leading-dash query must not be interpreted as an rg flag, and target/ must be skipped.
	resDash := disp.Dispatch(ctx, ec, "GrepSearch", map[string]any{
		"SearchPath": workDir,
		"Query":      "--dash-query",
	})
	if resDash.Data["error"] != nil || resDash.Data["match_count"] != 1 {
		t.Fatalf("expected 1 match for leading-dash query, got %#v", resDash.Data)
	}

	// Verify pure-Go fallback matches the same count and skips target/.
	re := regexp.MustCompile("(?i)hello_world")
	goRes, _, _, trunc := disp.grepSearchGoFallback(ec, workDir, true, "hello_world", true, re)
	if trunc || len(goRes) != 1 || goRes[0]["path"] != srcFile || goRes[0]["line_number"] != 2 {
		t.Fatalf("unexpected Go fallback result: trunc=%v res=%#v", trunc, goRes)
	}
}

func TestReplaceAndMultiReplaceReturnUpdatedLineInfo(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ctx := context.Background()
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	fp := filepath.Join(workDir, "lines.txt")
	if err := os.WriteFile(fp, []byte("L1\nL2\nL3\nL4\nL5\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Single replace inserting 2 extra lines at line 2 -> new lines 2..4, total 7, delta +2.
	res1 := disp.Dispatch(ctx, ec, "ReplaceFileContent", map[string]any{
		"TargetFile":         fp,
		"TargetContent":      "L2",
		"ReplacementContent": "L2a\nL2b\nL2c",
	})
	if res1.Data["error"] != nil {
		t.Fatalf("ReplaceFileContent failed: %#v", res1.Data)
	}
	if res1.Data["total_lines"] != 7 || res1.Data["line_delta"] != 2 || res1.Data["edited_start_line"] != 2 || res1.Data["edited_end_line"] != 4 {
		t.Fatalf("unexpected ReplaceFileContent line metadata: %#v", res1.Data)
	}

	// MultiReplace: expand line 1 (+1 line) and shrink lines 6..7 (L4\nL5 -> L45, -1 line) => net delta 0, total 7.
	res2 := disp.Dispatch(ctx, ec, "MultiReplaceFileContent", map[string]any{
		"TargetFile": fp,
		"ReplacementChunks": []any{
			map[string]any{"TargetContent": "L1\n", "ReplacementContent": "L1a\nL1b\n", "StartLine": 1, "EndLine": 1},
			map[string]any{"TargetContent": "L4\nL5\n", "ReplacementContent": "L45\n", "StartLine": 6, "EndLine": 7},
		},
	})
	if res2.Data["error"] != nil {
		t.Fatalf("MultiReplaceFileContent failed: %#v", res2.Data)
	}
	if res2.Data["total_lines"] != 7 || res2.Data["line_delta"] != 0 {
		t.Fatalf("unexpected MultiReplaceFileContent totals: %#v", res2.Data)
	}
	ranges, _ := res2.Data["edited_ranges"].([]map[string]any)
	if len(ranges) != 2 {
		t.Fatalf("expected 2 edited_ranges, got %#v", res2.Data)
	}
	if ranges[0]["start_line"] != 1 || ranges[0]["end_line"] != 2 || ranges[0]["line_delta"] != 1 {
		t.Fatalf("unexpected range[0]: %#v", ranges[0])
	}
	// Second edit shifted down by +1 from line 6 -> starts at line 7 and collapses to line 7.
	if ranges[1]["start_line"] != 7 || ranges[1]["end_line"] != 7 || ranges[1]["line_delta"] != -1 {
		t.Fatalf("unexpected range[1]: %#v", ranges[1])
	}
}

func TestFolderStoreDefaultDirsExistingAccountAndDismissal(t *testing.T) {
	stateDir := t.TempDir()
	existingDir := t.TempDir()
	defaultDir := t.TempDir()
	canonDefault, err := ResolveCanonical(defaultDir)
	if err != nil {
		t.Fatal(err)
	}

	// First create an existing account without defaultDirs, mounting only existingDir.
	fs1, err := NewFolderStore(stateDir, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	fs1.SetActiveAccount("acct-legacy", "")
	if _, _, err := fs1.MountFolder(existingDir); err != nil {
		t.Fatal(err)
	}

	// Reload store with defaultDir enabled: existing account should automatically include defaultDir.
	fs2, err := NewFolderStore(stateDir, []string{defaultDir}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	fs2.SetActiveAccount("acct-legacy", "")
	mounted, _, _, _, err := fs2.ListFolders("")
	if err != nil {
		t.Fatal(err)
	}
	foundDefault := false
	for _, e := range mounted {
		if e.Path == canonDefault {
			foundDefault = true
			break
		}
	}
	if !foundDefault {
		t.Fatalf("expected existing account to auto-mount defaultDir %s, got %#v", canonDefault, mounted)
	}
	if got := fs2.ChatFolders("acct-legacy", "chat-new"); len(got) != 1 || got[0] != canonDefault {
		t.Fatalf("expected ChatFolders fallback to defaultDir, got %#v", got)
	}

	// Unmounting defaultDir should remember dismissal across reloads.
	if status, _, err := fs2.UnmountFolder(defaultDir); err != nil || status != StatusUnmounted {
		t.Fatalf("UnmountFolder failed: status=%s err=%v", status, err)
	}
	fs3, err := NewFolderStore(stateDir, []string{defaultDir}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	fs3.SetActiveAccount("acct-legacy", "")
	mounted3, _, _, _, err := fs3.ListFolders("")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range mounted3 {
		if e.Path == canonDefault {
			t.Fatalf("expected dismissed defaultDir not to reappear after reload, got %#v", mounted3)
		}
	}
	if got := fs3.ChatFolders("acct-legacy", "chat-new"); len(got) != 0 {
		t.Fatalf("expected dismissed defaultDir not used in ChatFolders fallback, got %#v", got)
	}

	// Explicitly mounting defaultDir again should clear the dismissal.
	if _, _, err := fs3.MountFolder(defaultDir); err != nil {
		t.Fatal(err)
	}
	fs4, err := NewFolderStore(stateDir, []string{defaultDir}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	fs4.SetActiveAccount("acct-legacy", "")
	if got := fs4.ChatFolders("acct-legacy", "chat-new"); len(got) != 1 || got[0] != canonDefault {
		t.Fatalf("expected re-mounted defaultDir to work again, got %#v", got)
	}
}

func TestGrepSearchRipgrepGlobalCapAndByteCap(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ctx := context.Background()
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	// Create 40 files x 10 matching lines = 400 matches (> maxGrepMatches=200),
	// while each file is well below per-file --max-count.
	for i := range 40 {
		var sb strings.Builder
		for j := range 10 {
			fmt.Fprintf(&sb, "NEEDLE_TOKEN file=%02d line=%02d %s\n", i, j, strings.Repeat("a", 80))
		}
		if err := os.WriteFile(filepath.Join(workDir, fmt.Sprintf("f_%02d.txt", i)), []byte(sb.String()), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	res := disp.Dispatch(ctx, ec, "GrepSearch", map[string]any{
		"SearchPath": workDir,
		"Query":      "NEEDLE_TOKEN",
	})
	if res.Data["error"] != nil {
		t.Fatalf("GrepSearch failed: %#v", res.Data)
	}
	if res.Data["match_count"] != maxGrepMatches {
		t.Fatalf("match_count = %v, want %d", res.Data["match_count"], maxGrepMatches)
	}
	note, _ := res.Data["note"].(string)
	if !strings.Contains(note, "truncated") {
		t.Fatalf("expected truncation note, got %q", note)
	}

	// Verify streaming byte cap terminates rg early and marks truncated.
	if findRipgrepBinary() != "" {
		limitedRes, trunc, ok := disp.runRipgrepSearchWithLimits(ctx, ec, workDir, true, "NEEDLE_TOKEN", false, false, 1000, 600)
		if !ok || !trunc {
			t.Fatalf("expected ok=true trunc=true under 600B stdout cap, got ok=%v trunc=%v len=%d", ok, trunc, len(limitedRes))
		}
		if len(limitedRes) >= 400 {
			t.Fatalf("expected byte cap to stop before reading all 400 matches, got %d", len(limitedRes))
		}
	}
}

func TestGrepSearchContextCancellation(t *testing.T) {
	disp, _, workDir, _, _ := setupTestEnv(t)
	ec := ExecContext{ChatID: "chat-1", AccountKey: "acct-1"}

	if err := os.WriteFile(filepath.Join(workDir, "sample.txt"), []byte("MATCH_ME\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	res := disp.Dispatch(canceledCtx, ec, "GrepSearch", map[string]any{
		"SearchPath": workDir,
		"Query":      "MATCH_ME",
	})
	errStr, _ := res.Data["error"].(string)
	if !strings.Contains(strings.ToLower(errStr), "canceled") {
		t.Fatalf("expected canceled error from GrepSearch, got %#v", res.Data)
	}

	// Pure-Go fallback also honors context cancellation.
	goRes, _, _, _ := disp.grepSearchGoFallbackContext(canceledCtx, ec, workDir, true, "MATCH_ME", false, nil)
	if len(goRes) != 0 {
		t.Fatalf("expected 0 results from canceled Go fallback, got %d", len(goRes))
	}
}
