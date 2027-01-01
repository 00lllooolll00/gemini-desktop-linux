package tools

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCommandManagerSweepsExpiredBelowCap(t *testing.T) {
	sb := NewSandbox()
	sb.SetForceFallbackForTest(true)
	mgr := NewCommandManager(sb)
	defer mgr.TerminateAll()

	mgr.SetFinishedTTL(50 * time.Millisecond)
	var cleanups atomic.Int32
	mgr.SetOnCleanup(func() {
		cleanups.Add(1)
	})

	workDir := t.TempDir()
	res, err := mgr.Start("chat-cmd", "echo hello-sweep", workDir, []string{workDir}, "", false, 2000)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	cmdID, _ := res["command_id"].(string)
	if cmdID == "" {
		t.Fatalf("expected non-empty command_id, got %#v", res)
	}

	// Only 1 item (far below maxRetainedCommands=64), yet it must be evicted after finishedTTL.
	deadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(deadline) {
		mgr.mu.Lock()
		n := len(mgr.items)
		mgr.mu.Unlock()
		if n == 0 && cleanups.Load() >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	mgr.mu.Lock()
	remaining := len(mgr.items)
	mgr.mu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected expired completed command evicted below cap, still have %d", remaining)
	}
	if cleanups.Load() < 1 {
		t.Fatalf("expected onCleanup callback triggered at least once, got %d", cleanups.Load())
	}

	_, err = mgr.Status("chat-cmd", cmdID, 0, 0)
	if err == nil || !strings.Contains(err.Error(), "not found") {
		t.Fatalf("expected not found error after TTL eviction, got err=%v", err)
	}
}
