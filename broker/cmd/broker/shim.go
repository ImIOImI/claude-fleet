package main

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/ImIOImI/claude-fleet/broker/internal/portscan"
)

const defaultShimBin = "/usr/local/bin/fleet-shim"

// shimSupervisor runs fleet-shim (shim/README.md) as the broker's child: one
// at a time, restarted with backoff, SIGTERM on stop. Its pid counts as the
// broker's own for LISTPORTS and KILLPORT.
type shimSupervisor struct {
	bin                string
	minDelay, maxDelay time.Duration
	// A run at least this long resets the backoff.
	healthy  time.Duration
	stopWait time.Duration
	logf     func(string, ...any)
}

// newShimSupervisor returns nil unless FLEET_SHIM_GATEWAY is set, so containers
// created without the link env never start the shim.
func newShimSupervisor(getenv func(string) string, logf func(string, ...any)) *shimSupervisor {
	if getenv("FLEET_SHIM_GATEWAY") == "" {
		return nil
	}
	bin := getenv("FLEET_SHIM_BIN")
	if bin == "" {
		bin = defaultShimBin
	}
	return &shimSupervisor{bin: bin, minDelay: 250 * time.Millisecond, maxDelay: 10 * time.Second,
		healthy: 10 * time.Second, stopWait: 2 * time.Second, logf: logf}
}

// Run returns once ctx is done and the child has exited.
func (s *shimSupervisor) Run(ctx context.Context) {
	delay := s.minDelay
	for {
		start := time.Now()
		cmd := exec.Command(s.bin)
		cmd.Stdout, cmd.Stderr = os.Stderr, os.Stderr
		err := cmd.Start()
		if err == nil {
			pid := cmd.Process.Pid
			portscan.Exclude(pid)
			done := make(chan error, 1)
			go func() { done <- cmd.Wait() }()
			select {
			case err = <-done:
			case <-ctx.Done():
				_ = cmd.Process.Signal(syscall.SIGTERM)
				select {
				case <-done:
				case <-time.After(s.stopWait):
					_ = cmd.Process.Kill()
					<-done
				}
				portscan.Unexclude(pid)
				return
			}
			portscan.Unexclude(pid)
			if time.Since(start) >= s.healthy {
				delay = s.minDelay
			}
		}
		s.logf("fleet-shim exited (%v); restarting in %s", err, delay)
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		delay = min(delay*2, s.maxDelay)
	}
}
