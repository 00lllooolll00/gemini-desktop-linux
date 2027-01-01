package tools

import (
	"runtime/debug"
	"sync"
	"time"
)

const (
	// DefaultMemoryTrimDelay is the quiet window after cleanup work before
	// returning unused Go heap spans to the OS.
	DefaultMemoryTrimDelay = 10 * time.Second
	// DefaultMemoryTrimMinInterval bounds how often FreeOSMemory runs under churn.
	DefaultMemoryTrimMinInterval = 30 * time.Second
)

// MemoryTrimmer debounces and rate-limits debug.FreeOSMemory() calls so bursty
// session/MCP/CUA teardowns return memory to the OS once activity settles without
// spinning a persistent background goroutine.
type MemoryTrimmer struct {
	delay       time.Duration
	minInterval time.Duration
	trimFn      func()
	nowFn       func() time.Time

	mu       sync.Mutex
	timer    *time.Timer
	lastTrim time.Time
	closed   bool
}

// NewMemoryTrimmer constructs a MemoryTrimmer. Zero delay/minInterval use defaults;
// a nil trimFn defaults to runtime/debug.FreeOSMemory.
func NewMemoryTrimmer(delay, minInterval time.Duration, trimFn func()) *MemoryTrimmer {
	if delay <= 0 {
		delay = DefaultMemoryTrimDelay
	}
	if minInterval < 0 {
		minInterval = 0
	}
	if trimFn == nil {
		trimFn = debug.FreeOSMemory
	}
	return &MemoryTrimmer{
		delay:       delay,
		minInterval: minInterval,
		trimFn:      trimFn,
		nowFn:       time.Now,
	}
}

// Schedule requests an idle memory trim after the configured debounce delay
// (respecting minInterval since the last trim).
func (t *MemoryTrimmer) Schedule() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	wait := t.delay
	if t.minInterval > 0 && !t.lastTrim.IsZero() {
		if rem := t.minInterval - t.nowFn().Sub(t.lastTrim); rem > wait {
			wait = rem
		}
	}
	if t.timer != nil {
		t.timer.Stop()
	}
	var timer *time.Timer
	timer = time.AfterFunc(wait, func() {
		t.mu.Lock()
		if t.closed || t.timer != timer {
			t.mu.Unlock()
			return
		}
		t.timer = nil
		t.lastTrim = t.nowFn()
		fn := t.trimFn
		t.mu.Unlock()
		if fn != nil {
			fn()
		}
	})
	t.timer = timer
}

// Close cancels any pending trim timer and prevents future trims.
func (t *MemoryTrimmer) Close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.closed = true
	if t.timer != nil {
		t.timer.Stop()
		t.timer = nil
	}
	t.mu.Unlock()
}
