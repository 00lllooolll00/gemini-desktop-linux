package main

import (
	"os"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

const (
	defaultMaxProcs    = 2
	defaultGCPercent   = 35
	defaultMemoryLimit = 24 << 20 // 24 MiB
	maxFallbackScanFD  = 65536
)

type runtimeTuningConfig struct {
	lookupEnv      func(string) (string, bool)
	numCPU         func() int
	setMaxProcs    func(int) int
	setGCPercent   func(int) int
	setMemoryLimit func(int64) int64
}

type runtimeTuningResult struct {
	appliedMaxProcs    bool
	maxProcs           int
	appliedGCPercent   bool
	gcPercent          int
	appliedMemoryLimit bool
	memoryLimit        int64
}

func envExplicitlySet(lookup func(string) (string, bool), key string) bool {
	if lookup == nil {
		return false
	}
	v, ok := lookup(key)
	return ok && strings.TrimSpace(v) != ""
}

// applyRuntimeDefaults configures low-footprint Go runtime defaults for the
// connector daemon without overriding explicit GOMAXPROCS, GOGC, or GOMEMLIMIT.
func applyRuntimeDefaults() runtimeTuningResult {
	return applyRuntimeDefaultsWith(runtimeTuningConfig{
		lookupEnv:      os.LookupEnv,
		numCPU:         runtime.NumCPU,
		setMaxProcs:    runtime.GOMAXPROCS,
		setGCPercent:   debug.SetGCPercent,
		setMemoryLimit: debug.SetMemoryLimit,
	})
}

func applyRuntimeDefaultsWith(cfg runtimeTuningConfig) runtimeTuningResult {
	var res runtimeTuningResult

	if !envExplicitlySet(cfg.lookupEnv, "GOMAXPROCS") && cfg.setMaxProcs != nil {
		procs := defaultMaxProcs
		if cfg.numCPU != nil {
			if n := cfg.numCPU(); n > 0 && n < procs {
				procs = n
			}
		}
		if procs < 1 {
			procs = 1
		}
		cfg.setMaxProcs(procs)
		res.appliedMaxProcs = true
		res.maxProcs = procs
	}

	if !envExplicitlySet(cfg.lookupEnv, "GOGC") && cfg.setGCPercent != nil {
		cfg.setGCPercent(defaultGCPercent)
		res.appliedGCPercent = true
		res.gcPercent = defaultGCPercent
	}

	if !envExplicitlySet(cfg.lookupEnv, "GOMEMLIMIT") && cfg.setMemoryLimit != nil {
		cfg.setMemoryLimit(defaultMemoryLimit)
		res.appliedMemoryLimit = true
		res.memoryLimit = defaultMemoryLimit
	}

	return res
}

// closeInheritedFDs defensively closes non-standard file descriptors (fd >= minFD)
// inherited from a parent process without FD_CLOEXEC, while preserving stdio (0..2)
// and any FDs opened by the Go runtime itself (which always carry FD_CLOEXEC).
func closeInheritedFDs(minFD int) int {
	if minFD < 3 {
		minFD = 3
	}
	if dir, err := os.Open("/proc/self/fd"); err == nil {
		dirFD := int(dir.Fd())
		names, readErr := dir.Readdirnames(-1)
		_ = dir.Close()
		if readErr == nil {
			closed := 0
			for _, name := range names {
				fd, convErr := strconv.Atoi(name)
				if convErr != nil || fd < minFD || fd == dirFD {
					continue
				}
				if closeIfInheritedFD(fd) {
					closed++
				}
			}
			return closed
		}
	}

	maxFD := fallbackMaxScanFD()
	closed := 0
	for fd := minFD; fd < maxFD; fd++ {
		if closeIfInheritedFD(fd) {
			closed++
		}
	}
	return closed
}

func closeIfInheritedFD(fd int) bool {
	flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	if err != nil {
		return false
	}
	// Any FD that survived execve from a parent process lacks FD_CLOEXEC.
	// FDs created by this process's Go runtime/stdlib always set FD_CLOEXEC.
	if flags&unix.FD_CLOEXEC != 0 {
		return false
	}
	return unix.Close(fd) == nil
}

func fallbackMaxScanFD() int {
	var rl unix.Rlimit
	if err := unix.Getrlimit(unix.RLIMIT_NOFILE, &rl); err == nil && rl.Cur > 0 {
		if rl.Cur > maxFallbackScanFD {
			return maxFallbackScanFD
		}
		return int(rl.Cur)
	}
	return 4096
}
