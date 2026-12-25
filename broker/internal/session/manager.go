// Package session owns the broker's session map: the set of live claude
// PTYs and the ring buffers fronting them. The server package routes
// frames in and out through Manager; this package knows nothing about
// the wire protocol, only about PTYs and bytes.
package session

import (
	"errors"
	"os"
	"sort"
	"sync"
	"time"
)

type ManagerConfig struct {
	ClaudeExec   string // executable to run for each session ("claude")
	RingBufBytes int    // per-session ring buffer size
	// OnChange runs after a session is created, ends or is closed.
	OnChange func()
	Script   ScriptConfig
	// ShellDir is a shell session's cwd ("/workspace"); the user's home when it is missing.
	ShellDir string
}

type Manager struct {
	cfg      ManagerConfig
	mu       sync.Mutex
	sessions map[string]*Session
}

func NewManager(cfg ManagerConfig) *Manager {
	if cfg.RingBufBytes <= 0 {
		cfg.RingBufBytes = 64 * 1024
	}
	if cfg.ClaudeExec == "" {
		cfg.ClaudeExec = "claude"
	}
	if cfg.ShellDir == "" {
		cfg.ShellDir = "/workspace"
	}
	cfg.Script = cfg.Script.withDefaults()
	return &Manager{cfg: cfg, sessions: map[string]*Session{}}
}

// Create spawns an interactive claude PTY under id; see CreateWith.
func (m *Manager) Create(id string, cols, rows uint16, args []string) (*Session, error) {
	return m.CreateWith(id, cols, rows, args, false)
}

// CreateWith spawns a claude PTY under id. ErrIDInUse if the id already
// has a session. The session lives until Close(id) or natural exit.
// args, when non-empty, are appended to the claude exec (e.g.
// ["--resume", "<uuid>"] to resume a prior session).
func (m *Manager) CreateWith(id string, cols, rows uint16, args []string, headless bool) (*Session, error) {
	return m.createPTY(id, m.cfg.ClaudeExec, args, cols, rows, headless, "", false)
}

// CreateShell spawns `$SHELL -l` (bash when unset) in a PTY under id, with the same lifecycle as a claude session.
func (m *Manager) CreateShell(id string, cols, rows uint16) (*Session, error) {
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "bash"
	}
	return m.createPTY(id, shell, []string{"-l"}, cols, rows, false, shellDir(m.cfg.ShellDir), true)
}

func shellDir(dir string) string {
	if fi, err := os.Stat(dir); err == nil && fi.IsDir() {
		return dir
	}
	if home, err := os.UserHomeDir(); err == nil {
		return home
	}
	return "/"
}

func (m *Manager) createPTY(id, command string, args []string, cols, rows uint16, headless bool, dir string, shell bool) (*Session, error) {
	m.mu.Lock()
	if _, ok := m.sessions[id]; ok {
		m.mu.Unlock()
		return nil, ErrIDInUse
	}
	s, err := newSession(id, command, args, cols, rows, m.cfg.RingBufBytes, headless, dir, shell)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	s.shell = shell
	s.onEnd = m.changed
	m.sessions[id] = s
	m.mu.Unlock()
	// Dead sessions stay in the map (LIST shows them, ATTACH answers "ended"); Close removes.
	go s.wait()
	m.changed()
	return s, nil
}

// CreateScript starts a script session (no PTY, always headless). An ended one is dropped after Script.Retention unless released.
func (m *Manager) CreateScript(id string, spec ScriptSpec) (*Session, error) {
	m.mu.Lock()
	if _, ok := m.sessions[id]; ok {
		m.mu.Unlock()
		return nil, ErrIDInUse
	}
	s, err := newScriptSession(id, spec, m.cfg.Script)
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	s.onEnd = m.changed
	m.sessions[id] = s
	m.mu.Unlock()
	go s.wait()
	go func() {
		<-s.Done()
		s.startRetention(m.cfg.Script.Retention, func() { m.removeIf(id, s) })
	}()
	m.changed()
	return s, nil
}

// ScriptResult reads a script session's outcome; release kills a live one and removes it.
func (m *Manager) ScriptResult(id string, release bool) (Result, error) {
	s := m.Get(id)
	if s == nil {
		return Result{}, ErrNotFound
	}
	if !s.IsScript() {
		return Result{}, ErrNotScript
	}
	if release && s.Alive() {
		s.KillWith(ReasonReleased)
		select {
		case <-s.Done():
		case <-time.After(TerminateGrace):
		}
	}
	r, _ := s.Result()
	if release {
		s.releaseScript()
		m.removeIf(id, s)
	}
	return r, nil
}

func (m *Manager) removeIf(id string, s *Session) {
	m.mu.Lock()
	removed := m.sessions[id] == s
	if removed {
		delete(m.sessions, id)
	}
	m.mu.Unlock()
	if removed {
		m.changed()
	}
}

func (m *Manager) changed() {
	if m.cfg.OnChange != nil {
		m.cfg.OnChange()
	}
}

// Get returns the session with the given id, or nil if not present.
func (m *Manager) Get(id string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[id]
}

// Close kills the session's PTY and drops it from the map. No-op if
// the id is unknown.
func (m *Manager) Close(id string) {
	m.mu.Lock()
	s := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if s != nil {
		s.kill()
	}
	m.changed()
}

// List returns a snapshot of every session id + alive flag.
func (m *Manager) List() []SessionInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]SessionInfo, 0, len(m.sessions))
	for id, s := range m.sessions {
		out = append(out, SessionInfo{ID: id, Alive: s.Alive(), Ended: s.EndReason(), Shell: s.shell})
	}
	return out
}

// RootPids maps each live claude session's PTY root pid → session id. LISTPORTS
// uses it to attribute a listening port to the session whose process tree
// spawned the server. Dead-but-listed sessions are excluded: their pid may
// already be reused by an unrelated process.
func (m *Manager) RootPids() map[int]string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[int]string, len(m.sessions))
	for id, s := range m.sessions {
		if !s.Alive() || s.IsScript() {
			continue
		}
		if pid := s.Pid(); pid > 0 {
			out[pid] = id
		}
	}
	return out
}

// CloseAll kills every session. Used at broker shutdown.
func (m *Manager) CloseAll() {
	m.mu.Lock()
	sessions := m.sessions
	m.sessions = map[string]*Session{}
	m.mu.Unlock()
	for _, s := range sessions {
		if s.IsScript() {
			s.killGroup()
		} else {
			s.kill()
		}
	}
}

type SessionInfo struct {
	ID    string
	Alive bool
	Ended string
	Shell bool
}

type Snap struct {
	ID       string
	Alive    bool
	Headless bool
	Script   bool
	Shell    bool
	Pid      int
	Ended    string
}

// Snapshot lists every session, dead ones included, sorted by id.
func (m *Manager) Snapshot() []Snap {
	m.mu.Lock()
	out := make([]Snap, 0, len(m.sessions))
	for id, s := range m.sessions {
		out = append(out, Snap{ID: id, Alive: s.Alive(), Headless: s.headless, Script: s.IsScript(), Shell: s.shell, Pid: s.Pid(), Ended: s.EndReason()})
	}
	m.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

func (m *Manager) Terminate(id, reason string) {
	if s := m.Get(id); s != nil {
		s.Terminate(reason, TerminateGrace)
	}
}

func (m *Manager) Interrupt(id string) {
	if s := m.Get(id); s != nil {
		s.Interrupt()
	}
}

// KillAllWait bounds how long KillAll waits for killed sessions to record their reason.
const KillAllWait = 2 * time.Second

// KillAll kills every live session with reason and keeps them listed (CloseAll drops them).
// It returns once each has recorded its end reason, or after KillAllWait.
func (m *Manager) KillAll(reason string) {
	m.mu.Lock()
	list := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.mu.Unlock()
	for _, s := range list {
		s.KillWith(reason)
	}
	t := time.NewTimer(KillAllWait)
	defer t.Stop()
	for _, s := range list {
		select {
		case <-s.Done():
		case <-t.C:
			return
		}
	}
}

var (
	ErrIDInUse         = errors.New("session: id already in use")
	ErrNotFound        = errors.New("session: not found")
	ErrEnded           = errors.New("session: already ended")
	ErrAlreadyAttached = errors.New("session: already attached")
)
