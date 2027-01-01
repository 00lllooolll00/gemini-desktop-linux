package tools

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMemoryTrimmerDebounceAndRateLimit(t *testing.T) {
	var calls atomic.Int32
	doneCh := make(chan struct{}, 4)

	tr := NewMemoryTrimmer(25*time.Millisecond, 80*time.Millisecond, func() {
		calls.Add(1)
		doneCh <- struct{}{}
	})
	defer tr.Close()

	// Multiple rapid schedules collapse into a single trim call.
	for range 5 {
		tr.Schedule()
		time.Sleep(5 * time.Millisecond)
	}

	select {
	case <-doneCh:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for debounced trim")
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("expected 1 debounced trim call, got %d", got)
	}

	// Scheduling immediately after a trim must honor minInterval.
	start := time.Now()
	tr.Schedule()
	select {
	case <-doneCh:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("timed out waiting for rate-limited second trim")
	}
	if elapsed := time.Since(start); elapsed < 50*time.Millisecond {
		t.Fatalf("second trim fired too early (%s); expected rate-limit >= ~80ms", elapsed)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("expected 2 total trim calls, got %d", got)
	}
}

func TestMemoryTrimmerCloseCancelsPending(t *testing.T) {
	var calls atomic.Int32
	tr := NewMemoryTrimmer(40*time.Millisecond, 0, func() {
		calls.Add(1)
	})

	tr.Schedule()
	tr.Close()
	tr.Schedule() // no-op after Close

	time.Sleep(80 * time.Millisecond)
	if got := calls.Load(); got != 0 {
		t.Fatalf("expected 0 trim calls after Close, got %d", got)
	}
}

func TestMemoryTrimmerConcurrentScheduleAndClose(t *testing.T) {
	var calls atomic.Int32
	tr := NewMemoryTrimmer(10*time.Millisecond, 10*time.Millisecond, func() {
		calls.Add(1)
	})

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				tr.Schedule()
				time.Sleep(time.Millisecond)
			}
		}()
	}
	wg.Wait()
	tr.Close()
}
