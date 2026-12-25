package session

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/creack/pty"
)

// Session owns a single claude PTY and the bytes flowing through it.
// One Session has one ring buffer, one optional attached writer
// (whoever's claimed it for delivery), and the underlying os.Process
// that gets killed when the session is closed.
//
// Lifecycle:
//
//	newSession → ALIVE (PTY pump running)
//	          → DEAD  (wait() saw exit; ring buffer still readable)
//
// Concurrency: a Session is touched by:
//   - exactly one PTY-output goroutine (writes ring + attached writer)
//   - at most one connection at a time (input writes, resize, attach/detach)
//   - the manager (for List/Close)
//
// The mu protects the attach state (writer, channel, dead flag). The
// ring buffer has its own mu. The PTY file is set-once at construction.

const (
	ReasonExit        = "exit"
	ReasonIdle        = "drain-idle"
	ReasonInterrupted = "drain-interrupted"
	ReasonKilled      = "drain-killed"
	ReasonReleased    = "released"
)

// TerminateGrace is how long a drain-closed session gets between SIGTERM and SIGKILL.
const TerminateGrace = 5 * time.Second

type Session struct {
	id   string
	cmd  *exec.Cmd
	ptmx *os.File

	ring *ringBuffer

	mu       sync.Mutex
	attached attachState
	dead     bool
	exitErr  error
	done     chan struct{}

	headless    bool
	shell       bool
	mark        string // end reason a drain action chose; applied at exit
	terminating bool
	endReason   string
	onEnd       func()

	script *scriptState // nil for a claude PTY session
}

type attachState struct {
	// writer receives output frames bound for this session's channel.
	// nil when no connection is attached. The writer is owned by the
	// connection goroutine — the session doesn't close it.
	writer ChannelWriter
	// channel id reserved by the active connection. Only meaningful
	// when writer != nil.
	channel uint32
}

// ChannelWriter is what an attached connection exposes to a session:
// "deliver this chunk of stdout bytes on my channel." A narrow
// interface so tests can stub it without spinning up sockets.
type ChannelWriter interface {
	WriteChannelData(channel uint32, body []byte) error
}

func newSession(id, command string, args []string, cols, rows uint16, ringBytes int, headless bool, dir string, shell bool) (*Session, error) {
	cmd := exec.Command(command, args...)
	cmd.Dir = dir
	// TERM for the TUI; CLAUDE_FLEET_BROKER_SESSION_ID so in-container hooks
	// can pair their claude session with the tab that owns this PTY (#207).
	// A shell omits it: a claude started inside it must not claim the shell tab.
	for _, kv := range cmd.Environ() {
		if !strings.HasPrefix(kv, "CLAUDE_FLEET_BROKER_SESSION_ID=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.Env = append(cmd.Env, "TERM=xterm-256color")
	if !shell {
		cmd.Env = append(cmd.Env, "CLAUDE_FLEET_BROKER_SESSION_ID="+id)
	}
	// Detach the child from the broker's controlling tty so signals
	// the broker receives don't propagate automatically.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	f, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		return nil, err
	}

	s := &Session{
		id:       id,
		cmd:      cmd,
		ptmx:     f,
		ring:     newRingBuffer(ringBytes),
		done:     make(chan struct{}),
		headless: headless,
	}
	go s.pump()
	return s, nil
}

// pump reads from the PTY forever, appending to the ring buffer and
// forwarding to any attached writer. Exits on PTY EOF (the child
// exited, or the PTY was closed).
func (s *Session) pump() {
	buf := make([]byte, 16*1024)
	for {
		n, err := s.ptmx.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			s.ring.Write(chunk)
			s.mu.Lock()
			w := s.attached.writer
			ch := s.attached.channel
			s.mu.Unlock()
			if w != nil {
				// Ignore write errors — they mean the host disconnected.
				// The session lives on; the next attach catches up via
				// the ring buffer.
				_ = w.WriteChannelData(ch, chunk)
			}
		}
		if err != nil {
			break
		}
	}
}

// wait blocks until claude exits, then marks the session dead. Called
// by the manager in a goroutine right after newSession returns.
func (s *Session) wait() {
	if s.script != nil {
		s.waitRootExit()
		s.signalGroup(syscall.SIGKILL)
	}
	err := s.cmd.Wait()
	if s.script != nil {
		s.finishScript()
	}
	s.mu.Lock()
	s.dead = true
	s.exitErr = err
	s.endReason = endReason(s.mark)
	close(s.done)
	onEnd := s.onEnd
	s.mu.Unlock()
	if onEnd != nil {
		onEnd()
	}
}

// Once the drain signalled a session, its exit code doesn't matter: claude -p
// exits 0 on SIGINT without a result (owner decision 1A).
func endReason(mark string) string {
	if mark == "" {
		return ReasonExit
	}
	return mark
}

// Done returns a channel closed when the session has ended.
func (s *Session) Done() <-chan struct{} { return s.done }

// ID returns the session id.
func (s *Session) ID() string { return s.id }

// Alive reports whether claude is still running.
func (s *Session) Alive() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.dead
}

// ExitError returns the wait() error after the session ends, or nil.
func (s *Session) ExitError() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.exitErr
}

// Attach claims the session for delivery on the given channel via w.
// Returns the ring buffer's current contents — the caller is expected
// to ship these as HISTORY frames before live OUTPUT begins.
// ErrEnded if the session has already exited; ErrAlreadyAttached if a
// live writer already holds the session (the caller must DETACH first).
func (s *Session) Attach(w ChannelWriter, channel uint32) ([]byte, error) {
	if s.script != nil {
		return nil, ErrScriptSession
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dead {
		return s.ring.ReplaySnapshot(), ErrEnded
	}
	if s.attached.writer != nil {
		// Already claimed by a live connection. Reject rather than stomp
		// the existing writer — otherwise the original connection silently
		// goes blind (its OUTPUT flows to the new writer) while still
		// believing it's attached (#64). The host's normal re-attach
		// DETACHes first, so it never trips this; only a second connection
		// (external probe, future second window) reaches here.
		return nil, ErrAlreadyAttached
	}
	s.attached = attachState{writer: w, channel: channel}
	return s.ring.ReplaySnapshot(), nil
}

// Detach drops the current writer if it's the one passed in. The
// owner check prevents a stale connection from clobbering a fresh
// attach. No-op otherwise.
func (s *Session) Detach(w ChannelWriter) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.attached.writer == w {
		s.attached = attachState{}
	}
}

// Input feeds bytes into the PTY's stdin. Returns the write error if
// the PTY is closed (session ended).
func (s *Session) Input(b []byte) error {
	if s.ptmx == nil {
		return ErrScriptSession
	}
	_, err := s.ptmx.Write(b)
	return err
}

// Resize forwards a window-size change to the PTY.
func (s *Session) Resize(cols, rows uint16) error {
	if s.ptmx == nil {
		return ErrScriptSession
	}
	return pty.Setsize(s.ptmx, &pty.Winsize{Cols: cols, Rows: rows})
}

// kill terminates the PTY (and thus claude). Safe to call multiple times.
func (s *Session) kill() {
	if s.ptmx != nil {
		_ = s.ptmx.Close()
	}
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
	}
}

// Pid returns the root pid of the session's claude process, or 0 when the
// process is gone or never started. Used for port→session attribution.
func (s *Session) Pid() int {
	if s.cmd != nil && s.cmd.Process != nil {
		return s.cmd.Process.Pid
	}
	return 0
}

func (s *Session) Headless() bool { return s.headless }

func (s *Session) IsShell() bool { return s.shell }

// EndReason is "" while the session is alive.
func (s *Session) EndReason() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.endReason
}

// Terminate sends SIGTERM to the process group and SIGKILL after grace. Only the first call acts.
// An interrupted or killed session keeps that reason.
func (s *Session) Terminate(reason string, grace time.Duration) {
	s.mu.Lock()
	if s.dead || s.terminating || s.exited() {
		s.mu.Unlock()
		return
	}
	s.terminating = true
	if s.mark == "" {
		s.mark = reason
	}
	s.mu.Unlock()
	s.signalGroup(syscall.SIGTERM)
	go func() {
		select {
		case <-s.done:
		case <-time.After(grace):
			s.killGroup()
		}
	}()
}

// Interrupt stops a busy turn: Esc to an interactive claude, SIGINT to a headless one's group.
// Either way the session is recorded as interrupted.
func (s *Session) Interrupt() {
	s.mu.Lock()
	if s.dead || s.exited() {
		s.mu.Unlock()
		return
	}
	if s.mark == "" {
		s.mark = ReasonInterrupted
	}
	s.mu.Unlock()
	if !s.headless {
		_, _ = s.ptmx.Write([]byte{0x1b})
		return
	}
	s.signalGroup(syscall.SIGINT)
}

func (s *Session) KillWith(reason string) {
	s.mu.Lock()
	if s.dead || s.exited() {
		s.mu.Unlock()
		return
	}
	s.mark = reason
	s.mu.Unlock()
	s.killGroup()
}

// killGroup also reaps claude's tool subprocesses, which kill alone would orphan.
func (s *Session) killGroup() {
	s.signalGroup(syscall.SIGKILL)
	s.kill()
}

// Setsid made the root pid the group leader; its pgid can only be reused after pid wraparound.
func (s *Session) signalGroup(sig syscall.Signal) {
	if pid := s.Pid(); pid > 0 {
		_ = syscall.Kill(-pid, sig)
	}
}

const pPID = 1

// exited reports whether claude has exited, reaped or not, without reaping it, so a
// run that just finished isn't marked as cut short (and re-run).
func (s *Session) exited() bool {
	pid := s.Pid()
	if pid <= 0 {
		return true
	}
	var info [128]byte // siginfo_t; si_signo (offset 0) stays 0 while the child runs
	_, _, e := syscall.Syscall6(syscall.SYS_WAITID, pPID, uintptr(pid), uintptr(unsafe.Pointer(&info[0])), syscall.WEXITED|syscall.WNOHANG|syscall.WNOWAIT, 0, 0)
	if e != 0 {
		return errors.Is(e, syscall.ECHILD)
	}
	return *(*int32)(unsafe.Pointer(&info[0])) != 0
}
