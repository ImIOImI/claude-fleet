package main

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ImIOImI/claude-fleet/broker/internal/portscan"
)

func script(t *testing.T, body string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "fake-shim")
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func lines(t *testing.T, path string) []string {
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Fields(string(b))
}

type logs struct {
	mu sync.Mutex
	l  []string
}

func (g *logs) logf(f string, a ...any) { g.mu.Lock(); g.l = append(g.l, f); g.mu.Unlock() }

func TestShimSupervisorOnlyWithGateway(t *testing.T) {
	if newShimSupervisor(envOf(nil), t.Logf) != nil {
		t.Fatal("supervisor without FLEET_SHIM_GATEWAY")
	}
	s := newShimSupervisor(envOf(map[string]string{"FLEET_SHIM_GATEWAY": "cf-gateway:7443"}), t.Logf)
	if s == nil || s.bin != "/usr/local/bin/fleet-shim" || s.minDelay != 250*time.Millisecond || s.maxDelay != 10*time.Second {
		t.Fatalf("supervisor = %+v", s)
	}
}

func TestShimSupervisorRestartsWithBackoff(t *testing.T) {
	starts := filepath.Join(t.TempDir(), "starts")
	g := &logs{}
	s := &shimSupervisor{bin: script(t, "echo x >> "+starts+"\nexit 1\n"), minDelay: 20 * time.Millisecond,
		maxDelay: 80 * time.Millisecond, healthy: time.Hour, stopWait: time.Second, logf: g.logf}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	s.Run(ctx)
	// 20+40+80+80+80… ms between starts: about 6 in 500 ms, never a tight loop.
	n := len(lines(t, starts))
	if n < 3 || n > 9 {
		t.Fatalf("%d starts in 500 ms", n)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.l) == 0 || !strings.HasPrefix(g.l[0], "fleet-shim exited") {
		t.Fatalf("logs %q", g.l)
	}
}

func TestShimSupervisorOneChildSIGTERMOnStopAndExcluded(t *testing.T) {
	dir := t.TempDir()
	starts, pidf, termf := filepath.Join(dir, "starts"), filepath.Join(dir, "pid"), filepath.Join(dir, "term")
	bin := script(t, "echo x >> "+starts+"\necho $$ > "+pidf+"\ntrap 'echo term > "+termf+"; exit 0' TERM\nwhile :; do sleep 0.05; done\n")
	s := &shimSupervisor{bin: bin, minDelay: 10 * time.Millisecond, maxDelay: 10 * time.Millisecond,
		healthy: time.Hour, stopWait: 2 * time.Second, logf: t.Logf}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for len(lines(t, pidf)) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	if n := len(lines(t, starts)); n != 1 {
		t.Fatalf("%d starts while the first still runs", n)
	}
	pid, err := strconv.Atoi(lines(t, pidf)[0])
	if err != nil {
		t.Fatal(err)
	}
	if !portscan.IsExcluded(pid) {
		t.Fatalf("pid %d not excluded from LISTPORTS/KILLPORT", pid)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run didn't return after stop")
	}
	if got := lines(t, termf); len(got) != 1 || got[0] != "term" {
		t.Fatalf("child didn't get SIGTERM: %q", got)
	}
	if portscan.IsExcluded(pid) {
		t.Fatal("pid still excluded after exit")
	}
}

func TestShimSupervisorKillsAChildIgnoringSIGTERM(t *testing.T) {
	bin := script(t, "trap '' TERM\nwhile :; do sleep 0.05; done\n")
	s := &shimSupervisor{bin: bin, minDelay: 10 * time.Millisecond, maxDelay: 10 * time.Millisecond,
		healthy: time.Hour, stopWait: 200 * time.Millisecond, logf: t.Logf}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(ctx); close(done) }()
	time.Sleep(200 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("Run didn't return")
	}
}
