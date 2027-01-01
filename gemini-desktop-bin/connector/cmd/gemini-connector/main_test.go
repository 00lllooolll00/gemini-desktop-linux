package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"golang.org/x/sys/unix"

	"gemini-connector/internal/proto"
)

func TestParseFlagsAndDefaults(t *testing.T) {
	opts, logFile, err := parseFlags([]string{
		"--session_pipe=/run/user/1000/custom.sock",
		"--parent_pid=1234",
		"--env=staging",
		"--state_dir=" + t.TempDir(),
		"--network_access=never",
		"--enable_network_access_allow_for_chat=true",
		"--enable_vm_coexistence=true",
		"--dev_sign_in=loopback",
		"--no_pause",
		"--session_routing_key=k1, k2",
		"--working_dir=/tmp/a,/tmp/b",
	}, nil)
	if logFile != nil {
		defer logFile.Close()
	}
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	if opts.SessionPipe != "/run/user/1000/custom.sock" || opts.ParentPID != 1234 || opts.Env != "staging" {
		t.Fatalf("unexpected basic opts: %#v", opts)
	}
	if opts.NetworkPolicy != proto.NetworkAccessNever || !opts.EnableNetworkAccessAllowChat || !opts.EnableVMCoexistence {
		t.Fatalf("unexpected policy/capability opts: %#v", opts)
	}
	if opts.ToolLogDetail != "off" {
		t.Fatalf("default ToolLogDetail = %q, want %q", opts.ToolLogDetail, "off")
	}
	if len(opts.SessionRoutingKeys) != 2 || len(opts.WorkingDirs) != 2 {
		t.Fatalf("unexpected CSV parsing: keys=%v dirs=%v", opts.SessionRoutingKeys, opts.WorkingDirs)
	}

	for _, detail := range []string{"off", "names", "full"} {
		o, lf, err := parseFlags([]string{"--tool_log_detail=" + detail, "--state_dir=" + t.TempDir()}, nil)
		if lf != nil {
			lf.Close()
		}
		if err != nil || o.ToolLogDetail != detail {
			t.Fatalf("--tool_log_detail=%s -> (%q, %v)", detail, o.ToolLogDetail, err)
		}
	}
	if _, lf, err := parseFlags([]string{"--tool_log_detail=verbose", "--state_dir=" + t.TempDir()}, nil); err == nil {
		if lf != nil {
			lf.Close()
		}
		t.Fatal("expected invalid --tool_log_detail error")
	}
	if _, lf, err := parseFlags([]string{"--network_access=bogus", "--state_dir=" + t.TempDir()}, nil); err == nil {
		if lf != nil {
			lf.Close()
		}
		t.Fatal("expected invalid --network_access error")
	}
	if _, lf, err := parseFlags([]string{"--dev_sign_in=device", "--state_dir=" + t.TempDir()}, nil); err == nil {
		if lf != nil {
			lf.Close()
		}
		t.Fatal("expected invalid --dev_sign_in error")
	}
}

func TestRotatingFileWriterRotationAndMode(t *testing.T) {
	if defaultMaxLogBytes != 10*1024*1024 {
		t.Fatalf("defaultMaxLogBytes = %d, want 10 MiB", defaultMaxLogBytes)
	}
	dir := t.TempDir()
	logPath := filepath.Join(dir, "connector.log")
	w, err := newRotatingFileWriter(logPath, 64)
	if err != nil {
		t.Fatalf("newRotatingFileWriter: %v", err)
	}
	defer w.Close()

	chunk1 := bytes.Repeat([]byte("a"), 40)
	chunk2 := bytes.Repeat([]byte("b"), 40)
	chunk3 := bytes.Repeat([]byte("c"), 70) // single write > maxBytes

	if _, err := w.Write(chunk1); err != nil {
		t.Fatalf("write 1: %v", err)
	}
	if _, err := w.Write(chunk2); err != nil {
		t.Fatalf("write 2: %v", err)
	}

	got1, err := os.ReadFile(logPath + ".1")
	if err != nil || !bytes.Equal(got1, chunk1) {
		t.Fatalf("backup after first rotation = (%q, %v), want %q", got1, err, chunk1)
	}
	gotCur, err := os.ReadFile(logPath)
	if err != nil || !bytes.Equal(gotCur, chunk2) {
		t.Fatalf("active after first rotation = (%q, %v), want %q", gotCur, err, chunk2)
	}
	info, err := os.Stat(logPath)
	if err != nil {
		t.Fatalf("stat active log: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("rotated file perm = %o, want 0600", perm)
	}

	// Single oversized write rotates twice (before write and after write).
	if _, err := w.Write(chunk3); err != nil {
		t.Fatalf("write 3: %v", err)
	}
	got1After, err := os.ReadFile(logPath + ".1")
	if err != nil || !bytes.Equal(got1After, chunk3) {
		t.Fatalf("backup after oversized write = (%d bytes, %v), want %d", len(got1After), err, len(chunk3))
	}
	gotCurAfter, err := os.ReadFile(logPath)
	if err != nil || len(gotCurAfter) != 0 {
		t.Fatalf("expected fresh empty active file after oversized rotation, got %d bytes (%v)", len(gotCurAfter), err)
	}
}

func TestRotatingFileWriterConcurrent(t *testing.T) {
	dir := t.TempDir()
	logPath := filepath.Join(dir, "connector.log")
	w, err := newRotatingFileWriter(logPath, 256)
	if err != nil {
		t.Fatalf("newRotatingFileWriter: %v", err)
	}
	defer w.Close()

	var wg sync.WaitGroup
	for g := range 8 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			line := bytes.Repeat([]byte{'0' + byte(id)}, 40)
			line = append(line, '\n')
			for range 25 {
				if _, err := w.Write(line); err != nil {
					t.Errorf("concurrent write failed: %v", err)
					return
				}
			}
		}(g)
	}
	wg.Wait()

	if _, err := os.Stat(logPath + ".1"); err != nil {
		t.Fatalf("expected rotated backup file: %v", err)
	}
	if err := w.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := w.Write([]byte("after close")); err == nil {
		t.Fatal("expected error writing after Close")
	}
}

func TestLoggerDualWriteToStateDir(t *testing.T) {
	stateDir := t.TempDir()
	opts, logFile, err := parseFlags([]string{"--state_dir=" + stateDir}, nil)
	if err != nil {
		t.Fatalf("parseFlags: %v", err)
	}
	if logFile == nil {
		t.Fatal("expected non-nil rotating log closer")
	}
	opts.Logger.Print("dual-write-probe")
	_ = logFile.Close()

	raw, err := os.ReadFile(filepath.Join(stateDir, "connector.log"))
	if err != nil {
		t.Fatalf("read connector.log: %v", err)
	}
	if !bytes.Contains(raw, []byte("dual-write-probe")) {
		t.Fatalf("connector.log missing logged line: %q", raw)
	}
}

func TestToolLogDetailEnvOverrideAndPrecedence(t *testing.T) {
	t.Setenv("GEMINI_CONNECTOR_TOOL_LOG", "names")
	o1, lf1, err := parseFlags([]string{"--state_dir=" + t.TempDir()}, nil)
	if lf1 != nil {
		lf1.Close()
	}
	if err != nil || o1.ToolLogDetail != "names" {
		t.Fatalf("env override expected names, got (%q, %v)", o1.ToolLogDetail, err)
	}

	// Explicit CLI flag overrides env var.
	o2, lf2, err := parseFlags([]string{"--tool_log_detail=full", "--state_dir=" + t.TempDir()}, nil)
	if lf2 != nil {
		lf2.Close()
	}
	if err != nil || o2.ToolLogDetail != "full" {
		t.Fatalf("CLI flag must override env var, got (%q, %v)", o2.ToolLogDetail, err)
	}

	// Invalid env var falls back gracefully to "off" without failing startup.
	t.Setenv("GEMINI_CONNECTOR_TOOL_LOG", "bogus")
	o3, lf3, err := parseFlags([]string{"--state_dir=" + t.TempDir()}, nil)
	if lf3 != nil {
		lf3.Close()
	}
	if err != nil || o3.ToolLogDetail != "off" {
		t.Fatalf("invalid env var must fall back to off, got (%q, %v)", o3.ToolLogDetail, err)
	}
}

func TestExitCodeConstantsMatch1287(t *testing.T) {
	if exitCodePipeInUse != 64 {
		t.Fatalf("exitCodePipeInUse = %d, want 64", exitCodePipeInUse)
	}
}

func TestApplyRuntimeDefaultsWhenUnset(t *testing.T) {
	var gotProcs, gotGC int
	var gotMem int64

	res := applyRuntimeDefaultsWith(runtimeTuningConfig{
		lookupEnv: func(key string) (string, bool) {
			if key == "GOGC" {
				return "   ", true // blank env treated as unset
			}
			return "", false
		},
		numCPU:         func() int { return 20 },
		setMaxProcs:    func(n int) int { gotProcs = n; return n },
		setGCPercent:   func(p int) int { gotGC = p; return p },
		setMemoryLimit: func(l int64) int64 { gotMem = l; return l },
	})

	if !res.appliedMaxProcs || gotProcs != 2 || res.maxProcs != 2 {
		t.Fatalf("maxProcs = (%v, %d, %d), want (true, 2, 2)", res.appliedMaxProcs, gotProcs, res.maxProcs)
	}
	if !res.appliedGCPercent || gotGC != 35 || res.gcPercent != 35 {
		t.Fatalf("gcPercent = (%v, %d, %d), want (true, 35, 35)", res.appliedGCPercent, gotGC, res.gcPercent)
	}
	if !res.appliedMemoryLimit || gotMem != 24<<20 || res.memoryLimit != 24<<20 {
		t.Fatalf("memoryLimit = (%v, %d, %d), want (true, %d, %d)", res.appliedMemoryLimit, gotMem, res.memoryLimit, 24<<20, 24<<20)
	}

	// Single-core host must clamp to 1 rather than 2.
	var singleProcs int
	res1 := applyRuntimeDefaultsWith(runtimeTuningConfig{
		lookupEnv:   func(string) (string, bool) { return "", false },
		numCPU:      func() int { return 1 },
		setMaxProcs: func(n int) int { singleProcs = n; return n },
	})
	if !res1.appliedMaxProcs || singleProcs != 1 {
		t.Fatalf("single-core maxProcs = (%v, %d), want (true, 1)", res1.appliedMaxProcs, singleProcs)
	}
}

func TestApplyRuntimeDefaultsRespectsEnvOverrides(t *testing.T) {
	calledProcs, calledGC, calledMem := false, false, false
	env := map[string]string{
		"GOMAXPROCS": "4",
		"GOGC":       "off",
		"GOMEMLIMIT": "64MiB",
	}

	res := applyRuntimeDefaultsWith(runtimeTuningConfig{
		lookupEnv: func(key string) (string, bool) {
			v, ok := env[key]
			return v, ok
		},
		numCPU:         func() int { return 20 },
		setMaxProcs:    func(n int) int { calledProcs = true; return n },
		setGCPercent:   func(p int) int { calledGC = true; return p },
		setMemoryLimit: func(l int64) int64 { calledMem = true; return l },
	})

	if calledProcs || calledGC || calledMem {
		t.Fatalf("explicit env vars must not be overridden: called=(%v, %v, %v)", calledProcs, calledGC, calledMem)
	}
	if res.appliedMaxProcs || res.appliedGCPercent || res.appliedMemoryLimit {
		t.Fatalf("unexpected applied flags: %#v", res)
	}
}

func TestCloseInheritedFDsPreservesCloexecAndStdio(t *testing.T) {
	// Simulate an FD inherited from a parent process without FD_CLOEXEC.
	var leaked [2]int
	if err := unix.Pipe(leaked[:]); err != nil {
		t.Fatalf("unix.Pipe(leaked): %v", err)
	}
	// Ensure FD_CLOEXEC is explicitly cleared on leaked[0] and leaked[1].
	for _, fd := range leaked {
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_SETFD, 0); err != nil {
			_ = unix.Close(leaked[0])
			_ = unix.Close(leaked[1])
			t.Fatalf("clear FD_CLOEXEC on fd %d: %v", fd, err)
		}
	}
	defer func() {
		// Best-effort cleanup in case the test fails before closing them.
		_ = unix.Close(leaked[0])
		_ = unix.Close(leaked[1])
	}()

	// Simulate an FD opened by the Go runtime/stdlib (always has FD_CLOEXEC).
	var owned [2]int
	if err := unix.Pipe2(owned[:], unix.O_CLOEXEC); err != nil {
		t.Fatalf("unix.Pipe2(owned): %v", err)
	}
	defer unix.Close(owned[0])
	defer unix.Close(owned[1])

	closed := closeInheritedFDs(3)
	if closed < 2 {
		t.Fatalf("closeInheritedFDs closed %d FDs, want >= 2", closed)
	}

	// Leaked non-CLOEXEC FDs must be closed (EBADF).
	for _, fd := range leaked {
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); !errors.Is(err, unix.EBADF) {
			t.Fatalf("leaked fd %d still open or unexpected err: %v", fd, err)
		}
	}

	// Owned CLOEXEC FDs must remain open and usable.
	if _, err := unix.Write(owned[1], []byte("ok")); err != nil {
		t.Fatalf("owned CLOEXEC write failed: %v", err)
	}
	buf := make([]byte, 2)
	if n, err := unix.Read(owned[0], buf); err != nil || n != 2 || string(buf) != "ok" {
		t.Fatalf("owned CLOEXEC read = (%d, %q, %v), want (2, ok, nil)", n, string(buf), err)
	}
}
