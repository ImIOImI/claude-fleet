package session

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func scriptMgr(t *testing.T) (*Manager, string) {
	t.Helper()
	root, _ := filepath.EvalSymlinks(t.TempDir())
	m := NewManager(ManagerConfig{ClaudeExec: "/bin/cat", RingBufBytes: 1024, Script: ScriptConfig{DirRoot: root + "/", ExecPrefix: root + "/", ExecOwner: os.Getuid(), Retention: 200 * time.Millisecond}})
	t.Cleanup(m.CloseAll)
	return m, root
}

func runScript(t *testing.T, m *Manager, root, id, text string, timeoutMs int64) Result {
	t.Helper()
	return runSpec(t, m, id, ScriptSpec{Run: text, Env: map[string]string{"FLEET_RUN_ID": "r1"}, Dir: root + "/automations/a", TimeoutMs: timeoutMs})
}

func runSpec(t *testing.T, m *Manager, id string, sp ScriptSpec) Result {
	t.Helper()
	s, err := m.CreateScript(id, sp)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	select {
	case <-s.Done():
	case <-time.After(15 * time.Second):
		t.Fatal("script did not end")
	}
	r, err := m.ScriptResult(id, false)
	if err != nil {
		t.Fatalf("result: %v", err)
	}
	return r
}

func TestScriptRunsWithEnvDirAndSeparateStreams(t *testing.T) {
	m, root := scriptMgr(t)
	r := runScript(t, m, root, "s1", `echo "$FLEET_RUN_ID $PWD $FLEET_SCRATCH $CLAUDE_FLEET_BROKER_SESSION_ID $0"; read x; echo "stdin=$?"; echo oops >&2; exit 10`, 5000)
	want := "r1 " + root + "/automations/a " + root + "/automations/a s1 fleet-script\nstdin=1\n"
	if r.Alive || r.ExitCode != 10 || string(r.Stdout) != want || string(r.Stderr) != "oops\n" || r.TimedOut || r.Ended != ReasonExit {
		t.Fatalf("result: %+v stdout=%q stderr=%q", r, r.Stdout, r.Stderr)
	}
	if fi, err := os.Stat(root + "/automations/a"); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("dir: %v %v", fi, err)
	}
}

func TestScriptEnvIsTheAllowlist(t *testing.T) {
	m, root := scriptMgr(t)
	env := map[string]string{"ARG_X_1": "a"}
	for _, k := range []string{"FLEET_RUN_ID", "FLEET_AUTOMATION", "FLEET_ARGS", "FLEET_STATE", "FLEET_TRIGGER"} {
		env[k] = k
	}
	r := runSpec(t, m, "sc", ScriptSpec{Run: `echo "$FLEET_SCRATCH $FLEET_TRIGGER $ARG_X_1"`, Env: env, Dir: root + "/automations/a", TimeoutMs: 5000})
	if string(r.Stdout) != root+"/automations/a FLEET_TRIGGER a\n" {
		t.Fatalf("env %q", r.Stdout)
	}
	for _, k := range []string{"FLEET_SCRATCH", "FLEET_HOST_CRED_ADDR", "FLEET_HOST_MCP_ADDR", "FLEET_GH_REAL", "FLEET_RUN_IDX"} {
		err := ValidateScriptSpec(ScriptSpec{Run: "true", Env: map[string]string{k: "x"}, Dir: root + "/automations/a", TimeoutMs: 5000}, m.cfg.Script)
		if err == nil || err.Error() != fmt.Sprintf("script: env key %q is reserved", k) {
			t.Errorf("%s: %v", k, err)
		}
	}
}

// A session can write $HOME, so a PATH from the broker's env must not reach the script.
func TestScriptGetsTheFixedPath(t *testing.T) {
	t.Setenv("PATH", "/home/fleet/bin:"+os.Getenv("PATH"))
	m, root := scriptMgr(t)
	r := runScript(t, m, root, "sp", `echo "$PATH"; env | grep -c '^PATH='`, 5000)
	if want := ScriptPath + "\n1\n"; string(r.Stdout) != want {
		t.Fatalf("PATH %q, want %q", r.Stdout, want)
	}
	if ScriptPath != "/usr/local/lib/fleet-host/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" {
		t.Fatalf("ScriptPath %q", ScriptPath)
	}
}

func TestSnapshotMarksScriptSessions(t *testing.T) {
	m, root := scriptMgr(t)
	if _, err := m.CreateScript("sn", ScriptSpec{Run: "sleep 5", Dir: root + "/automations/a", TimeoutMs: 5000}); err != nil {
		t.Fatal(err)
	}
	for _, x := range m.Snapshot() {
		if x.ID == "sn" && (!x.Script || !x.Headless) {
			t.Fatalf("snap %+v", x)
		}
	}
}

// A ms value whose nanosecond product wraps into the allowed range is still refused.
func TestScriptTimeoutOverflowIsRefused(t *testing.T) {
	m, root := scriptMgr(t)
	if err := ValidateScriptSpec(ScriptSpec{Run: "true", Dir: root + "/automations/a", TimeoutMs: 18446744133710}, m.cfg.Script); err == nil {
		t.Fatal("overflowing timeoutMs accepted")
	}
}

func TestScriptConfigPrefixesAreNormalized(t *testing.T) {
	c := ScriptConfig{DirRoot: "/workspace", ExecPrefix: "/opt//x/../"}.withDefaults()
	if c.DirRoot != "/workspace/" || c.ExecPrefix != "/opt/" {
		t.Fatalf("normalized %+v", c)
	}
	if err := ValidateScriptSpec(ScriptSpec{Run: "true", Dir: "/workspacefoo/a", TimeoutMs: 5000}, c); err == nil {
		t.Fatal("sibling of the root accepted")
	}
	if c := (ScriptConfig{DirRoot: "/"}).withDefaults(); c.DirRoot != "/" {
		t.Fatalf("root %q", c.DirRoot)
	}
}

func TestScriptExecRunsTheCheckedFile(t *testing.T) {
	m, root := scriptMgr(t)
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(root+"/job.sh", []byte("#!/bin/sh\necho \"exec $# $FLEET_RUN_ID\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	r := runSpec(t, m, "e1", ScriptSpec{Exec: root + "/job.sh", Env: map[string]string{"FLEET_RUN_ID": "r9"}, Dir: root + "/automations/a", TimeoutMs: 5000})
	if r.ExitCode != 0 || string(r.Stdout) != "exec 0 r9\n" {
		t.Fatalf("exec: %+v %q", r, r.Stdout)
	}
}

func TestScriptCapsOutput(t *testing.T) {
	m, root := scriptMgr(t)
	r := runScript(t, m, root, "s2", `head -c 600000 /dev/zero | tr '\0' a; head -c 70000 /dev/zero | tr '\0' b >&2; printf END >&2`, 10000)
	if len(r.Stdout) != ScriptStdoutCap || !r.StdoutTruncated || len(r.Stderr) != ScriptStderrCap || !r.StderrTruncated || !strings.HasSuffix(string(r.Stderr), "END") {
		t.Fatalf("caps: out=%d %v err=%d %v", len(r.Stdout), r.StdoutTruncated, len(r.Stderr), r.StderrTruncated)
	}
	if ScriptStdoutCap != 512<<10 || ScriptStderrCap != 64<<10 {
		t.Fatalf("caps %d %d", ScriptStdoutCap, ScriptStderrCap)
	}
}

func TestCapBufBoundaries(t *testing.T) {
	for _, tail := range []bool{false, true} {
		c := &capBuf{max: 4, tail: tail}
		_, _ = c.Write([]byte("ab"))
		_, _ = c.Write([]byte("cd"))
		if b, tr := c.snapshot(); string(b) != "abcd" || tr {
			t.Fatalf("tail=%v exact fit: %q %v", tail, b, tr)
		}
		n, _ := c.Write([]byte("ef"))
		b, tr := c.snapshot()
		want := "abcd"
		if tail {
			want = "cdef"
		}
		if n != 2 || string(b) != want || !tr {
			t.Fatalf("tail=%v over: n=%d %q %v", tail, n, b, tr)
		}
	}
	c := &capBuf{max: 4}
	_, _ = c.Write([]byte("abc"))
	_, _ = c.Write([]byte("def"))
	if b, tr := c.snapshot(); string(b) != "abcd" || !tr {
		t.Fatalf("partial head: %q %v", b, tr)
	}
	b, _ := c.snapshot()
	b[0] = 'X'
	if again, _ := c.snapshot(); again[0] != 'a' {
		t.Fatal("snapshot aliases the buffer")
	}
}

// TERM goes to the whole group (the subshell ends, the root ignores it), then KILL at the grace; a leftover holding stdout must not add WaitDelay.
func TestScriptDeadlineKillsTheGroup(t *testing.T) {
	m, root := scriptMgr(t)
	pidFile := root + "/bg.pid"
	start := time.Now()
	r := runScript(t, m, root, "s3", `trap '' TERM; (trap - TERM; sleep 60); echo after-term >&2; sleep 60 & echo $! > `+pidFile+`; sleep 60`, 5000)
	if el := time.Since(start); !r.TimedOut || r.ExitCode != 128+int(syscall.SIGKILL) || el < 9500*time.Millisecond || el > 11500*time.Millisecond {
		t.Fatalf("deadline: %+v after %v", r, el)
	}
	if !strings.HasSuffix(string(r.Stderr), "after-term\n") {
		t.Fatalf("TERM did not reach the group: %q", r.Stderr)
	}
	assertDead(t, pidFile)
}

func TestScriptTimeoutAfterExitIsIgnored(t *testing.T) {
	m, root := scriptMgr(t)
	runScript(t, m, root, "s3d", `exit 0`, 5000)
	m.Get("s3d").scriptTimeout()
	if r, _ := m.ScriptResult("s3d", false); r.TimedOut {
		t.Fatalf("timed out after exit: %+v", r)
	}
}

func TestScriptDeadlineTermEndsAScriptThatHonoursIt(t *testing.T) {
	m, root := scriptMgr(t)
	start := time.Now()
	r := runScript(t, m, root, "s3b", `sleep 60`, 5000)
	if el := time.Since(start); !r.TimedOut || r.ExitCode != 128+int(syscall.SIGTERM) || el > 8*time.Second {
		t.Fatalf("term: %+v after %v", r, el)
	}
}

func TestScriptNotTimedOutWhenItFinishes(t *testing.T) {
	m, root := scriptMgr(t)
	r := runScript(t, m, root, "s3c", `exit 0`, 5000)
	time.Sleep(5500 * time.Millisecond)
	if r2, _ := m.ScriptResult("s3c", false); r.TimedOut || r2.TimedOut {
		t.Fatalf("timed out after finishing: %+v", r2)
	}
}

func assertDead(t *testing.T, pidFile string) {
	t.Helper()
	b, _ := os.ReadFile(pidFile)
	var pid int
	if _, err := fmt.Sscan(strings.TrimSpace(string(b)), &pid); err != nil {
		t.Fatal(err)
	}
	if !waitUntil(func() bool { return syscall.Kill(pid, 0) != nil }) {
		t.Fatalf("background pid %d survived", pid)
	}
}

func TestScriptLeftoversAreKilledAtExit(t *testing.T) {
	m, root := scriptMgr(t)
	pidFile := root + "/bg.pid"
	r := runScript(t, m, root, "s4", `sleep 60 >/dev/null 2>&1 & echo $! > `+pidFile+`; exit 0`, 5000)
	if r.ExitCode != 0 {
		t.Fatalf("exit: %+v", r)
	}
	assertDead(t, pidFile)
}

// The group dies as soon as the root exits, before the pipes drain: a leftover's later output is never captured.
func TestScriptLeftoverHoldingStdoutDoesNotHangIt(t *testing.T) {
	m, root := scriptMgr(t)
	start := time.Now()
	r := runScript(t, m, root, "s5", `echo hi; (sleep 0.5; echo late; sleep 60) & exit 0`, 30000)
	if r.ExitCode != 0 || string(r.Stdout) != "hi\n" || time.Since(start) > 1500*time.Millisecond {
		t.Fatalf("leftover: %+v stdout=%q after %v", r, r.Stdout, time.Since(start))
	}
}

func TestScriptValidationAndRefusals(t *testing.T) {
	m, root := scriptMgr(t)
	dir := root + "/automations/a"
	bigEnv := map[string]string{}
	for i := 0; i < 4; i++ {
		bigEnv[fmt.Sprintf("ARG_X%d", i)] = strings.Repeat("v", 70<<10)
	}
	manyEnv := map[string]string{}
	for i := 0; i <= ScriptEnvMaxKeys; i++ {
		manyEnv[fmt.Sprintf("ARG_K%d", i)] = "v"
	}
	cases := map[string]ScriptSpec{
		"both":         {Run: "x", Exec: root + "/x", Dir: dir, TimeoutMs: 5000},
		"neither":      {Dir: dir, TimeoutMs: 5000},
		"run too long": {Run: strings.Repeat("x", ScriptRunMax+1), Dir: dir, TimeoutMs: 5000},
		"run NUL":      {Run: "echo\x00", Dir: dir, TimeoutMs: 5000},
		"env key":      {Run: "x", Env: map[string]string{"PATH": "/tmp"}, Dir: dir, TimeoutMs: 5000},
		"env lower":    {Run: "x", Env: map[string]string{"FLEET_a": "x"}, Dir: dir, TimeoutMs: 5000},
		"env bare":     {Run: "x", Env: map[string]string{"FLEET_": "x"}, Dir: dir, TimeoutMs: 5000},
		"env suffix":   {Run: "x", Env: map[string]string{"FLEET_A\nPATH": "x"}, Dir: dir, TimeoutMs: 5000},
		"env NUL":      {Run: "x", Env: map[string]string{"FLEET_A": "a\x00b"}, Dir: dir, TimeoutMs: 5000},
		"env bytes":    {Run: "x", Env: bigEnv, Dir: dir, TimeoutMs: 5000},
		"env keys":     {Run: "x", Env: manyEnv, Dir: dir, TimeoutMs: 5000},
		"dir outside":  {Run: "x", Dir: "/tmp/x", TimeoutMs: 5000},
		"dir unclean":  {Run: "x", Dir: root + "/automations/../../x", TimeoutMs: 5000},
		"dir relative": {Run: "x", Dir: "automations/a", TimeoutMs: 5000},
		"timeout low":  {Run: "x", Dir: dir, TimeoutMs: 4999},
		"timeout high": {Run: "x", Dir: dir, TimeoutMs: 7200001},
		"exec check":   {Exec: "/bin/sh", Dir: dir, TimeoutMs: 5000},
	}
	for name, sp := range cases {
		if _, err := m.CreateScript("v-"+name, sp); err == nil || !strings.HasPrefix(err.Error(), "script: ") {
			t.Errorf("%s: want script: error, got %v", name, err)
		}
	}
	// Refused by validation itself, not later by exec or Start.
	for name, want := range map[string]string{"both": "exactly one", "run NUL": "no NUL", "env NUL": "has a NUL"} {
		if err := ValidateScriptSpec(cases[name], m.cfg.Script); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: want %q, got %v", name, want, err)
		}
	}
	okEnv := map[string]string{}
	for i := 0; i < ScriptEnvMaxKeys; i++ {
		okEnv[fmt.Sprintf("ARG_K%d", i)] = "v"
	}
	for name, sp := range map[string]ScriptSpec{
		"min timeout": {Run: "true", Dir: dir, TimeoutMs: 5000},
		"max timeout": {Run: "true", Dir: dir, TimeoutMs: 7200000},
		"max run":     {Run: strings.Repeat(":", ScriptRunMax), Dir: dir, TimeoutMs: 5000},
		"max keys":    {Run: "true", Env: okEnv, Dir: dir, TimeoutMs: 5000},
	} {
		if err := ValidateScriptSpec(sp, m.cfg.Script); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	if len(m.List()) != 0 {
		t.Fatalf("refused specs left sessions: %+v", m.List())
	}
	s, _ := m.CreateScript("v-ok", ScriptSpec{Run: "sleep 5", Dir: dir, TimeoutMs: 6000})
	if _, err := s.Attach(&captureWriter{}, 1); err != ErrScriptSession {
		t.Fatalf("attach: %v", err)
	}
	if err := s.Input([]byte("x")); err != ErrScriptSession {
		t.Fatalf("input: %v", err)
	}
	if err := s.Resize(80, 24); err != ErrScriptSession {
		t.Fatalf("resize: %v", err)
	}
	if !s.Headless() || !s.IsScript() {
		t.Fatal("script sessions are headless")
	}
	if _, err := m.CreateScript("v-ok", ScriptSpec{Run: "true", Dir: dir, TimeoutMs: 5000}); err != ErrIDInUse {
		t.Fatalf("dup id: %v", err)
	}
}

func TestScriptResultHidesStreamsWhileAlive(t *testing.T) {
	m, root := scriptMgr(t)
	if _, err := m.CreateScript("a1", ScriptSpec{Run: "echo early; sleep 30", Dir: root + "/automations/a", TimeoutMs: 60000}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	r, err := m.ScriptResult("a1", false)
	if err != nil || !r.Alive || r.Stdout != nil || r.ExitCode != -1 {
		t.Fatalf("alive: %+v %v", r, err)
	}
}

func TestScriptReleaseAndRetention(t *testing.T) {
	m, root := scriptMgr(t)
	pidFile := root + "/bg.pid"
	s, err := m.CreateScript("r1", ScriptSpec{Run: "sleep 30 & echo $! > " + pidFile + "; wait", Dir: root + "/automations/a", TimeoutMs: 60000})
	if err != nil {
		t.Fatal(err)
	}
	if !waitUntil(func() bool { b, _ := os.ReadFile(pidFile); return len(b) > 0 }) {
		t.Fatal("no pid")
	}
	start := time.Now()
	r, err := m.ScriptResult("r1", true)
	if err != nil || r.Alive || s.Alive() || r.Ended != ReasonReleased || time.Since(start) > time.Second {
		t.Fatalf("release: %+v %v after %v", r, err, time.Since(start))
	}
	assertDead(t, pidFile)
	if m.Get("r1") != nil {
		t.Fatal("released session still listed")
	}
	if _, err := m.ScriptResult("r1", false); err != ErrNotFound {
		t.Fatalf("released: %v", err)
	}
	runScript(t, m, root, "r2", "true", 5000)
	if m.Get("r2") == nil {
		t.Fatal("ended script removed before retention")
	}
	if !waitUntil(func() bool { return m.Get("r2") == nil }) {
		t.Fatal("ended script not removed after retention")
	}
	if _, err := m.CreateWith("pty", 80, 24, nil, false); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ScriptResult("pty", false); err != ErrNotScript {
		t.Fatalf("pty: %v", err)
	}
	if _, err := m.ScriptResult("pty", true); err != ErrNotScript || m.Get("pty") == nil {
		t.Fatalf("release of a pty session: %v", err)
	}
}

func TestScriptRetentionDefaultIsAnHour(t *testing.T) {
	if d := (ScriptConfig{}).withDefaults(); d.Retention != time.Hour || d.ExecPrefix != "/opt/" || d.DirRoot != "/workspace/" || d.Bash != "/bin/bash" || d.ExecOwner != 0 {
		t.Fatalf("defaults %+v", d)
	}
}

func TestScriptInterruptMarksIt(t *testing.T) {
	m, root := scriptMgr(t)
	s, _ := m.CreateScript("i1", ScriptSpec{Run: "sleep 30", Dir: root + "/automations/a", TimeoutMs: 60000})
	time.Sleep(100 * time.Millisecond)
	m.Interrupt("i1")
	<-s.Done()
	if s.EndReason() != ReasonInterrupted {
		t.Fatalf("reason %q", s.EndReason())
	}
}

func TestScriptSessionHasNoPTY(t *testing.T) {
	m, root := scriptMgr(t)
	r := runScript(t, m, root, "t1", `[ -t 0 ] || [ -t 1 ] || [ -t 2 ] && echo tty; ( : </dev/tty ) 2>/dev/null && echo ctty; echo done`, 5000)
	if !bytes.Equal(r.Stdout, []byte("done\n")) {
		t.Fatalf("script saw a terminal: %q", r.Stdout)
	}
}

func TestCloseAllKillsScriptGroups(t *testing.T) {
	m, root := scriptMgr(t)
	pidFile := root + "/bg.pid"
	s, _ := m.CreateScript("c1", ScriptSpec{Run: "sleep 30 & echo $! > " + pidFile + "; wait", Dir: root + "/automations/a", TimeoutMs: 60000})
	if !waitUntil(func() bool { b, _ := os.ReadFile(pidFile); return len(b) > 0 }) {
		t.Fatal("no pid")
	}
	m.CloseAll()
	select {
	case <-s.Done():
	case <-time.After(time.Second):
		t.Fatal("closed script still waiting on its group")
	}
	assertDead(t, pidFile)
}

func TestRetentionNeverDropsAReusedID(t *testing.T) {
	m, root := scriptMgr(t)
	runScript(t, m, root, "re", "true", 5000)
	if _, err := m.ScriptResult("re", true); err != nil {
		t.Fatal(err)
	}
	if _, err := m.CreateScript("re", ScriptSpec{Run: "sleep 5", Dir: root + "/automations/a", TimeoutMs: 6000}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(400 * time.Millisecond)
	if m.Get("re") == nil {
		t.Fatal("the first session's retention removed its successor")
	}
}

func TestReleaseDropsRetentionAndBuffers(t *testing.T) {
	m, root := scriptMgr(t)
	runScript(t, m, root, "rb", "echo out", 5000)
	s := m.Get("rb")
	if !waitUntil(func() bool { s.mu.Lock(); defer s.mu.Unlock(); return s.script.retention != nil }) {
		t.Fatal("no retention timer once ended")
	}
	if _, err := m.ScriptResult("rb", true); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	ret, out := s.script.retention, s.script.stdout.b
	s.mu.Unlock()
	if ret != nil || out != nil {
		t.Fatalf("released session keeps retention=%v stdout=%q", ret, out)
	}

	live, _ := m.CreateScript("rl", ScriptSpec{Run: "sleep 30", Dir: root + "/automations/a", TimeoutMs: 60000})
	if _, err := m.ScriptResult("rl", true); err != nil {
		t.Fatal(err)
	}
	<-live.Done()
	time.Sleep(50 * time.Millisecond)
	live.mu.Lock()
	defer live.mu.Unlock()
	if live.script.retention != nil {
		t.Fatal("retention started after release")
	}
}

func TestRootPidsExcludeScripts(t *testing.T) {
	m, root := scriptMgr(t)
	s, err := m.CreateScript("rp", ScriptSpec{Run: "sleep 30", Dir: root + "/automations/a", TimeoutMs: 60000})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := m.RootPids()[s.Pid()]; ok {
		t.Fatal("script session in RootPids")
	}
}
