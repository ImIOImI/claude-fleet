package session

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	ScriptStdoutCap   = 512 << 10
	ScriptStderrCap   = 64 << 10
	ScriptRunMax      = 64 << 10
	ScriptEnvMaxKeys  = 64
	ScriptEnvMaxBytes = 256 << 10
	ScriptMinTimeout  = 5 * time.Second
	ScriptMaxTimeout  = 2 * time.Hour
	ScriptRetention   = time.Hour
	scriptWaitDelay   = 2 * time.Second
)

var (
	ErrScriptSession = errors.New("script session")
	ErrNotScript     = errors.New("not a script session")
	scriptEnvKey     = regexp.MustCompile(`^(FLEET|ARG)_[A-Z0-9_]+$`)
)

type ScriptSpec struct {
	Run, Exec string
	Env       map[string]string
	Dir       string
	TimeoutMs int64
}

type ScriptConfig struct {
	ExecPrefix string
	ExecOwner  int
	DirRoot    string
	Bash       string
	Retention  time.Duration
}

func DefaultScriptConfig() ScriptConfig {
	return ScriptConfig{ExecPrefix: "/opt/", DirRoot: "/workspace/", Bash: "/bin/bash", Retention: ScriptRetention}
}

func (c ScriptConfig) withDefaults() ScriptConfig {
	d := DefaultScriptConfig()
	if c.ExecPrefix == "" {
		c.ExecPrefix = d.ExecPrefix
	}
	if c.DirRoot == "" {
		c.DirRoot = d.DirRoot
	}
	if c.Bash == "" {
		c.Bash = d.Bash
	}
	if c.Retention == 0 {
		c.Retention = d.Retention
	}
	return c
}

type Result struct {
	Alive                            bool
	ExitCode                         int
	TimedOut                         bool
	Ended                            string
	Stdout, Stderr                   []byte
	StdoutTruncated, StderrTruncated bool
}

// capBuf keeps the head (stdout: the JSON-lines protocol reads from the top) or the tail (stderr: failures quote the end).
type capBuf struct {
	mu        sync.Mutex
	b         []byte
	max       int
	tail      bool
	truncated bool
}

func (c *capBuf) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.tail {
		c.b = append(c.b, p...)
		if len(c.b) > c.max {
			c.b = append([]byte(nil), c.b[len(c.b)-c.max:]...)
			c.truncated = true
		}
		return len(p), nil
	}
	if room := c.max - len(c.b); room < len(p) {
		if room > 0 {
			c.b = append(c.b, p[:room]...)
		}
		c.truncated = true
		return len(p), nil
	}
	c.b = append(c.b, p...)
	return len(p), nil
}

func (c *capBuf) snapshot() ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.b...), c.truncated
}

type scriptState struct {
	stdout, stderr *capBuf
	timer          *time.Timer
	timedOut       bool
	exitCode       int
}

func ValidateScriptSpec(sp ScriptSpec, cfg ScriptConfig) error {
	if (sp.Run == "") == (sp.Exec == "") {
		return errors.New("script: exactly one of run and exec")
	}
	if len(sp.Run) > ScriptRunMax || strings.ContainsRune(sp.Run, 0) {
		return fmt.Errorf("script: run must be at most %d bytes with no NUL", ScriptRunMax)
	}
	if len(sp.Env) > ScriptEnvMaxKeys {
		return fmt.Errorf("script: at most %d env keys", ScriptEnvMaxKeys)
	}
	total := 0
	for k, v := range sp.Env {
		if !scriptEnvKey.MatchString(k) || strings.ContainsRune(v, 0) {
			return fmt.Errorf("script: env key %q is not FLEET_* or ARG_*, or its value has a NUL", k)
		}
		total += len(k) + len(v) + 2
	}
	if total > ScriptEnvMaxBytes {
		return fmt.Errorf("script: env is over %d bytes", ScriptEnvMaxBytes)
	}
	if filepath.Clean(sp.Dir) != sp.Dir || !strings.HasPrefix(sp.Dir, cfg.DirRoot) {
		return fmt.Errorf("script: dir must be a clean path under %s", cfg.DirRoot)
	}
	if t := time.Duration(sp.TimeoutMs) * time.Millisecond; t < ScriptMinTimeout || t > ScriptMaxTimeout {
		return errors.New("script: timeoutMs must be between 5000 and 7200000")
	}
	return nil
}

func newScriptSession(id string, sp ScriptSpec, cfg ScriptConfig) (*Session, error) {
	if err := ValidateScriptSpec(sp, cfg); err != nil {
		return nil, err
	}
	var cmd *exec.Cmd
	if sp.Exec != "" {
		real, err := resolveExecPath(sp.Exec, cfg.ExecPrefix, cfg.ExecOwner)
		if err != nil {
			return nil, err
		}
		cmd = exec.Command(real)
	} else {
		cmd = exec.Command(cfg.Bash, "-c", sp.Run, "fleet-script")
	}
	if err := os.MkdirAll(sp.Dir, 0o700); err != nil {
		return nil, fmt.Errorf("script: dir: %w", err)
	}
	env := os.Environ()
	for k, v := range sp.Env {
		env = append(env, k+"="+v)
	}
	// Last wins in exec's dedup, so the request can't override these.
	env = append(env, "CLAUDE_FLEET_BROKER_SESSION_ID="+id, "FLEET_SCRATCH="+sp.Dir)
	st := &scriptState{stdout: &capBuf{max: ScriptStdoutCap}, stderr: &capBuf{max: ScriptStderrCap, tail: true}, exitCode: -1}
	cmd.Env, cmd.Dir, cmd.Stdout, cmd.Stderr = env, sp.Dir, st.stdout, st.stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.WaitDelay = scriptWaitDelay
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("script: start: %w", err)
	}
	s := &Session{id: id, cmd: cmd, ring: newRingBuffer(1), done: make(chan struct{}), headless: true, script: st}
	st.timer = time.AfterFunc(time.Duration(sp.TimeoutMs)*time.Millisecond, s.scriptTimeout)
	return s, nil
}

func (s *Session) IsScript() bool { return s.script != nil }

func (s *Session) scriptTimeout() {
	s.mu.Lock()
	if s.dead || s.exited() {
		s.mu.Unlock()
		return
	}
	s.script.timedOut = true
	s.mu.Unlock()
	s.signalGroup(syscall.SIGTERM)
	go func() {
		select {
		case <-s.done:
		case <-time.After(TerminateGrace):
			s.killGroup()
		}
	}()
}

// finishScript runs after Wait: leftovers in the group die with the script.
func (s *Session) finishScript() {
	s.script.timer.Stop()
	s.signalGroup(syscall.SIGKILL)
	code := -1
	if ps := s.cmd.ProcessState; ps != nil {
		if ws, ok := ps.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			code = 128 + int(ws.Signal())
		} else {
			code = ps.ExitCode()
		}
	}
	s.mu.Lock()
	s.script.exitCode = code
	s.mu.Unlock()
}

func (s *Session) Result() (Result, bool) {
	if s.script == nil {
		return Result{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r := Result{Alive: !s.dead, ExitCode: s.script.exitCode, TimedOut: s.script.timedOut, Ended: s.endReason}
	if s.dead {
		r.Stdout, r.StdoutTruncated = s.script.stdout.snapshot()
		r.Stderr, r.StderrTruncated = s.script.stderr.snapshot()
	}
	return r, true
}
