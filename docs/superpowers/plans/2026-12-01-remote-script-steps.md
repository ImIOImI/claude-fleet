# Script steps on remote hosts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A host-config automation on a remote host runs script steps in the hosted workspace's container (uid 1000, container env, desktop output contract). The script is either an image-baked `/opt/…` executable or a file from a pinned loadout that the host fetched itself. Its todos and notifies reach the owner's desktop inbox.

**Architecture:**
- **Broker.** It gains a script mode for `CREATE`: no PTY, separate capped pipes, its own process group, a deadline, and kill-on-exit. It also gains a `RESULT` frame and `STATE.features: ["script"]`.
- **fleet-host validation.** A remote step names `path: /opt/…` or `loadout: <id>@<version>` + `file:`. The validator accepts these forms only in a remote context, and `remoteHostRefusals` refuses inline `run`, `runIn: host` and `secrets`.
- **Loadout scripts.** fleet-host resolves loadout scripts with its own App token (tag → commit on the default branch → tarball in memory → version check), cached per process.
- **Dispatch.** `hostScriptExec.ts` dispatches over the broker as a headless `auto-<runId>-<stepId>` session, so the drain and its one re-run apply unchanged. The host runtime gains `emitNotify`.
- **Desktop.** Remote reads, remote drafts and the remote detail pane accept and show the new forms.

**Tech Stack:** Go 1.22 (broker, `os/exec` `WaitDelay`), TypeScript on Node 22 (fleet-host bundle, Electron main/renderer), vitest, `go test -race`.

**Spec:** `docs/superpowers/specs/2026-12-01-remote-script-steps-design.md` (owner decision 2026-12-01: option B; decisions D178–D186).

## Global Constraints

Every task's requirements include this section.

**Binding design (owner-approved option B)**
- **What may run on a remote host:** `script.path` matching `^/opt/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$` (no `.`/`..` segment, ≤ 200 chars), or `script.loadout` `<id>@<version>` (id `^[a-z0-9][a-z0-9-]{0,62}$`, version the D162 semver) with `script.file`, which is loadout-relative: segments `[A-Za-z0-9._-]+`, no `.`/`..`/empty segment, ≤ 200 chars.
- **Refused on a remote host:**
  - inline `run`, with exactly `steps[i].script.run: inline scripts are not available on a remote host; use path: /opt/… or loadout: <id>@<version> with file:`;
  - `runIn: host`, with exactly `steps[i].script.runIn: runIn: host is not available on a remote host`;
  - `secrets`, with exactly `steps[i].script.secrets: secrets are not available on a remote host`.
- **Desktop forms.** `path` and `loadout` are accepted only when `ResolveCtx.remote` is true. Otherwise the error is `steps[i].script.<path|loadout>: only in a remote host's config`.
- **Stored definitions** stay in the config's unresolved form.
- **`runIn`** omitted, `$self`, or the hosted id or name all mean the hosted workspace. The host container never runs scripts.
- **Loadout scripts:**
  - `FLEET_LOADOUTS_REPO` and `FLEET_LOADOUTS_API` come from fleet-host's env (defaults `SumerSports/claude-fleet-loadouts`, `https://api.github.com`).
  - The token is minted in-process with `{ owner, repositories: [repo], permissions: { contents: 'read' } }`.
  - Resolution: tag `<id>/v<version>` → commit on the default branch → tarball ≤ 25 MiB, read in memory.
  - `loadout.md` `version` must equal the pin. The file must be a regular file of ≤ 20 000 bytes (`MAX_SCRIPT_CHARS`), valid UTF-8, with no NUL.
  - The cache is keyed by `(owner/repo, loadout, file)` for the process lifetime. In-flight lookups are shared, and failures are not cached.
- **Broker script spec:**
  - exactly one of `run` (≤ 64 KiB, no NUL) and `exec`;
  - `env` keys `^(FLEET|ARG)_[A-Z0-9_]+$`, ≤ 64 keys, ≤ 256 KiB total, no NUL;
  - `dir` clean and absolute under the script root (`/workspace/`);
  - `timeoutMs` from 5 000 to 7 200 000.
  - Refusals answer `CREATED {ok:false, error:"script: …"}`.
- **Broker script process:**
  - `run` → `/bin/bash -c <run> fleet-script`; `exec` → the path, no arguments, only after the exec check (D180).
  - cwd `dir` (created 0700); stdin `/dev/null`; `Setsid`.
  - env = broker env + `CLAUDE_FLEET_BROKER_SESSION_ID` + `FLEET_SCRATCH=<dir>` + `env`.
  - stdout keeps its first 512 KiB and stderr its last 64 KiB, each with a truncated flag.
  - Deadline: SIGTERM to the group, then SIGKILL after 5 s, `timedOut`.
  - On root exit: SIGKILL the group, `WaitDelay` 2 s, exit code (128+n if signalled).
  - Always headless. ATTACH, INPUT and RESIZE are refused (`script session`). Removed 1 h after it ends unless released.
- **`RESULT` 0x1f / `RESULTED` 0x20:**
  - request `{id, release?}`; reply `{id, ok, error?, alive, exitCode, timedOut?, ended?, stdout, stderr, stdoutTruncated?, stderrTruncated?}`;
  - stdout and stderr are base64 (Go `[]byte`) and present only once ended;
  - `release` kills a live group and removes the session;
  - a non-script session answers `not a script session`.
  - `STATE.features` = `["script"]`.
- **Dispatch:**
  - session id `auto-<runId>-<stepId>`, `headless: true`, `dir` `/workspace/automations/<automationId>`, `timeoutMs` = the step's budget;
  - wait for the drain gate as fresh steps do; fail `the workspace's broker can't run script steps; update the runner image` unless the last `STATE` (or a one-shot `STATUS` without a gate) lists `script`;
  - lease fence before `CREATE`, and no owner row;
  - a `draining…` refusal → `markRetry` + `StepError(HOST_RESTART_ERROR, 'interrupted')`;
  - poll every 2 s with `freshState`; `ended` → `RESULT {release:true}`; `interrupted` → throw `HOST_RESTART_ERROR` (no release); `missing` → `the script session disappeared`; backstop `timeoutMs + 30 s` → release, `timedOut: true`.
  - Step detail `via: "workspace"`, `source`.
- **Output contract** unchanged (`scriptProtocol.ts`). The host wires `emitNotify` → `inbox.host.notifyFromAutomation`.

**Security**
- No token in the script's env, in a log, or in an error. A minter error is passed on as its message, which never contains the token.
- A viewer can never send `script` or `RESULT`: `AttachHub` builds `CREATE` itself and whitelists frames. Don't change that.
- Nothing a session can write is executed as the script. Script text travels as one argv string, never through a file.

**Process**
- **SPEC.md is updated in the implementation PR** (Task 13), as `.claude/rules/spec-maintenance.md` requires.
- **Comments are terse and necessary** (`.claude/rules/review-conventions.md`).
- **The environment has no Docker, no Kubernetes and no display.**
  - TS: `npx vitest run <file>`.
  - Go: `cd broker && go test -race ./...` (Go at `~/toolchains/go/bin` if not on PATH).
  - The real-broker integration test runs where `FLEET_BROKER_BIN` is set; locally: `cd broker && CGO_ENABLED=0 go build -o /tmp/broker ./cmd/broker && FLEET_BROKER_BIN=/tmp/broker npx vitest run src/host/broker.integration.test.ts`.
- **Run all three typecheck configs separately:** `npx tsc --noEmit -p tsconfig.node.json`, `npx tsc --noEmit -p tsconfig.web.json`, `npx tsc -p tsconfig.host.json`.
- Work in a git worktree; use `git -C <worktree>`; never `cd` into the shared `/workspace/claude-fleet` checkout.

---

## Decisions (continuing from D177)

**D178. What a remote script step may run.**
- `path: /opt/…` (image-baked), or `loadout: <id>@<version>` + `file:` (pinned loadout).
- Inline `run`, `runIn: host`, `secrets` and `shell` are refused on a remote host.
- Sessions (uid 1000) can write `/workspace` and `/shared`, so nothing there is executed as the script. The guarantee is about which bytes start.
- Same-uid interference while the script runs is accepted: the script holds nothing a session lacks.

**D179. The host resolves and caches loadout scripts itself.**
- It uses its own in-process App token (`contents: read`; the loadouts repo is read-only, D168) and the D161 tag and default-branch check.
- It reads the tarball in memory, verifies the `loadout.md` version and caps the file.
- Results are cached per process by `(repo, loadout, file)` and prefetched at reconcile. A failure fails the step, not the reconcile.
- The stored definition stays unresolved, so reconcile, D126 draft matching and desktop display see the config's form.

**D180. Broker script sessions.**
- `CREATE.script` runs a script with no PTY: separate capped pipes, `Setsid`, a broker-enforced deadline (SIGTERM, then SIGKILL after 5 s), SIGKILL of the group when the root exits, and always headless.
- `run` text is passed as an argv string to `/bin/bash -c`. Writing a file would add nothing: same-uid sessions could rewrite it.
- `exec` paths are checked at exec time:
  - the real path is under `/opt/`;
  - every component from `/opt` down is owned by uid 0 and not group- or world-writable;
  - the file is a regular file with an exec bit.

**D181. `RESULT` frame and the capability flag.**
- `RESULT`/`RESULTED` returns the exit code, the timeout flag and base64 output once the session has ended. `release` frees the session.
- `STATE.features: ["script"]` gates the host, so an old broker, which ignores unknown `CREATE` fields and would start a bare `claude`, never receives a script.

**D182. Dispatch and lifecycle.**
- The session id is `auto-<runId>-<stepId>`, so `hostDrain.ts` queues the one re-run for a drain-cut script unchanged (D150).
- It uses the fresh-step gate wait, lease fence, `freshState` polling and draining refusal.
- No owner row is written, because a script has no transcript.
- The host backstop fires at `timeoutMs + 30 s`.
- A re-run script must be idempotent.

**D183. Output contract.**
- It is identical to the desktop's.
- The host runtime now passes `emitNotify`. Before this, a `{"notify"}` line would be counted and dropped.
- Notices are recorded undelivered (D131). Todos go into the host inbox.

**D184. Where it runs.** Only the hosted workspace's container. `runIn` omitted, `$self`, or the hosted id or name all mean the hosted workspace. The host container never runs scripts, because it holds the App key and the DB role.

**D185. Desktop acceptance.**
- `ResolveCtx.remote` admits the forms on the host, in `remoteAutomationRows.ts` and in `remoteDrafts.ts`. Without it, D135 would drop the row.
- The local editor, loadout installer and proposals refuse them.
- The remote detail pane lists script steps (`scriptSourceLabel`), and `stepDetail` keeps `source`.

**D186. git-sync's source.**
- There is no second loadouts repo. Platform-ops mirrors `loadouts/git-sync/` (1.0.0) into `SumerSports/claude-fleet-loadouts`, which tags it `git-sync/v1.0.0`.
- Reasons: the App can't mint a token for `ImIOImI`, that repo has no tags, and a personal repo would be an integrity root outside the org.
- Until the mirror lands, use a `path:` step with an image-baked copy.

---

## File map

| File | Change |
|---|---|
| `broker/internal/proto/proto.go` | `ScriptSpec`, `CreateRequest.Script`, `ResultRequest`, `ResultResponse`, `FrameResult`/`FrameResulted`, `StateNotice.Features`, `FeatureScript` |
| `broker/internal/session/execpath.go` (new) | `CheckExecPath` |
| `broker/internal/session/script.go` (new) | `ScriptSpec`, `ScriptConfig`, `Result`, `capBuf`, `ValidateScriptSpec`, `newScriptSession`, `Session.Result`, `IsScript`, `scriptTimeout`, `finishScript` |
| `broker/internal/session/session.go` | `script` field; nil-PTY guards; `wait` calls `finishScript` |
| `broker/internal/session/manager.go` | `ManagerConfig.Script`; `CreateScript`; `ScriptResult`; retention |
| `broker/internal/server/server.go` | CREATE script branch; `RESULT`; `features` |
| `broker/cmd/broker/main.go` | `CLAUDE_FLEET_BROKER_SCRIPT_ROOT` (tests only) |
| `src/main/broker.ts` | frame types, `BrokerScriptSpec`, `BrokerScriptResult`, `createSession` opts, `scriptResult`, `features` parse |
| `src/host/brokerOps.ts` | `create` opts.script, `result`, `status` |
| `src/host/testFakes.ts` | fake broker script sessions |
| `src/preload/inboxTypes.ts` | `ScriptStepDef.script.run?`, `path?`, `loadout?`, `file?` |
| `src/main/automations/definition.ts` | `ResolveCtx.remote`; script forms |
| `src/main/automations/loadoutAutomations.ts`, `classify.ts` | optional `run` |
| `src/host/hostDefinition.ts` | refusals |
| `src/main/automations/runner.ts` | `execScript` opts/result |
| `src/main/loadoutCore.ts` | `loadoutVersionOf` |
| `src/host/loadoutScript.ts` (new) | `loadoutScripts` |
| `src/host/hostScriptExec.ts` (new) | `hostScriptExec` |
| `src/main/automations/automationService.ts`, `proposalService.ts` | `remote` dep |
| `src/host/hostAutomations.ts`, `holder.ts`, `main.ts`, `credServer.ts` | wiring |
| `src/main/federation/remoteAutomationRows.ts`, `src/main/automations/remoteDrafts.ts` | `remote: true`, `source` |
| `src/renderer/src/automationView.ts`, `components/RemoteAutomationDetail.tsx`, `components/AutomationsView.tsx` | labels |
| `docs/SPEC.md` | Task 13 |

---

### Task 1: Broker protocol shapes

**Files:**
- Modify: `broker/internal/proto/proto.go`
- Test: `broker/internal/proto/proto_test.go`

**Interfaces:**
- Produces (Go):
  - `FrameResult FrameType = 0x1f`, `FrameResulted FrameType = 0x20`, and `FeatureScript = "script"`;
  - `type ScriptSpec struct{Run, Exec string; Env map[string]string; Dir string; TimeoutMs int64}`;
  - `CreateRequest.Script *ScriptSpec`;
  - `type ResultRequest struct{ID string; Release bool}`;
  - `type ResultResponse struct{ID string; OK bool; Error string; Alive bool; ExitCode int; TimedOut bool; Ended string; Stdout, Stderr []byte; StdoutTruncated, StderrTruncated bool}`;
  - `StateNotice.Features []string`.

- [ ] **Step 1: Write the failing test** (append to `proto_test.go`)

```go
func TestScriptShapesRoundTrip(t *testing.T) {
	if FrameResult != 0x1f || FrameResulted != 0x20 || FrameResult.String() != "RESULT" || FrameResulted.String() != "RESULTED" {
		t.Fatalf("frame types: %v %v", FrameResult, FrameResulted)
	}
	req := CreateRequest{ID: "auto-x-s", Headless: true, Script: &ScriptSpec{Run: "echo hi", Env: map[string]string{"FLEET_RUN_ID": "r"}, Dir: "/workspace/automations/a", TimeoutMs: 5000}}
	b, _ := json.Marshal(req)
	if !bytes.Contains(b, []byte(`"script":{"run":"echo hi","env":{"FLEET_RUN_ID":"r"},"dir":"/workspace/automations/a","timeoutMs":5000}`)) {
		t.Fatalf("create json: %s", b)
	}
	r, _ := json.Marshal(ResultResponse{ID: "a", OK: true, ExitCode: 10, Stdout: []byte("{\"todo\":{}}\n")})
	if !bytes.Contains(r, []byte(`"stdout":"eyJ0b2RvIjp7fX0K"`)) || !bytes.Contains(r, []byte(`"exitCode":10`)) {
		t.Fatalf("result json: %s", r)
	}
	s, _ := json.Marshal(StateNotice{Instance: "i", Phase: "serving", Features: []string{FeatureScript}, Sessions: []StateSession{}})
	if !bytes.Contains(s, []byte(`"features":["script"]`)) {
		t.Fatalf("state json: %s", s)
	}
}
```

(Add `"bytes"` and `"encoding/json"` to the test imports if missing.)

- [ ] **Step 2: Run it, expect FAIL** (`undefined: FrameResult`)

Run: `cd broker && go test ./internal/proto/ -run TestScriptShapesRoundTrip`

- [ ] **Step 3: Implement** in `proto.go`:

```go
	FrameResult   FrameType = 0x1f
	FrameResulted FrameType = 0x20
```
in the frame-type block, and `case FrameResult: return "RESULT"` / `case FrameResulted: return "RESULTED"` in `String()`. Then:

```go
// ScriptSpec runs a script with no PTY instead of claude (fleet-host script steps). Exactly one of Run and Exec.
type ScriptSpec struct {
	Run       string            `json:"run,omitempty"`
	Exec      string            `json:"exec,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Dir       string            `json:"dir"`
	TimeoutMs int64             `json:"timeoutMs"`
}
```
Add `Script *ScriptSpec `json:"script,omitempty"`` to `CreateRequest` with the comment `// Script, when set, excludes Args and implies Headless.` Then:

```go
type ResultRequest struct {
	ID      string `json:"id"`
	Release bool   `json:"release,omitempty"`
}

// Stdout and Stderr are set only once the session has ended.
type ResultResponse struct {
	ID              string `json:"id"`
	OK              bool   `json:"ok"`
	Error           string `json:"error,omitempty"`
	Alive           bool   `json:"alive"`
	ExitCode        int    `json:"exitCode"`
	TimedOut        bool   `json:"timedOut,omitempty"`
	Ended           string `json:"ended,omitempty"`
	Stdout          []byte `json:"stdout"`
	Stderr          []byte `json:"stderr"`
	StdoutTruncated bool   `json:"stdoutTruncated,omitempty"`
	StderrTruncated bool   `json:"stderrTruncated,omitempty"`
}

const FeatureScript = "script"
```
Add `Features []string `json:"features,omitempty"`` to `StateNotice` after `Phase`.

- [ ] **Step 4: Run, expect PASS.** Run: `cd broker && go test -race ./internal/proto/`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add broker/internal/proto
git -C <worktree> commit -m "feat(broker): script CREATE, RESULT frames and STATE features in the protocol"
```

---

### Task 2: Exec-path check

**Files:**
- Create: `broker/internal/session/execpath.go`
- Test: `broker/internal/session/execpath_test.go`

**Interfaces:**
- Produces: `func CheckExecPath(p, prefix string, owner int) error`. `prefix` ends with `/` (production `"/opt/"`); `owner` is the required uid (production 0). The error text starts `script: exec <p>: `.

- [ ] **Step 1: Write the failing test**

```go
package session

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func execTree(t *testing.T) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bin", "ok.sh"), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root + "/"
}

func TestCheckExecPath(t *testing.T) {
	uid := os.Getuid()
	pre := execTree(t)
	if err := CheckExecPath(pre+"bin/ok.sh", pre, uid); err != nil {
		t.Fatalf("ok: %v", err)
	}
	bad := map[string]string{
		"relative":        "bin/ok.sh",
		"outside prefix":  "/etc/passwd",
		"dot-dot":         pre + "bin/../bin/ok.sh",
		"missing":         pre + "bin/nope.sh",
	}
	for name, p := range bad {
		if err := CheckExecPath(p, pre, uid); err == nil || !strings.HasPrefix(err.Error(), "script: exec ") {
			t.Errorf("%s: want a script: exec error, got %v", name, err)
		}
	}
	if err := CheckExecPath(pre+"bin/ok.sh", pre, uid+1); err == nil || !strings.Contains(err.Error(), "is not owned by uid") {
		t.Errorf("owner: %v", err)
	}
	if err := os.Symlink("/bin/sh", filepath.Join(pre, "bin", "link")); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/link", pre, uid); err == nil || !strings.Contains(err.Error(), "resolves outside") {
		t.Errorf("symlink out: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pre, "bin", "noexec"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/noexec", pre, uid); err == nil || !strings.Contains(err.Error(), "not an executable regular file") {
		t.Errorf("noexec: %v", err)
	}
	if err := os.Chmod(filepath.Join(pre, "bin"), 0o777); err != nil {
		t.Fatal(err)
	}
	if err := CheckExecPath(pre+"bin/ok.sh", pre, uid); err == nil || !strings.Contains(err.Error(), "group- or world-writable") {
		t.Errorf("writable dir: %v", err)
	}
}
```

- [ ] **Step 2: Run, expect FAIL** (`undefined: CheckExecPath`). Run: `cd broker && go test ./internal/session/ -run TestCheckExecPath`

- [ ] **Step 3: Implement** `execpath.go`

```go
package session

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// CheckExecPath admits only an image-baked executable: every component from prefix down owned by owner and not group/world-writable.
func CheckExecPath(p, prefix string, owner int) error {
	bad := func(why string) error { return fmt.Errorf("script: exec %s: %s", p, why) }
	if !filepath.IsAbs(p) || filepath.Clean(p) != p || !strings.HasPrefix(p, prefix) {
		return bad("not a clean absolute path under " + prefix)
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		return bad("not found")
	}
	if !strings.HasPrefix(real, prefix) {
		return bad("resolves outside " + prefix)
	}
	cur := filepath.Clean(prefix)
	parts := strings.Split(strings.TrimPrefix(real, prefix), "/")
	for i := -1; i < len(parts); i++ {
		if i >= 0 {
			cur = filepath.Join(cur, parts[i])
		}
		fi, err := os.Lstat(cur)
		if err != nil {
			return bad("not found")
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok || int(st.Uid) != owner {
			return bad(fmt.Sprintf("%s is not owned by uid %d", cur, owner))
		}
		if fi.Mode().Perm()&0o022 != 0 {
			return bad(cur + " is group- or world-writable")
		}
	}
	fi, err := os.Lstat(real)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return bad("not an executable regular file")
	}
	return nil
}
```

- [ ] **Step 4: Run, expect PASS.** Run: `cd broker && go test -race ./internal/session/ -run TestCheckExecPath`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add broker/internal/session/execpath.go broker/internal/session/execpath_test.go
git -C <worktree> commit -m "feat(broker): exec-path check for image-baked script steps"
```

---

### Task 3: Script sessions in the session package

**Files:**
- Create: `broker/internal/session/script.go`
- Modify: `broker/internal/session/session.go` (struct field, `wait`, `Attach`, `Input`, `Resize`, `kill`)
- Modify: `broker/internal/session/manager.go` (`ManagerConfig.Script`, `NewManager`, `CreateScript`, `ScriptResult`, `removeIf`)
- Test: `broker/internal/session/script_test.go`

**Interfaces:**
- Consumes: `CheckExecPath` (Task 2).
- Produces (Go, package `session`):
  - `type ScriptSpec struct{Run, Exec string; Env map[string]string; Dir string; TimeoutMs int64}`;
  - `type ScriptConfig struct{ExecPrefix string; ExecOwner int; DirRoot string; Bash string; Retention time.Duration}` and `func DefaultScriptConfig() ScriptConfig`;
  - `type Result struct{Alive bool; ExitCode int; TimedOut bool; Ended string; Stdout, Stderr []byte; StdoutTruncated, StderrTruncated bool}`;
  - `func ValidateScriptSpec(ScriptSpec, ScriptConfig) error`;
  - `(*Manager).CreateScript(id string, spec ScriptSpec) (*Session, error)`;
  - `(*Manager).ScriptResult(id string, release bool) (Result, error)`;
  - `(*Session).IsScript() bool`, `(*Session).Result() (Result, bool)`;
  - `ErrScriptSession` ("script session") and `ErrNotScript` ("not a script session").

- [ ] **Step 1: Write the failing tests** (`script_test.go`)

```go
package session

import (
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
	s, err := m.CreateScript(id, ScriptSpec{Run: text, Env: map[string]string{"FLEET_RUN_ID": "r1"}, Dir: root + "/automations/a", TimeoutMs: timeoutMs})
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
	r := runScript(t, m, root, "s1", `echo "$FLEET_RUN_ID $PWD $FLEET_SCRATCH"; echo oops >&2; exit 10`, 5000)
	want := "r1 " + root + "/automations/a " + root + "/automations/a\n"
	if r.Alive || r.ExitCode != 10 || string(r.Stdout) != want || string(r.Stderr) != "oops\n" || r.TimedOut || r.Ended != ReasonExit {
		t.Fatalf("result: %+v stdout=%q stderr=%q", r, r.Stdout, r.Stderr)
	}
	if fi, err := os.Stat(root + "/automations/a"); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("dir: %v %v", fi, err)
	}
}

func TestScriptCapsOutput(t *testing.T) {
	m, root := scriptMgr(t)
	r := runScript(t, m, root, "s2", `head -c 600000 /dev/zero | tr '\0' a; head -c 70000 /dev/zero | tr '\0' b >&2; printf END >&2`, 10000)
	if len(r.Stdout) != ScriptStdoutCap || !r.StdoutTruncated || len(r.Stderr) != ScriptStderrCap || !r.StderrTruncated || !strings.HasSuffix(string(r.Stderr), "END") {
		t.Fatalf("caps: out=%d %v err=%d %v", len(r.Stdout), r.StdoutTruncated, len(r.Stderr), r.StderrTruncated)
	}
}

func TestScriptDeadlineKillsTheGroup(t *testing.T) {
	m, root := scriptMgr(t)
	start := time.Now()
	r := runScript(t, m, root, "s3", `trap '' TERM; sleep 60 & sleep 60`, 5000)
	if !r.TimedOut || r.ExitCode != 128+int(syscall.SIGKILL) || time.Since(start) > 13*time.Second {
		t.Fatalf("deadline: %+v after %v", r, time.Since(start))
	}
}

func TestScriptLeftoversAreKilledAtExit(t *testing.T) {
	m, root := scriptMgr(t)
	pidFile := root + "/bg.pid"
	r := runScript(t, m, root, "s4", `sleep 60 >/dev/null 2>&1 & echo $! > `+pidFile+`; exit 0`, 5000)
	if r.ExitCode != 0 {
		t.Fatalf("exit: %+v", r)
	}
	b, _ := os.ReadFile(pidFile)
	var pid int
	if _, err := fmt.Sscan(strings.TrimSpace(string(b)), &pid); err != nil {
		t.Fatal(err)
	}
	if !waitUntil(func() bool { return syscall.Kill(pid, 0) != nil }) {
		t.Fatalf("background pid %d survived", pid)
	}
}

func TestScriptValidationAndRefusals(t *testing.T) {
	m, root := scriptMgr(t)
	dir := root + "/automations/a"
	cases := map[string]ScriptSpec{
		"both":        {Run: "x", Exec: root + "/x", Dir: dir, TimeoutMs: 5000},
		"neither":     {Dir: dir, TimeoutMs: 5000},
		"env key":     {Run: "x", Env: map[string]string{"PATH": "/tmp"}, Dir: dir, TimeoutMs: 5000},
		"dir outside": {Run: "x", Dir: "/tmp/x", TimeoutMs: 5000},
		"timeout":     {Run: "x", Dir: dir, TimeoutMs: 1000},
		"exec check":  {Exec: "/bin/sh", Dir: dir, TimeoutMs: 5000},
	}
	for name, sp := range cases {
		if _, err := m.CreateScript("v-"+name, sp); err == nil || !strings.HasPrefix(err.Error(), "script: ") {
			t.Errorf("%s: want script: error, got %v", name, err)
		}
	}
	s, _ := m.CreateScript("v-ok", ScriptSpec{Run: "sleep 5", Dir: dir, TimeoutMs: 6000})
	if _, err := s.Attach(&captureWriter{}, 1); err != ErrScriptSession {
		t.Fatalf("attach: %v", err)
	}
	if err := s.Input([]byte("x")); err != ErrScriptSession {
		t.Fatalf("input: %v", err)
	}
	if !s.Headless() || !s.IsScript() {
		t.Fatal("script sessions are headless")
	}
}

func TestScriptReleaseAndRetention(t *testing.T) {
	m, root := scriptMgr(t)
	if _, err := m.CreateScript("r1", ScriptSpec{Run: "sleep 30", Dir: root + "/automations/a", TimeoutMs: 60000}); err != nil {
		t.Fatal(err)
	}
	r, err := m.ScriptResult("r1", true)
	if err != nil || r.Alive {
		t.Fatalf("release: %+v %v", r, err)
	}
	if m.Get("r1") != nil {
		t.Fatal("released session still listed")
	}
	runScript(t, m, root, "r2", "true", 5000)
	if !waitUntil(func() bool { return m.Get("r2") == nil }) {
		t.Fatal("ended script not removed after retention")
	}
	if _, err := m.CreateWith("pty", 80, 24, nil, false); err != nil {
		t.Fatal(err)
	}
	if _, err := m.ScriptResult("pty", false); err != ErrNotScript {
		t.Fatalf("pty: %v", err)
	}
}

func TestScriptInterruptMarksIt(t *testing.T) {
	m, root := scriptMgr(t)
	s, _ := m.CreateScript("i1", ScriptSpec{Run: "sleep 30", Dir: root + "/automations/a", TimeoutMs: 60000})
	m.Interrupt("i1")
	<-s.Done()
	if s.EndReason() != ReasonInterrupted {
		t.Fatalf("reason %q", s.EndReason())
	}
}
```

`waitUntil` and `captureWriter` already exist in `manager_test.go`; `m.Interrupt(id)` is the manager's existing `drain.Target` method.

- [ ] **Step 2: Run, expect FAIL** (`undefined: ScriptConfig`). Run: `cd broker && go test ./internal/session/ -run TestScript`

- [ ] **Step 3: Implement `script.go`**

```go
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
	if !filepath.IsAbs(sp.Dir) || filepath.Clean(sp.Dir) != sp.Dir || !strings.HasPrefix(sp.Dir, cfg.DirRoot) {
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
		if err := CheckExecPath(sp.Exec, cfg.ExecPrefix, cfg.ExecOwner); err != nil {
			return nil, err
		}
		cmd = exec.Command(sp.Exec)
	} else {
		cmd = exec.Command(cfg.Bash, "-c", sp.Run, "fleet-script")
	}
	if err := os.MkdirAll(sp.Dir, 0o700); err != nil {
		return nil, fmt.Errorf("script: dir: %w", err)
	}
	env := append(os.Environ(), "CLAUDE_FLEET_BROKER_SESSION_ID="+id, "FLEET_SCRATCH="+sp.Dir)
	for k, v := range sp.Env {
		env = append(env, k+"="+v)
	}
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
	if s.dead {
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
```

In `session.go`:
- Add the field `script *scriptState // nil for a claude PTY session` to `Session`.
- In `wait()`, right after `err := s.cmd.Wait()`, add `if s.script != nil { s.finishScript() }`.
- In `Attach`, at the top: `if s.script != nil { return nil, ErrScriptSession }`.
- In `Input` and `Resize`, at the top: `if s.ptmx == nil { return ErrScriptSession }`.
- In `kill()`, change the first line to `if s.ptmx != nil { _ = s.ptmx.Close() }`.

In `manager.go`:
- Add `Script ScriptConfig` to `ManagerConfig`.
- In `NewManager`, set `cfg.Script = cfg.Script.withDefaults()` before storing `cfg`.
- Then add:

```go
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
		time.AfterFunc(m.cfg.Script.Retention, func() { m.removeIf(id, s) })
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
		s.killGroup()
		select {
		case <-s.Done():
		case <-time.After(TerminateGrace):
		}
	}
	r, _ := s.Result()
	if release {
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
```

(Add `"time"` to `manager.go` imports if missing.)

- [ ] **Step 4: Run, expect PASS** (the whole package, so the PTY tests still pass). Run: `cd broker && go test -race ./internal/session/ ./internal/drain/`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add broker/internal/session
git -C <worktree> commit -m "feat(broker): script sessions — no PTY, capped streams, deadline, group kill, result"
```

---

### Task 4: Broker server — CREATE script, RESULT, features

**Files:**
- Modify: `broker/internal/server/server.go` (`case proto.FrameCreate`, new `case proto.FrameResult`, `stateNotice`)
- Modify: `broker/cmd/broker/main.go` (manager config)
- Test: `broker/internal/server/script_test.go` (new)

**Interfaces:**
- Consumes: Task 1 shapes; Task 3 `CreateScript`, `ScriptResult`, `ScriptConfig`.
- Produces:
  - wire behaviour: `CREATE{script}` → `CREATED{ok}`; `RESULT{id, release}` → `RESULTED`; `STATE.features == ["script"]`;
  - env `CLAUDE_FLEET_BROKER_SCRIPT_ROOT` (default `/workspace/`; tests only).

- [ ] **Step 1: Write the failing test** (`script_test.go`)

```go
package server

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/ImIOImI/claude-fleet/broker/internal/proto"
	"github.com/ImIOImI/claude-fleet/broker/internal/session"
)

func startScriptServer(t *testing.T) (net.Conn, string) {
	t.Helper()
	root, _ := filepath.EvalSymlinks(t.TempDir())
	sock := filepath.Join(root, "b.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	mgr := session.NewManager(session.ManagerConfig{ClaudeExec: "/bin/cat", RingBufBytes: 1024, Script: session.ScriptConfig{DirRoot: root + "/", ExecPrefix: root + "/", ExecOwner: os.Getuid()}})
	srv := New(mgr)
	ctx, cancel := context.WithCancel(context.Background())
	go func() { _ = srv.Serve(ctx, ln) }()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close(); cancel(); _ = ln.Close(); mgr.CloseAll() })
	return c, root
}

func TestScriptCreateResultAndFeatures(t *testing.T) {
	c, root := startScriptServer(t)
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-a-b", Args: []string{"x"}, Script: &proto.ScriptSpec{Run: "true", Dir: root + "/automations/a", TimeoutMs: 5000}})
	var bad proto.CreateResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &bad)
	if bad.OK || bad.Error != "script: args are not allowed" {
		t.Fatalf("args+script: %+v", bad)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-a-b", Script: &proto.ScriptSpec{Run: `echo '{"todo":{"title":"t"}}'; exit 10`, Env: map[string]string{"FLEET_RUN_ID": "r"}, Dir: root + "/automations/a", TimeoutMs: 5000}})
	var ok proto.CreateResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameCreated), &ok)
	if !ok.OK {
		t.Fatalf("create: %+v", ok)
	}
	var res proto.ResultResponse
	deadline := time.Now().Add(5 * time.Second)
	for {
		_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "auto-a-b"})
		_ = json.Unmarshal(expectFrame(t, c, proto.FrameResulted), &res)
		if !res.Alive || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !res.OK || res.Alive || res.ExitCode != 10 || string(res.Stdout) != "{\"todo\":{\"title\":\"t\"}}\n" || res.Ended != "exit" {
		t.Fatalf("result: %+v", res)
	}
	_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "auto-a-b", Release: true})
	expectFrame(t, c, proto.FrameResulted)
	_ = proto.WriteJSONFrame(c, proto.FrameResult, proto.ResultRequest{ID: "auto-a-b"})
	var gone proto.ResultResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameResulted), &gone)
	if gone.OK {
		t.Fatalf("released session still answers: %+v", gone)
	}
	_ = proto.WriteFrame(c, proto.FrameStatus, []byte("{}"))
	var st proto.StateNotice
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameState), &st)
	if len(st.Features) != 1 || st.Features[0] != proto.FeatureScript {
		t.Fatalf("features: %+v", st.Features)
	}
}

func TestScriptSessionRefusesAttach(t *testing.T) {
	c, root := startScriptServer(t)
	_ = proto.WriteJSONFrame(c, proto.FrameCreate, proto.CreateRequest{ID: "auto-c-d", Script: &proto.ScriptSpec{Run: "sleep 5", Dir: root + "/automations/a", TimeoutMs: 6000}})
	expectFrame(t, c, proto.FrameCreated)
	_ = proto.WriteJSONFrame(c, proto.FrameAttach, proto.AttachRequest{ID: "auto-c-d", Channel: 1})
	var a proto.AttachResponse
	_ = json.Unmarshal(expectFrame(t, c, proto.FrameAttached), &a)
	if a.OK || a.Error != "script session" {
		t.Fatalf("attach: %+v", a)
	}
}
```

- [ ] **Step 2: Run, expect FAIL.** Run: `cd broker && go test ./internal/server/ -run TestScript`

- [ ] **Step 3: Implement.**

In `server.go`, `case proto.FrameCreate`, replace the `CreateWith` call with:

```go
		if req.Script != nil {
			if len(req.Args) > 0 {
				return cw.writeJSON(proto.FrameCreated, proto.CreateResponse{ID: req.ID, OK: false, Error: "script: args are not allowed"})
			}
			sp := req.Script
			if _, err := s.mgr.CreateScript(req.ID, session.ScriptSpec{Run: sp.Run, Exec: sp.Exec, Env: sp.Env, Dir: sp.Dir, TimeoutMs: sp.TimeoutMs}); err != nil {
				return cw.writeJSON(proto.FrameCreated, proto.CreateResponse{ID: req.ID, OK: false, Error: err.Error()})
			}
			return cw.writeJSON(proto.FrameCreated, proto.CreateResponse{ID: req.ID, OK: true})
		}
		if _, err := s.mgr.CreateWith(req.ID, req.Cols, req.Rows, req.Args, req.Headless); err != nil {
```

The ATTACH handler already answers `err.Error()` from `Attach`. Check that it does so for `ErrScriptSession` (the "ended" branch matches `ErrEnded` only); if it maps errors, add `ErrScriptSession` → `"script session"`. Then add:

```go
	case proto.FrameResult:
		var req proto.ResultRequest
		if err := json.Unmarshal(payload, &req); err != nil || req.ID == "" {
			return cw.writeJSON(proto.FrameResulted, proto.ResultResponse{ID: req.ID, Error: "bad request"})
		}
		r, err := s.mgr.ScriptResult(req.ID, req.Release)
		if err != nil {
			return cw.writeJSON(proto.FrameResulted, proto.ResultResponse{ID: req.ID, Error: err.Error()})
		}
		return cw.writeJSON(proto.FrameResulted, proto.ResultResponse{
			ID: req.ID, OK: true, Alive: r.Alive, ExitCode: r.ExitCode, TimedOut: r.TimedOut, Ended: r.Ended,
			Stdout: r.Stdout, Stderr: r.Stderr, StdoutTruncated: r.StdoutTruncated, StderrTruncated: r.StderrTruncated,
		})
```

In `stateNotice()`, set `Features: []string{proto.FeatureScript}` in the `proto.StateNotice{…}` literal.

In `cmd/broker/main.go`, change the manager config to:

```go
	mgr := session.NewManager(session.ManagerConfig{ClaudeExec: claudeExec, RingBufBytes: ringBytes, OnChange: bus.Notify,
		Script: session.ScriptConfig{DirRoot: envDefault("CLAUDE_FLEET_BROKER_SCRIPT_ROOT", "/workspace/")}})
```

- [ ] **Step 4: Run, expect PASS** (whole module). Run: `cd broker && go test -race ./...`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add broker
git -C <worktree> commit -m "feat(broker): serve script CREATE and RESULT; advertise the script feature"
```

---

### Task 5: Host broker client and BrokerOps

**Files:**
- Modify: `src/main/broker.ts` (`FrameType`, types, `createSession`, `scriptResult`, `parseBrokerState`, `parseScriptResult`)
- Modify: `src/host/brokerOps.ts` (`BrokerOps.create` opts, `result`, `status`)
- Modify: `src/host/testFakes.ts` (fake script sessions)
- Test: `src/main/broker.test.ts`, `src/host/broker.integration.test.ts`

**Interfaces:**
- Produces (TS):
  - `FrameType.RESULT = 0x1f`, `FrameType.RESULTED = 0x20`;
  - `interface BrokerScriptSpec { run?: string; exec?: string; env: Record<string, string>; dir: string; timeoutMs: number }`;
  - `interface BrokerScriptResult { ok: boolean; error?: string; alive: boolean; exitCode: number; timedOut: boolean; ended?: string; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean }`;
  - `BrokerState.features?: string[]`;
  - `BrokerClient.createSession(id, cols, rows, args?, opts?: { headless?: boolean; script?: BrokerScriptSpec })`;
  - `BrokerClient.scriptResult(id: string, release: boolean): Promise<BrokerScriptResult>`;
  - `export function parseScriptResult(raw: string): BrokerScriptResult`;
  - `BrokerOps.create(id, cols, rows, args, opts?: { headless?: boolean; script?: BrokerScriptSpec })`;
  - `BrokerOps.result?(id: string, release: boolean): Promise<BrokerScriptResult>`;
  - `BrokerOps.status?(): Promise<BrokerState | null>`.
  - `fakeBroker()` additionally returns `scripts: Map<string, { spec: BrokerScriptSpec; result: BrokerScriptResult | null; released: boolean }>` and `finishScript(id: string, r: Partial<BrokerScriptResult>): void`. Its `create` records `script` in `created[i].script`, and its `list()` reports a script alive until `finishScript`.

- [ ] **Step 1: Write the failing tests**

In `src/main/broker.test.ts`:

```ts
describe('script frames', () => {
  it('parses RESULTED with base64 streams and STATE features', async () => {
    const { parseScriptResult, parseBrokerState, FrameType } = await import('./broker.js');
    expect(FrameType.RESULT).toBe(0x1f);
    expect(FrameType.RESULTED).toBe(0x20);
    const r = parseScriptResult(JSON.stringify({ id: 'a', ok: true, alive: false, exitCode: 10, stdout: Buffer.from('{"todo":{}}\n').toString('base64'), stderr: null, ended: 'exit' }));
    expect(r).toEqual({ ok: true, alive: false, exitCode: 10, timedOut: false, ended: 'exit', stdout: '{"todo":{}}\n', stderr: '', stdoutTruncated: false, stderrTruncated: false });
    expect(parseScriptResult('{"id":"a","ok":false,"error":"not a script session"}')).toMatchObject({ ok: false, error: 'not a script session', exitCode: -1 });
    expect(parseScriptResult('nope')).toMatchObject({ ok: false, error: 'malformed RESULTED' });
    expect(parseBrokerState('{"instance":"i","phase":"serving","features":["script",7],"sessions":[]}')?.features).toEqual(['script']);
    expect(parseBrokerState('{"instance":"i","phase":"serving","sessions":[]}')?.features).toBeUndefined();
  });
});
```

In `src/host/broker.integration.test.ts`, inside the `describe.runIf(BIN)`:
- In `beforeAll`, create `scriptRoot = mkdtempSync(join(tmpdir(), 'fh-script-'))` and pass `CLAUDE_FLEET_BROKER_SCRIPT_ROOT: scriptRoot + '/'` in `env`.
- Then add:

```ts
  it('runs a script session and returns its result once (D180, D181)', async () => {
    const c = new BrokerClient(socket);
    await c.ready();
    try {
      expect((await c.status())?.features).toEqual(['script']);
      const created = await c.createSession('auto-01JC0000000000000000000000-sync', 0, 0, [], {
        headless: true,
        script: { run: 'echo "{\\"todo\\":{\\"title\\":\\"$FLEET_RUN_ID\\"}}"; echo warn >&2; exit 10', env: { FLEET_RUN_ID: 'r1' }, dir: `${scriptRoot}/automations/a`, timeoutMs: 5000 }
      });
      expect(created.ok).toBe(true);
      await expect.poll(async () => (await c.scriptResult('auto-01JC0000000000000000000000-sync', false)).alive, { timeout: 5000 }).toBe(false);
      const r = await c.scriptResult('auto-01JC0000000000000000000000-sync', true);
      expect(r).toMatchObject({ ok: true, exitCode: 10, timedOut: false, stdout: '{"todo":{"title":"r1"}}\n', stderr: 'warn\n' });
      expect((await c.scriptResult('auto-01JC0000000000000000000000-sync', false)).ok).toBe(false);
    } finally {
      c.close();
    }
  });
```

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/main/broker.test.ts -t "script frames"`

- [ ] **Step 3: Implement.**

In `src/main/broker.ts`, add `RESULT = 0x1f, RESULTED = 0x20` to `FrameType` after `NOTICE`, and add `features?: string[]` to `BrokerState`. In `parseBrokerState`'s return value, add:

```ts
    ...(Array.isArray(r.features) ? { features: r.features.filter((f): f is string => typeof f === 'string').slice(0, 32) } : {}),
```

Then add:

```ts
export interface BrokerScriptSpec { run?: string; exec?: string; env: Record<string, string>; dir: string; timeoutMs: number }
export interface BrokerScriptResult {
  ok: boolean; error?: string; alive: boolean; exitCode: number; timedOut: boolean; ended?: string;
  stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean;
}

const b64 = (v: unknown): string => (typeof v === 'string' ? Buffer.from(v, 'base64').toString('utf8') : '');

export function parseScriptResult(raw: string): BrokerScriptResult {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    o = {};
  }
  if (!o || typeof o !== 'object' || typeof o.ok !== 'boolean') {
    return { ok: false, error: 'malformed RESULTED', alive: false, exitCode: -1, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false };
  }
  return {
    ok: o.ok,
    ...(typeof o.error === 'string' && o.error ? { error: o.error.slice(0, 300) } : {}),
    alive: o.alive === true,
    exitCode: typeof o.exitCode === 'number' && Number.isInteger(o.exitCode) && o.ok ? o.exitCode : -1,
    timedOut: o.timedOut === true,
    ...(typeof o.ended === 'string' && o.ended ? { ended: o.ended } : {}),
    stdout: b64(o.stdout),
    stderr: b64(o.stderr),
    stdoutTruncated: o.stdoutTruncated === true,
    stderrTruncated: o.stderrTruncated === true
  };
}
```

In `createSession`, widen `opts` to `{ headless?: boolean; script?: BrokerScriptSpec }` and add `...(opts.script ? { script: opts.script } : {})` to `body`. Add the method:

```ts
  async scriptResult(id: string, release: boolean): Promise<BrokerScriptResult> {
    const payload = await this.rpc(
      { type: FrameType.RESULT, payload: Buffer.from(JSON.stringify({ id, ...(release ? { release: true } : {}) }), 'utf8') },
      FrameType.RESULTED
    );
    return parseScriptResult(payload.toString('utf8'));
  }
```

In `src/host/brokerOps.ts`, widen `create`'s `opts` to `{ headless?: boolean; script?: BrokerScriptSpec }` in the interface and the implementation (pass `opts` through to `createSession`). Add to the interface:

```ts
  /** A script session's outcome; release frees it (D181). */
  result?(id: string, release: boolean): Promise<BrokerScriptResult>;
  /** One STATUS on a fresh connection. */
  status?(): Promise<BrokerState | null>;
```

and to `brokerOps()`:

```ts
    result: (id, release) => withClient(endpoint, (c) => c.scriptResult(id, release)),
    status: () => withClient(endpoint, (c) => c.status()),
```

In `src/host/testFakes.ts` `fakeBroker`:

```ts
  const scripts = new Map<string, { spec: BrokerScriptSpec; result: BrokerScriptResult | null; released: boolean }>();
```
- `create` pushes `{ id, args, ...(opts?.headless ? { headless: true } : {}), ...(opts?.script ? { script: opts.script } : {}) }` (widen the `created` element type with `script?: BrokerScriptSpec`). When `opts?.script` is set, it also runs `scripts.set(id, { spec: opts.script, result: null, released: false })`.
- `list()` maps a script id to `alive: scripts.get(id)?.result == null`.
- Add `ops.result = async (id, release) => { const s = scripts.get(id); if (!s) return { ok: false, error: 'session: not found', alive: false, exitCode: -1, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false }; if (release) { s.released = true; sessions.delete(id); } return s.result ?? { ok: true, alive: true, exitCode: -1, timedOut: false, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false }; }`.
- Add `ops.status = async () => null`.
- Return `scripts` and `finishScript: (id: string, r: Partial<BrokerScriptResult>) => { const s = scripts.get(id)!; s.result = { ok: true, alive: false, exitCode: 0, timedOut: false, ended: 'exit', stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, ...r }; }`.

- [ ] **Step 4: Run, expect PASS.**

Run: `npx vitest run src/main/broker.test.ts src/host/brokerOps.test.ts src/host/attachHub.test.ts`

Then the integration test: `cd broker && CGO_ENABLED=0 go build -o /tmp/broker ./cmd/broker && cd .. && FLEET_BROKER_BIN=/tmp/broker npx vitest run src/host/broker.integration.test.ts`

Expected: all pass, including `runs a script session and returns its result once`.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/main/broker.ts src/main/broker.test.ts src/host/brokerOps.ts src/host/testFakes.ts src/host/broker.integration.test.ts
git -C <worktree> commit -m "feat(host): broker client script CREATE, RESULT and STATE features"
```

---

### Task 6: Definition forms (`path`, `loadout` + `file`) behind `ResolveCtx.remote`

**Files:**
- Modify: `src/preload/inboxTypes.ts:244-258` (`ScriptStepDef`)
- Modify: `src/main/automations/definition.ts` (`ResolveCtx`, `validateScript`)
- Modify: `src/main/automations/loadoutAutomations.ts:54` (`const run = st.script.run ?? ''`)
- Modify: `src/main/automations/classify.ts:101` (no change needed if it compares `o.run !== s.script.run`; typecheck decides)
- Test: `src/main/automations/definition.test.ts`

**Interfaces:**
- Produces:
  - `ScriptStepDef['script']` = `{ run?: string; path?: string; loadout?: string; file?: string; runIn?; shell?; secrets?; ensureRunning?; timeout? }`;
  - `ResolveCtx.remote?: boolean`;
  - exported regexes `SCRIPT_PATH_RE`, `LOADOUT_REF_RE` and `LOADOUT_FILE_RE` from `definition.ts`.

- [ ] **Step 1: Write the failing tests** (append to `definition.test.ts`)

```ts
describe('remote script forms (D178, D185)', () => {
  const ws = (v: string) => (v === 'W1' ? 'W1' : null);
  const d = (script: Record<string, unknown>) => ({ name: 'sync', triggers: [{ manual: {} }], steps: [{ id: 'sync', script: { runIn: 'W1', ...script } }] });
  it('accepts path and loadout+file only in a remote context', () => {
    const p = validateDefinition(d({ path: '/opt/fleet-agent/bin/fleet-git-sync.sh', timeout: '4m' }), { workspace: ws, remote: true });
    expect(p.ok && p.value.steps[0]).toEqual({ id: 'sync', script: { path: '/opt/fleet-agent/bin/fleet-git-sync.sh', runIn: 'W1', timeout: '4m' } });
    const l = validateDefinition(d({ loadout: 'git-sync@1.0.0', file: 'automations/git-sync/fleet-git-sync.sh' }), { workspace: ws, remote: true });
    expect(l.ok && l.value.steps[0]).toEqual({ id: 'sync', script: { loadout: 'git-sync@1.0.0', file: 'automations/git-sync/fleet-git-sync.sh', runIn: 'W1' } });
    expect(validateDefinition(d({ path: '/opt/x.sh' }), { workspace: ws })).toEqual({ ok: false, errors: ["steps[0].script.path: only in a remote host's config"] });
    expect(validateDefinition(d({ loadout: 'git-sync@1.0.0', file: 'x.sh' }), { workspace: ws })).toEqual({ ok: false, errors: ["steps[0].script.loadout: only in a remote host's config"] });
  });
  it('rejects malformed forms', () => {
    const bad = (script: Record<string, unknown>) => {
      const v = validateDefinition(d(script), { workspace: ws, remote: true });
      return v.ok ? [] : v.errors;
    };
    expect(bad({ path: '/usr/bin/env' })).toEqual(['steps[0].script.path: an absolute path under /opt/, like /opt/fleet-agent/bin/sync.sh']);
    expect(bad({ path: '/opt/../etc/x' })).toEqual(['steps[0].script.path: an absolute path under /opt/, like /opt/fleet-agent/bin/sync.sh']);
    expect(bad({ loadout: 'git-sync', file: 'x.sh' })).toEqual(['steps[0].script.loadout: <id>@<version>, like git-sync@1.0.0']);
    expect(bad({ loadout: 'git-sync@1.0.0' })).toEqual(['steps[0].script.file: a path inside the loadout, like automations/git-sync/fleet-git-sync.sh']);
    expect(bad({ loadout: 'git-sync@1.0.0', file: '../x.sh' })).toEqual(['steps[0].script.file: a path inside the loadout, like automations/git-sync/fleet-git-sync.sh']);
    expect(bad({ path: '/opt/x.sh', file: 'y' })).toEqual(['steps[0].script.file: only with loadout:']);
    expect(bad({ run: 'x', path: '/opt/x.sh' })).toEqual(['steps[0].script: only one of run, path and loadout']);
    expect(bad({})).toEqual(['steps[0].script: path: /opt/…, loadout: <id>@<version> with file:, or run: <script>']);
  });
  it('keeps the desktop message for a missing run', () => {
    expect(validateDefinition(d({}), { workspace: ws })).toEqual({ ok: false, errors: ['steps[0].script.run: the script text is required'] });
  });
});
```

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/main/automations/definition.test.ts -t "remote script forms"`

- [ ] **Step 3: Implement.**

In `inboxTypes.ts`, replace the `run` line in `ScriptStepDef.script` with:

```ts
    /** The script text. Args reach it only through env (ARG_<NAME>, FLEET_ARGS), never by interpolation. Absent on a remote host's path/loadout step. */
    run?: string;
    /** Remote host only: an image-baked executable under /opt/ (D178). */
    path?: string;
    /** Remote host only: `<id>@<version>` of a pinned loadout; `file` is inside it (D178). */
    loadout?: string;
    file?: string;
```

In `definition.ts`, add to `ResolveCtx`:

```ts
  /** A remote host's definition: script steps may use path / loadout+file (D185). */
  remote?: boolean;
```

and above `validateScript`:

```ts
export const SCRIPT_PATH_RE = /^\/opt(\/[A-Za-z0-9._-]+)+$/;
export const LOADOUT_REF_RE = /^[a-z0-9][a-z0-9-]{0,62}@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
export const LOADOUT_FILE_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const dotSegment = (p: string): boolean => p.split('/').some((x) => x === '.' || x === '..');
```

Replace the first four lines of `validateScript` (through `const out: ScriptStepDef['script'] = { run: o.run };`) with:

```ts
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(`${w}.script: a mapping with run: <script>`); return null; }
  const o = raw as Record<string, unknown>;
  const forms = (['run', 'path', 'loadout'] as const).filter((k) => o[k] !== undefined);
  if (forms.length > 1) { errors.push(`${w}.script: only one of run, path and loadout`); return null; }
  if (forms.length === 0 && ctx.remote) { errors.push(`${w}.script: path: /opt/…, loadout: <id>@<version> with file:, or run: <script>`); return null; }
  if (o.file !== undefined && o.loadout === undefined) { errors.push(`${w}.script.file: only with loadout:`); return null; }
  let out: ScriptStepDef['script'];
  if (o.path !== undefined || o.loadout !== undefined) {
    const form = o.path !== undefined ? 'path' : 'loadout';
    if (!ctx.remote) { errors.push(`${w}.script.${form}: only in a remote host's config`); return null; }
    if (form === 'path') {
      if (typeof o.path !== 'string' || o.path.length > 200 || !SCRIPT_PATH_RE.test(o.path) || dotSegment(o.path)) { errors.push(`${w}.script.path: an absolute path under /opt/, like /opt/fleet-agent/bin/sync.sh`); return null; }
      out = { path: o.path };
    } else {
      if (typeof o.loadout !== 'string' || !LOADOUT_REF_RE.test(o.loadout)) { errors.push(`${w}.script.loadout: <id>@<version>, like git-sync@1.0.0`); return null; }
      if (typeof o.file !== 'string' || o.file.length > 200 || !LOADOUT_FILE_RE.test(o.file) || dotSegment(o.file)) { errors.push(`${w}.script.file: a path inside the loadout, like automations/git-sync/fleet-git-sync.sh`); return null; }
      out = { loadout: o.loadout, file: o.file };
    }
  } else {
    if (typeof o.run !== 'string' || !o.run.trim()) { errors.push(`${w}.script.run: the script text is required`); return null; }
    if (o.run.length > MAX_SCRIPT_CHARS) { errors.push(`${w}.script.run: longer than ${MAX_SCRIPT_CHARS} characters`); return null; }
    out = { run: o.run };
  }
```

The rest of `validateScript` (runIn, shell, secrets, ensureRunning, timeout) is unchanged and keeps writing into `out`.

In `loadoutAutomations.ts` line 54: `const run = st.script.run ?? '';`. Then run the node typecheck. If any other `script.run` use fails to compile (`classify.ts`, `AutomationsView.tsx`), fix it with `?? ''` or with the label from Task 12.

- [ ] **Step 4: Run, expect PASS.**

Run: `npx vitest run src/main/automations/ && npx tsc --noEmit -p tsconfig.node.json && npx tsc --noEmit -p tsconfig.web.json`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/preload/inboxTypes.ts src/main/automations
git -C <worktree> commit -m "feat(automations): path and loadout script forms for remote definitions"
```

---

### Task 7: Host refusals for script steps

**Files:**
- Modify: `src/host/hostDefinition.ts` (`remoteHostRefusals`)
- Test: `src/host/hostDefinition.test.ts`

**Interfaces:**
- Consumes: the Task 6 forms.
- Produces: `remoteHostRefusals(def)`, which allows `path`/`loadout` script steps and refuses inline `run`, `runIn: host` and `secrets` with the exact Global Constraints messages.

- [ ] **Step 1: Write the failing test**

```ts
describe('remote script steps (D178)', () => {
  const base = (script: ScriptStepDef['script']): AutomationDef => ({ name: 'sync', triggers: [{ manual: {} }], steps: [{ id: 'sync', script }] });
  it('allows path and loadout steps in the hosted workspace', () => {
    expect(remoteHostRefusals(base({ path: '/opt/fleet-agent/bin/s.sh', runIn: 'W' }))).toEqual([]);
    expect(remoteHostRefusals(base({ loadout: 'git-sync@1.0.0', file: 'a/b.sh' }))).toEqual([]);
  });
  it('refuses inline run, runIn: host and secrets', () => {
    expect(remoteHostRefusals(base({ run: 'echo hi' }))).toEqual(['steps[0].script.run: inline scripts are not available on a remote host; use path: /opt/… or loadout: <id>@<version> with file:']);
    expect(remoteHostRefusals(base({ path: '/opt/x', runIn: 'host', shell: 'bash' }))).toEqual(['steps[0].script.runIn: runIn: host is not available on a remote host']);
    expect(remoteHostRefusals(base({ path: '/opt/x', secrets: ['TOKEN'] }))).toEqual(['steps[0].script.secrets: secrets are not available on a remote host']);
  });
});
```

(Import `ScriptStepDef` and `AutomationDef` from `../preload/inboxTypes.js`. Delete the existing test asserting "script steps are not available on a remote host yet", or change it to the inline-run case.)

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/host/hostDefinition.test.ts`

- [ ] **Step 3: Implement** in `remoteHostRefusals`, replacing the `if ('script' in s)` line:

```ts
    if ('script' in s) {
      const sc = s.script;
      if (sc.run !== undefined) errors.push(`steps[${i}].script.run: inline scripts are not available on a remote host; use path: /opt/… or loadout: <id>@<version> with file:`);
      if (sc.runIn === 'host') errors.push(`steps[${i}].script.runIn: runIn: host is not available on a remote host`);
      if (sc.secrets?.length) errors.push(`steps[${i}].script.secrets: secrets are not available on a remote host`);
    } else if ((s.prompt.mode ?? 'live') === 'live') errors.push(`steps[${i}].prompt.mode: live is not available on a remote host; use mode: fresh`);
```

- [ ] **Step 4: Run, expect PASS.** Run: `npx vitest run src/host/hostDefinition.test.ts src/main/automations/remoteDrafts.test.ts`

Expected: PASS. Update any remoteDrafts test that asserted the old "not available on a remote host yet" text.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/host/hostDefinition.ts src/host/hostDefinition.test.ts src/main/automations/remoteDrafts.test.ts
git -C <worktree> commit -m "feat(host): allow path and loadout script steps; refuse inline run, runIn host, secrets"
```

---

### Task 8: Runner passes step identity and records the source

**Files:**
- Modify: `src/main/automations/runner.ts` (`RunnerDeps.execScript`, `runScriptStep`)
- Test: `src/main/automations/runner.test.ts`

**Interfaces:**
- Produces:
  - `execScript(target, opts: { automationId: string; runId: string; stepId: string; def: ScriptStepDef['script']; script: string; env: Record<string, string>; timeoutMs: number })`;
  - the result `{ exitCode; stdout; stderr; timedOut; via?: string; source?: string }`;
  - the detail `via` = `res.via ?? <old value>`, plus `source` when set.

- [ ] **Step 1: Write the failing test** (inside `describe('script steps (#407 Phase 7)')`)

```ts
  it('passes run and step ids and the step def, and records via/source from the executor', async () => {
    const s = await scripted([{ exitCode: 0, stdout: '' }]);
    let seen: Record<string, unknown> = {};
    s.deps.execScript = async (_t, o) => { seen = { runId: o.runId, stepId: o.stepId, def: o.def, script: o.script }; return { exitCode: 0, stdout: '', stderr: '', timedOut: false, via: 'workspace', source: 'git-sync@1.0.0 0123456789ab a.sh' }; };
    const a = await s.store.create(sdef([{ id: 'sync', script: { run: 'x' } }]), USER);
    const run = await s.store.startRun(a, { kind: 'manual' }, {}, 'running');
    await executeRun(s.deps, a, run, { callerSupplied: false });
    expect(seen).toEqual({ runId: run.id, stepId: 'sync', def: { run: 'x' }, script: 'x' });
    expect((await s.store.getRun(run.id))!.steps[0].detail).toMatchObject({ via: 'workspace', source: 'git-sync@1.0.0 0123456789ab a.sh' });
  });
```

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/main/automations/runner.test.ts -t "passes run and step ids"`

- [ ] **Step 3: Implement.** In `RunnerDeps.execScript`, change the opts type to `{ automationId: string; runId: string; stepId: string; def: ScriptStepDef['script']; script: string; env: Record<string, string>; timeoutMs: number }` and the result type to `{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; via?: string; source?: string }`. In `runScriptStep`:

```ts
  const res = await deps.execScript(host ? { kind: 'host', shell: sc.shell! } : { kind: 'container', workspaceId: ws! }, {
    automationId: a.id, runId: run.id, stepId: step.id, def: sc, script: sc.run ?? '', env, timeoutMs
  });
```
and in `detail`:
```ts
    via: res.via ?? (host ? `host:${sc.shell}` : 'container'), ...(res.source ? { source: res.source } : {}), exitCode: res.exitCode, todos, notifications: notes,
```

- [ ] **Step 4: Run, expect PASS.** Run: `npx vitest run src/main/automations/ && npx tsc --noEmit -p tsconfig.node.json`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/main/automations/runner.ts src/main/automations/runner.test.ts
git -C <worktree> commit -m "feat(automations): script executor gets run/step ids and reports via/source"
```

---

### Task 9: Host-side loadout script resolution

**Files:**
- Modify: `src/main/loadoutCore.ts` (export `loadoutVersionOf`)
- Create: `src/host/loadoutScript.ts`
- Test: `src/host/loadoutScript.test.ts`

**Interfaces:**
- Consumes:
  - `defaultBranch`, `resolveTag` and `downloadTarball` (`loadoutFetch.ts`); `tarEntries` and `TAR_LIMITS` (`loadoutTar.ts`);
  - `pinTag` and `RepoRef` (`loadoutPins.ts`); `MAX_SCRIPT_CHARS` (`definition.ts`).
- Produces:
  - `export function loadoutVersionOf(loadoutMd: string): string | undefined` (in `loadoutCore.ts`);
  - `export interface LoadoutScriptRef { loadout: string; file: string }`;
  - `export interface LoadoutScript { commit: string; text: string; label: string }`, where `label` = `<loadout> <commit[0..12]> <file>`;
  - `export interface LoadoutScripts { get(ref: LoadoutScriptRef): Promise<LoadoutScript> }`;
  - `export interface LoadoutScriptOptions { settings(): { api: string; repo: RepoRef }; token(owner: string, repo: string): Promise<string>; timeoutMs?: number }`;
  - `export function loadoutScripts(o: LoadoutScriptOptions): LoadoutScripts`.
  - Errors are `Error` with messages `<loadout>: <stage>: <detail>`, where stage ∈ `config`, `token`, `resolve`, `download`, `verify`.

- [ ] **Step 1: Write the failing test**

```ts
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadoutScripts, type LoadoutScripts } from './loadoutScript.js';
import { loadoutFiles, sha, startFakeGithubRepo, type FakeGithubRepo } from './testGithubRepo.js';

const SCRIPT = 'automations/git-sync/fleet-git-sync.sh';
let gh: FakeGithubRepo;
let s: LoadoutScripts;
let tokens = 0;

beforeEach(async () => {
  gh = await startFakeGithubRepo({ owner: 'SumerSports', repo: 'claude-fleet-loadouts' });
  tokens = 0;
  s = loadoutScripts({ settings: () => ({ api: gh.url, repo: { owner: 'SumerSports', repo: 'claude-fleet-loadouts' } }), token: async () => { tokens++; return gh.token; } });
});
afterEach(() => gh.close());

const tag = (files: Record<string, string>, extra: Partial<{ onMain: boolean }> = {}) =>
  gh.tags.set('git-sync/v1.0.0', { commit: sha(7), files: loadoutFiles('git-sync', '1.0.0', files), ...extra });
const fail = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a rejection'); }, (e: Error) => e.message);

describe('loadoutScripts (D179)', () => {
  it('fetches a pinned file, verifies the version, and caches by pin', async () => {
    tag({ [`loadouts/git-sync/${SCRIPT}`]: '#!/usr/bin/env bash\necho hi\n' });
    const [a, b] = await Promise.all([s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }), s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT })]);
    expect(a).toEqual({ commit: sha(7), text: '#!/usr/bin/env bash\necho hi\n', label: `git-sync@1.0.0 ${sha(7).slice(0, 12)} ${SCRIPT}` });
    expect(b).toBe(a);
    await s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT });
    expect(tokens).toBe(1);
    expect(gh.requests.filter((r) => r.path.includes('/tarball/'))).toHaveLength(1);
  });
  it('refuses a version mismatch, a missing or non-regular file, an oversize file, a NUL and a tag off main', async () => {
    gh.tags.set('git-sync/v1.0.0', { commit: sha(8), files: loadoutFiles('git-sync', '1.0.1', { [`loadouts/git-sync/${SCRIPT}`]: 'x' }) });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: verify: loadout.md version is 1.0.1, not 1.0.0');
    tag({});
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not in the loadout`);
    gh.tags.set('git-sync/v1.0.0', { commit: sha(9), files: { ...loadoutFiles('git-sync', '1.0.0'), [`loadouts/git-sync/${SCRIPT}`]: { type: '2', linkname: '/etc/passwd' } } });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not a regular file`);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'a'.repeat(20_001) });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is over 20000 bytes`);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'a\0b' });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe(`git-sync@1.0.0: verify: ${SCRIPT} is not UTF-8 text`);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'x' }, { onMain: false });
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: resolve: tag git-sync/v1.0.0 is not on main');
  });
  it('does not cache a failure, and reports token and config failures by stage', async () => {
    expect(await fail(s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toMatch(/^git-sync@1\.0\.0: resolve: tag git-sync\/v1\.0\.0 → HTTP 404$/);
    tag({ [`loadouts/git-sync/${SCRIPT}`]: 'ok' });
    expect((await s.get({ loadout: 'git-sync@1.0.0', file: SCRIPT })).text).toBe('ok');
    const noApp = loadoutScripts({ settings: () => ({ api: gh.url, repo: { owner: 'SumerSports', repo: 'claude-fleet-loadouts' } }), token: async () => { throw new Error('the host has no GitHub App running'); } });
    expect(await fail(noApp.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: token: the host has no GitHub App running');
    const badCfg = loadoutScripts({ settings: () => { throw new Error('FLEET_LOADOUTS_REPO: "x" is not <owner>/<repo>'); }, token: async () => gh.token });
    expect(await fail(badCfg.get({ loadout: 'git-sync@1.0.0', file: SCRIPT }))).toBe('git-sync@1.0.0: config: FLEET_LOADOUTS_REPO: "x" is not <owner>/<repo>');
  });
});
```

`FakeTag` accepts a `TarSpec`-shaped object for a file (`{ type: '2', linkname }`), as in `testGithubRepo.ts`. The 404 message comes from `loadoutFetch.json` (`resolve: tag … → HTTP 404`); if the actual text differs, assert with `toMatch(/^git-sync@1\.0\.0: resolve: /)`.

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/host/loadoutScript.test.ts`

- [ ] **Step 3: Implement.**

In `src/main/loadoutCore.ts`, after `parseVersion`:

```ts
/** `version` from a loadout.md's frontmatter, as parseLoadout reads it. */
export function loadoutVersionOf(loadoutMd: string): string | undefined {
  const { fm } = splitFrontmatter(loadoutMd);
  const data = (fm ? (parseYaml(fm) as Record<string, unknown> | null) : null) ?? {};
  return parseVersion(data.version);
}
```

`src/host/loadoutScript.ts`:

```ts
// Loadout script steps on a remote host: fetched and verified by the host itself, never read from /workspace (SPEC §7 Loadout scripts, D179).
import { gunzipSync } from 'node:zlib';
import { MAX_SCRIPT_CHARS } from '../main/automations/definition.js';
import { loadoutVersionOf } from '../main/loadoutCore.js';
import { defaultBranch, downloadTarball, resolveTag, type GithubSource } from './loadoutFetch.js';
import { pinTag, type RepoRef } from './loadoutPins.js';
import { TAR_LIMITS, tarEntries, type TarEntry } from './loadoutTar.js';

export interface LoadoutScriptRef { loadout: string; file: string }
export interface LoadoutScript { commit: string; text: string; label: string }
export interface LoadoutScripts { get(ref: LoadoutScriptRef): Promise<LoadoutScript> }
export interface LoadoutScriptOptions {
  settings(): { api: string; repo: RepoRef };
  token(owner: string, repo: string): Promise<string>;
  timeoutMs?: number;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function loadoutScripts(o: LoadoutScriptOptions): LoadoutScripts {
  const cache = new Map<string, LoadoutScript>();
  const inflight = new Map<string, Promise<LoadoutScript>>();

  async function fetchOne(ref: LoadoutScriptRef): Promise<LoadoutScript> {
    const at = ref.loadout.indexOf('@');
    const id = ref.loadout.slice(0, at);
    const version = ref.loadout.slice(at + 1);
    const fail = (stage: string, msg: string): Error => new Error(`${ref.loadout}: ${stage}: ${msg}`);
    let cfg: { api: string; repo: RepoRef };
    try { cfg = o.settings(); } catch (e) { throw fail('config', errText(e)); }
    let token: string;
    try { token = await o.token(cfg.repo.owner, cfg.repo.repo); } catch (e) { throw fail('token', errText(e)); }
    const src: GithubSource = { api: cfg.api, owner: cfg.repo.owner, repo: cfg.repo.repo, token };
    const signal = AbortSignal.timeout(o.timeoutMs ?? 60_000);
    let commit: string;
    let tgz: Buffer;
    try {
      commit = await resolveTag(src, pinTag({ id, version }), await defaultBranch(src, signal), signal);
      tgz = await downloadTarball(src, commit, signal);
    } catch (e) {
      // FetchError messages already start with their stage.
      throw new Error(`${ref.loadout}: ${errText(e)}`);
    }
    let md: TarEntry | undefined;
    let body: TarEntry | undefined;
    try {
      for (const e of tarEntries(gunzipSync(tgz, { maxOutputLength: TAR_LIMITS.tar }))) {
        const rel = e.path.slice(e.path.indexOf('/') + 1);
        if (rel === `loadouts/${id}/loadout.md`) md = e;
        else if (rel === `loadouts/${id}/${ref.file}`) body = e;
      }
    } catch (e) {
      throw fail('download', errText(e));
    }
    if (!md) throw fail('verify', 'loadout.md is missing');
    const v = loadoutVersionOf(md.data.toString('utf8'));
    if (v !== version) throw fail('verify', `loadout.md version is ${v ?? 'unset'}, not ${version}`);
    if (!body) throw fail('verify', `${ref.file} is not in the loadout`);
    if (body.type !== '0') throw fail('verify', `${ref.file} is not a regular file`);
    if (body.data.length > MAX_SCRIPT_CHARS) throw fail('verify', `${ref.file} is over ${MAX_SCRIPT_CHARS} bytes`);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(body.data); } catch { throw fail('verify', `${ref.file} is not UTF-8 text`); }
    if (text.includes('\0')) throw fail('verify', `${ref.file} is not UTF-8 text`);
    return { commit, text, label: `${ref.loadout} ${commit.slice(0, 12)} ${ref.file}` };
  }

  return {
    get(ref) {
      let key: string;
      try {
        const { repo } = o.settings();
        key = `${repo.owner}/${repo.repo}|${ref.loadout}|${ref.file}`;
      } catch {
        return fetchOne(ref);
      }
      const hit = cache.get(key);
      if (hit) return Promise.resolve(hit);
      let p = inflight.get(key);
      if (!p) {
        p = fetchOne(ref)
          .then((r) => { cache.set(key, r); return r; })
          .finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      return p;
    }
  };
}
```

- [ ] **Step 4: Run, expect PASS.** Run: `npx vitest run src/host/loadoutScript.test.ts src/host/loadoutSync.test.ts src/main/loadoutCore.test.ts`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/main/loadoutCore.ts src/host/loadoutScript.ts src/host/loadoutScript.test.ts
git -C <worktree> commit -m "feat(host): fetch and verify pinned loadout scripts with the host's App token"
```

---

### Task 10: Host script executor

**Files:**
- Create: `src/host/hostScriptExec.ts`
- Test: `src/host/hostScriptExec.test.ts`

**Interfaces:**
- Consumes:
  - `BrokerOps.create` with `opts.script`, `BrokerOps.result` and `BrokerOps.status` (Task 5);
  - `LoadoutScripts` (Task 9); the `RunnerDeps.execScript` signature (Task 8);
  - `HOST_RESTART_ERROR` and `StepError` (`runner.ts`).
- Produces:
  - `export const SCRIPT_FEATURE = 'script'`, `SCRIPT_POLL_MS = 2_000`, `SCRIPT_BACKSTOP_MS = 30_000`;
  - `export const NO_SCRIPT_BROKER = "the workspace's broker can't run script steps; update the runner image"`;
  - `export interface HostScriptExecOptions { ops: Pick<BrokerOps, 'create' | 'result' | 'status'>; scripts: LoadoutScripts | null; waitServing(): Promise<boolean>; features(): readonly string[] | null; fence(): Promise<void>; onDraining(sessionId: string): Promise<void>; created(sessionId: string): void; state(sessionId: string): Promise<'alive' | 'ended' | 'missing' | 'interrupted'>; finished(sessionId: string): void; now(): number; sleep(ms: number): Promise<void> }`;
  - `export function hostScriptExec(o: HostScriptExecOptions): NonNullable<RunnerDeps['execScript']>`.

- [ ] **Step 1: Write the failing test**

```ts
import { describe, expect, it } from 'vitest';
import { HOST_RESTART_ERROR, StepError } from '../main/automations/runner.js';
import { hostScriptExec, NO_SCRIPT_BROKER, type HostScriptExecOptions } from './hostScriptExec.js';
import { fakeBroker } from './testFakes.js';

const RUN = '01JC0000000000000000000001';
const SID = `auto-${RUN}-sync`;
const opts = (def: Record<string, unknown>, timeoutMs = 60_000) => ({ automationId: 'A1', runId: RUN, stepId: 'sync', def, script: '', env: { FLEET_RUN_ID: RUN }, timeoutMs });
const target = { kind: 'container' as const, workspaceId: 'W' };

function rig(over: Partial<HostScriptExecOptions> = {}) {
  const b = fakeBroker();
  let t = 0;
  const log: string[] = [];
  const states: Array<'alive' | 'ended' | 'missing' | 'interrupted'> = [];
  const o: HostScriptExecOptions = {
    ops: b.ops, scripts: { get: async (r) => ({ commit: 'c'.repeat(40), text: '#!/bin/bash\necho hi\n', label: `${r.loadout} cccccccccccc ${r.file}` }) },
    waitServing: async () => true, features: () => ['script'], fence: async () => { log.push('fence'); },
    onDraining: async (id) => { log.push(`retry ${id}`); }, created: (id) => log.push(`created ${id}`), finished: (id) => log.push(`finished ${id}`),
    state: async (id) => states.shift() ?? (b.scripts.get(id)?.result ? 'ended' : 'alive'), now: () => t,
    // Yields a macrotask so the test can finish the fake script between polls.
    sleep: async (ms) => { t += ms; await new Promise((x) => setImmediate(x)); }, ...over
  };
  return { b, o, log, states, exec: hostScriptExec(o) };
}

describe('hostScriptExec (D180–D182)', () => {
  it('runs an image path as exec, a loadout file as run text, and returns the released result', async () => {
    const r = rig();
    const p = r.exec(target, opts({ path: '/opt/fleet-agent/bin/s.sh' }));
    await new Promise((x) => setImmediate(x));
    r.b.finishScript(SID, { exitCode: 10, stdout: '{"todo":{"title":"t"}}\n', stderr: 'w\n' });
    expect(await p).toEqual({ exitCode: 10, stdout: '{"todo":{"title":"t"}}\n', stderr: 'w\n', timedOut: false, via: 'workspace', source: '/opt/fleet-agent/bin/s.sh' });
    expect(r.b.created[0]).toEqual({ id: SID, args: [], headless: true, script: { exec: '/opt/fleet-agent/bin/s.sh', env: { FLEET_RUN_ID: RUN }, dir: '/workspace/automations/A1', timeoutMs: 60_000 } });
    expect(r.b.scripts.get(SID)!.released).toBe(true);
    expect(r.log).toEqual(['fence', `created ${SID}`, `finished ${SID}`]);

    const l = rig();
    const q = l.exec(target, opts({ loadout: 'git-sync@1.0.0', file: 'a.sh' }));
    await new Promise((x) => setImmediate(x));
    l.b.finishScript(SID, { exitCode: 0 });
    expect((await q).source).toBe('git-sync@1.0.0 cccccccccccc a.sh');
    expect(l.b.created[0].script).toMatchObject({ run: '#!/bin/bash\necho hi\n' });
  });
  it('refuses a broker without the script feature, asking STATUS when there is no STATE', async () => {
    await expect(rig({ features: () => [] }).exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    const s = rig({ features: () => null });
    s.b.ops.status = async () => ({ instance: 'i', phase: 'serving', sessions: [] });
    await expect(s.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow(NO_SCRIPT_BROKER);
    expect(s.b.created).toEqual([]);
  });
  it('turns a draining refusal and a drain-cut session into interrupted', async () => {
    const d = rig();
    d.b.ops.create = async () => ({ ok: false, error: 'draining: the workspace is restarting' });
    const e = await d.exec(target, opts({ path: '/opt/x' })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StepError);
    expect(e).toMatchObject({ message: HOST_RESTART_ERROR, status: 'interrupted' });
    expect(d.log).toContain(`retry ${SID}`);
    const i = rig();
    i.states.push('interrupted');
    await expect(i.exec(target, opts({ path: '/opt/x' }))).rejects.toMatchObject({ message: HOST_RESTART_ERROR, status: 'interrupted' });
    expect(i.b.scripts.get(SID)!.released).toBe(false);
  });
  it('fails a missing session, a gate that never serves, and times out at the backstop', async () => {
    const m = rig();
    m.states.push('missing');
    await expect(m.exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('the script session disappeared');
    await expect(rig({ waitServing: async () => false }).exec(target, opts({ path: '/opt/x' }))).rejects.toThrow('the workspace is still restarting');
    const t = rig();
    const r = await t.exec(target, opts({ path: '/opt/x' }, 5_000));
    expect(r).toMatchObject({ timedOut: true });
    expect(t.b.scripts.get(SID)!.released).toBe(true);
  });
  it('fails a loadout step when the host has no resolver, without touching the broker', async () => {
    await expect(rig({ scripts: null }).exec(target, opts({ loadout: 'git-sync@1.0.0', file: 'a.sh' }))).rejects.toThrow('git-sync@1.0.0: loadout scripts are not available on this host');
  });
});
```

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/host/hostScriptExec.test.ts`

- [ ] **Step 3: Implement** `src/host/hostScriptExec.ts`

```ts
// Script steps in the hosted workspace's container, over the broker (SPEC §7 Host automations › Script steps, D180–D182).
import type { ScriptStepDef } from '../preload/inboxTypes.js';
import type { BrokerScriptSpec } from '../main/broker.js';
import { HOST_RESTART_ERROR, StepError, type RunnerDeps } from '../main/automations/runner.js';
import type { BrokerOps } from './brokerOps.js';
import type { LoadoutScripts } from './loadoutScript.js';

export const SCRIPT_FEATURE = 'script';
export const SCRIPT_POLL_MS = 2_000;
export const SCRIPT_BACKSTOP_MS = 30_000;
export const NO_SCRIPT_BROKER = "the workspace's broker can't run script steps; update the runner image";

type SessionState = 'alive' | 'ended' | 'missing' | 'interrupted';

export interface HostScriptExecOptions {
  ops: Pick<BrokerOps, 'create' | 'result' | 'status'>;
  scripts: LoadoutScripts | null;
  waitServing(): Promise<boolean>;
  /** The last STATE's features; null when there is no STATE yet. */
  features(): readonly string[] | null;
  /** The lease fence (an empty write transaction). */
  fence(): Promise<void>;
  /** The broker refused CREATE as draining: queue the run's one re-run. */
  onDraining(sessionId: string): Promise<void>;
  created(sessionId: string): void;
  state(sessionId: string): Promise<SessionState>;
  finished(sessionId: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

async function source(scripts: LoadoutScripts | null, def: ScriptStepDef['script']): Promise<{ spec: Pick<BrokerScriptSpec, 'run' | 'exec'>; label: string }> {
  if (def.path) return { spec: { exec: def.path }, label: def.path };
  if (def.loadout && def.file) {
    if (!scripts) throw new Error(`${def.loadout}: loadout scripts are not available on this host`);
    const s = await scripts.get({ loadout: def.loadout, file: def.file });
    return { spec: { run: s.text }, label: s.label };
  }
  throw new Error('inline scripts are not available on a remote host');
}

export function hostScriptExec(o: HostScriptExecOptions): NonNullable<RunnerDeps['execScript']> {
  return async (_target, opts) => {
    const sessionId = `auto-${opts.runId}-${opts.stepId}`;
    if (!(await o.waitServing())) throw new Error('the workspace is still restarting');
    const features = o.features() ?? (await o.ops.status?.())?.features ?? [];
    if (!features.includes(SCRIPT_FEATURE) || !o.ops.result) throw new Error(NO_SCRIPT_BROKER);
    const { spec, label } = await source(o.scripts, opts.def);
    await o.fence();
    const r = await o.ops.create(sessionId, 0, 0, [], {
      headless: true,
      script: { ...spec, env: opts.env, dir: `/workspace/automations/${opts.automationId}`, timeoutMs: opts.timeoutMs }
    });
    if (!r.ok) {
      if (r.error?.startsWith('draining')) {
        await o.onDraining(sessionId);
        throw new StepError(HOST_RESTART_ERROR, 'interrupted');
      }
      throw new Error(`could not start the script: ${r.error ?? 'unknown broker error'}`);
    }
    o.created(sessionId);
    try {
      const backstop = o.now() + opts.timeoutMs + SCRIPT_BACKSTOP_MS;
      for (;;) {
        await o.sleep(SCRIPT_POLL_MS);
        const st = await o.state(sessionId);
        // Left in the broker: hostDrain reads its drain end reason, and retention drops it.
        if (st === 'interrupted') throw new StepError(HOST_RESTART_ERROR, 'interrupted');
        if (st === 'missing') throw new Error('the script session disappeared');
        if (st === 'ended' || o.now() >= backstop) {
          const res = await o.ops.result(sessionId, true);
          if (!res.ok) throw new Error(`could not read the script's result: ${res.error ?? 'unknown broker error'}`);
          return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, timedOut: st !== 'ended' || res.timedOut, via: 'workspace', source: label };
        }
      }
    } finally {
      o.finished(sessionId);
    }
  };
}
```

- [ ] **Step 4: Run, expect PASS.** Run: `npx vitest run src/host/hostScriptExec.test.ts`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/host/hostScriptExec.ts src/host/hostScriptExec.test.ts
git -C <worktree> commit -m "feat(host): dispatch script steps to the workspace broker"
```

---

### Task 11: Wire script steps into the host runtime

**Files:**
- Modify: `src/main/automations/automationService.ts:102` (ctx gets `remote: deps.remote`) and `AutomationDeps` (`remote?: boolean`)
- Modify: `src/main/automations/proposalService.ts:41` and its deps (`remote?: boolean`)
- Modify: `src/host/hostAutomations.ts` (options `scripts?`; deps `execScript`, `emitNotify`, `automationsWorkspace`, `remote: true`; shared `queueRetry`; reconcile ctx `remote: true`; prefetch)
- Modify: `src/host/holder.ts` (`HolderOptions.scripts?: LoadoutScripts`, passed to `startHostAutomations`)
- Modify: `src/host/credServer.ts` (`CredServer.minter?: TokenMinter`, set by `listenCred`)
- Modify: `src/host/main.ts` (build `loadoutScripts` and pass it to `startHolder`)
- Test: `src/host/hostAutomations.test.ts`

**Interfaces:**
- Consumes: Tasks 5–10.
- Produces:
  - `HostAutomationsOptions.scripts?: LoadoutScripts`;
  - `HolderOptions.scripts?: LoadoutScripts`;
  - `CredServer.minter?: TokenMinter`;
  - the log line `host-config script fetch failed` `{name, loadout, file, error}`.

- [ ] **Step 1: Write the failing tests** (append to `hostAutomations.test.ts`)

```ts
describe('script steps on the host (D178–D184)', () => {
  const sync = (script: Record<string, unknown>) => ({ definition: { name: 'git-sync', triggers: [{ manual: {} }], concurrency: 'skip', steps: [{ id: 'sync', script: { runIn: '$self', timeout: '4m', ...script } }] }, enabled: true });

  async function startScripted(scripts?: LoadoutScripts) {
    const store = await openTestInbox();
    const broker = fakeBroker([]);
    const logs: string[] = [];
    broker.ops.status = async () => ({ instance: 'i', phase: 'serving', features: ['script'], sessions: [] });
    h = await startHostAutomations({
      inbox: store, workspace: () => WS, ops: broker.ops, mcpArgs: MCP_ARGS, events: { publish: () => undefined },
      log: createLogger((l) => logs.push(l)), tickMs: 60_000, settleMs: 50, scripts
    });
    return { store, broker, logs };
  }

  it('runs a path step in the hosted workspace and files its todo and notify as undelivered notices', async () => {
    const { store, broker } = await startScripted();
    await h!.reconcile([sync({ path: '/opt/fleet-agent/bin/fleet-git-sync.sh' })]);
    const [a] = await h!.automations.list();
    expect(a.enabled).toBe(true);
    const run = await h!.automations.run(a.id, { kind: 'manual', by: USER, args: {} });
    await expect.poll(() => broker.created.length).toBe(1);
    expect(broker.created[0]).toMatchObject({ id: `auto-${run.id}-sync`, headless: true, script: { exec: '/opt/fleet-agent/bin/fleet-git-sync.sh', dir: `/workspace/automations/${a.id}` } });
    expect(broker.created[0].script!.env).toMatchObject({ FLEET_RUN_ID: run.id, FLEET_AUTOMATION: 'git-sync', FLEET_STATE: '{}' });
    broker.finishScript(`auto-${run.id}-sync`, { exitCode: 0, stdout: '{"todo":{"title":"git-sync: conflict in fleet-reviews","key":"git-sync:fleet-reviews:conflict"}}\n{"notify":{"title":"git-sync can\'t sync /shared/fleet-reviews","key":"git-sync:fleet-reviews:failing"}}\n{"state":{"failures":{}}}\n' });
    await expect.poll(async () => (await h!.store.getRun(run.id))?.status, { timeout: 10_000 }).toBe('succeeded');
    const step = (await h!.store.getRun(run.id))!.steps[0];
    expect(step).toMatchObject({ kind: 'script', workspaceId: WS.id, status: 'succeeded', detail: { via: 'workspace', source: '/opt/fleet-agent/bin/fleet-git-sync.sh', todos: 1, notifications: 1 } });
    expect((await store.listTodos({})).map((t) => t.title)).toContain('git-sync: conflict in fleet-reviews');
    const notices = await new NotifyStore(store.kysely).list({ limit: 10 });
    expect(notices.map((n) => [n.kind, n.title, n.heldReason])).toContainEqual(['post', "git-sync can't sync /shared/fleet-reviews", 'remote']);
    expect(await h!.store.getState(a.id)).toEqual({ failures: {} });
  });

  it('prefetches loadout scripts at reconcile and logs a failure without skipping the automation', async () => {
    const asked: string[] = [];
    const { logs } = await startScripted({ get: async (r) => { asked.push(`${r.loadout} ${r.file}`); throw new Error(`${r.loadout}: resolve: tag git-sync/v1.0.0 → HTTP 404`); } });
    await h!.reconcile([sync({ loadout: 'git-sync@1.0.0', file: 'automations/git-sync/fleet-git-sync.sh' })]);
    expect((await h!.automations.list()).map((a) => a.name)).toEqual(['git-sync']);
    await expect.poll(() => logs.some((l) => l.includes('host-config script fetch failed') && l.includes('HTTP 404'))).toBe(true);
    expect(asked).toEqual(['git-sync@1.0.0 automations/git-sync/fleet-git-sync.sh']);
  });

  it('skips an inline-run host-config automation with the refusal logged', async () => {
    const { logs } = await startScripted();
    await h!.reconcile([sync({ run: 'echo hi' })]);
    expect(await h!.automations.list()).toEqual([]);
    expect(logs.some((l) => l.includes('host-config automation skipped') && l.includes('inline scripts are not available on a remote host'))).toBe(true);
  });
});
```

The names `store.listTodos`, `NotifyStore.list` and the notice row fields (`kind`, `title`, `heldReason`) must match the existing stores. Check `src/main/inbox/inboxDb.ts` and `notifyStore.ts`, and mirror what the existing "notices are recorded undelivered" test in this file reads. Import `LoadoutScripts` from `./loadoutScript.js`.

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/host/hostAutomations.test.ts -t "script steps on the host"`

- [ ] **Step 3: Implement.**

`automationService.ts`:
- Add `/** A remote host's runtime: definitions may use path / loadout script steps (D185). */ remote?: boolean;` to `AutomationDeps`.
- Line 102 ctx: add `remote: deps.remote`.
- Do the same in `proposalService.ts` (deps field and ctx line 41).

`hostAutomations.ts`:
1. Add the import `import { hostScriptExec } from './hostScriptExec.js';` and `import type { LoadoutScripts } from './loadoutScript.js';`.
2. Add the option `/** Pinned-loadout script resolver (D179); absent: loadout steps fail. */ scripts?: LoadoutScripts;`.
3. Factor the draining branch of `spawnFresh` into a shared helper above `deps`:

```ts
  const queueRetry = async (sessionId: string): Promise<void> => {
    const runId = freshRunId(sessionId);
    const run = runId ? await store.getRun(runId) : null;
    if (run && !run.trigger.retryOf) await o.drains?.markRetry(run.id, run.automationId, now());
  };
```
and in `spawnFresh` replace the three lines with `await queueRetry(sessionId);` before `throw new StepError(HOST_RESTART_ERROR, 'interrupted');`.
4. Replace the `execScript` dep and add the new deps:

```ts
    execScript: (target, opts) => scriptExec(target, opts),
    automationsWorkspace: () => o.workspace().id,
    emitNotify: async (id, runId, input) => inbox.host.notifyFromAutomation(id, runId, input),
    remote: true,
```
and after `deps` is declared (before `createAutomationService`):

```ts
  const scriptExec = hostScriptExec({
    ops: o.ops,
    scripts: o.scripts ?? null,
    waitServing: async () => !o.gate || o.gate.waitServing(o.stepWaitMs ?? STEP_WAIT_MS),
    features: () => {
      const last = o.gate?.last();
      return last ? last.features ?? [] : null;
    },
    fence: async () => { await o.inbox.kysely.transaction().execute(async () => undefined); },
    onDraining: queueRetry,
    created: (id) => spawnedOn.set(id, o.gate?.last()?.instance ?? null),
    state: (id) => deps.freshState(o.workspace().id, id),
    finished: (id) => spawnedOn.delete(id),
    now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms))
  });
```
`scriptExec` is used only inside the `execScript` arrow, so the declaration order is fine. Update the header comment: "Script steps run in the hosted workspace (path / loadout only); live steps and other workspaces are refused."
5. `createProposalService({… , remote: true })`.
6. In `reconcileOnce`: `const ctx = { workspace: resolve, check: remoteHostRefusals, remote: true };` and, right after `const def = v.value;`:

```ts
        for (const s of def.steps) {
          if ('script' in s && s.script.loadout && s.script.file) {
            const ref = { loadout: s.script.loadout, file: s.script.file };
            void o.scripts?.get(ref).catch((err: unknown) => o.log.log('error', 'host-config script fetch failed', { name: def.name, ...ref, error: errText(err) }));
          }
        }
```

`holder.ts`: add `scripts?: LoadoutScripts` to `HolderOptions` and pass `scripts: o.scripts` to `startHostAutomations`.

`credServer.ts`: add `/** The in-process minter (D179); absent on a socket started without the App. */ minter?: TokenMinter;` to `CredServer`, and return `minter` from `listenCred`'s result object.

`main.ts`, after `let cred = …`:

```ts
  const scripts = loadoutScripts({
    settings: () => ({ api: parseApiBase(procEnv.FLEET_LOADOUTS_API), repo: parseRepo(procEnv.FLEET_LOADOUTS_REPO) }),
    token: async (owner, repo) => {
      if (!cred?.minter) throw new Error('the host has no GitHub App running');
      return (await cred.minter.mint({ owner, repositories: [repo], permissions: { contents: 'read' } })).token;
    }
  });
```
and pass `scripts` in the `startHolder({...})` call. Import `loadoutScripts` from `./loadoutScript.js` and `parseApiBase`, `parseRepo` from `./loadoutPins.js`.

- [ ] **Step 4: Run, expect PASS.**

Run: `npx vitest run src/host/ src/main/automations/ && npx tsc -p tsconfig.host.json && npx tsc --noEmit -p tsconfig.node.json`

Expected: PASS, including `src/host/importGraph.test.ts`. If importGraph names a new `src/main` file in the host graph (none expected: `definition.ts`, `runner.ts` and `loadoutCore.ts` are already in it), add it to both image workflows' path filters as that test says.

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/main/automations/automationService.ts src/main/automations/proposalService.ts src/host
git -C <worktree> commit -m "feat(host): run path and loadout script steps in the hosted workspace; wire emitNotify"
```

---

### Task 12: Desktop — keep and show remote script steps

**Files:**
- Modify: `src/main/federation/remoteAutomationRows.ts` (`definition()` ctx `remote: true`; `stepDetail` keeps `source`)
- Modify: `src/main/automations/remoteDrafts.ts:75` (ctx `remote: true`)
- Modify: `src/renderer/src/automationView.ts` (`scriptSourceLabel`)
- Modify: `src/renderer/src/components/RemoteAutomationDetail.tsx` (script steps)
- Modify: `src/renderer/src/components/AutomationsView.tsx:276` (label fallback)
- Test: `src/main/federation/remoteAutomationRows.test.ts`, `src/renderer/src/automationView.test.ts`

**Interfaces:**
- Produces: `export function scriptSourceLabel(script: ScriptStepDef['script']): string`, which returns `script · /opt/…`, `script · git-sync@1.0.0 · <file>`, or `script` (inline).

- [ ] **Step 1: Write the failing tests**

`remoteAutomationRows.test.ts` (use the file's existing row builder; the example name is `row`):

```ts
  it('keeps a host row whose script step is a path or loadout form, and keeps step detail source (D185)', () => {
    const def = { name: 'git-sync', triggers: [{ manual: {} }], steps: [{ id: 'sync', script: { loadout: 'git-sync@1.0.0', file: 'automations/git-sync/fleet-git-sync.sh', runIn: ORIGIN } }] };
    const rows = parseAutomationRows({ rows: [row({ definition: def })] }, ORIGIN);
    expect(rows[0].definition.steps[0]).toEqual(def.steps[0]);
    const inline = parseAutomationRows({ rows: [row({ definition: { ...def, steps: [{ id: 'sync', script: { run: 'x', runIn: ORIGIN } }] } })] }, ORIGIN);
    expect(inline).toHaveLength(1);
  });
```
plus, in the detail test, a script step with `detail: { via: 'workspace', source: 'git-sync@1.0.0 0123456789ab a.sh', exitCode: 0 }`, asserting that `source` survives.

`automationView.test.ts`:

```ts
describe('scriptSourceLabel', () => {
  it('names the image path or the pinned loadout file', () => {
    expect(scriptSourceLabel({ path: '/opt/fleet-agent/bin/s.sh' })).toBe('script · /opt/fleet-agent/bin/s.sh');
    expect(scriptSourceLabel({ loadout: 'git-sync@1.0.0', file: 'automations/git-sync/fleet-git-sync.sh' })).toBe('script · git-sync@1.0.0 · automations/git-sync/fleet-git-sync.sh');
    expect(scriptSourceLabel({ run: 'echo' })).toBe('script');
  });
});
```

- [ ] **Step 2: Run, expect FAIL.** Run: `npx vitest run src/main/federation/remoteAutomationRows.test.ts src/renderer/src/automationView.test.ts`

- [ ] **Step 3: Implement.**

`remoteAutomationRows.ts`:
- `definition()`: `validateDefinition(v, { workspace: (x) => (x === origin ? origin : null), remote: true })`.
- `stepDetail`: add `if (typeof d.source === 'string') out.source = oneLine(d.source, 300);`.

`remoteDrafts.ts` line 75 ctx: add `remote: true`.

`automationView.ts`:

```ts
export function scriptSourceLabel(script: ScriptStepDef['script']): string {
  if (script.path) return `script · ${script.path}`;
  if (script.loadout) return `script · ${script.loadout} · ${script.file ?? ''}`;
  return 'script';
}
```
(Import `ScriptStepDef` from `../../preload/inboxTypes`, as the file imports other inbox types.)

`RemoteAutomationDetail.tsx`: replace `) : null)}` in the steps map with:

```tsx
        ) : (
          <li key={s.id}>
            <span className="step-k">{s.id}</span>
            <span>{scriptSourceLabel(s.script)} in <b>{a.workspaceName}</b></span>
            <span className="ib-dim">timeout {s.script.timeout ?? '5m'}</span>
          </li>
        ))}
```

`AutomationsView.tsx:276`: `<pre className="ib-pre step-script">{s.script.run ?? scriptSourceLabel(s.script)}</pre>`.

- [ ] **Step 4: Run, expect PASS.**

Run: `npx vitest run src/main/federation/ src/main/automations/ src/renderer/src/ && npx tsc --noEmit -p tsconfig.web.json && npx tsc --noEmit -p tsconfig.node.json`

- [ ] **Step 5: Commit**

```bash
git -C <worktree> add src/main/federation src/main/automations/remoteDrafts.ts src/renderer/src
git -C <worktree> commit -m "feat(remote): desktops keep and show remote script steps"
```

---

### Task 13: SPEC.md and the full gate

**Files:**
- Modify: `docs/SPEC.md`

- [ ] **Step 1: Update the broker frame table** (§4, after the `NOTICE` row):

```markdown
| `RESULT` | 0x1f | host→broker | JSON `{id, release?}` | a script session's outcome; `release` kills a live one and removes it |
| `RESULTED` | 0x20 | broker→host | JSON `{id, ok, error?, alive, exitCode, timedOut?, ended?, stdout, stderr, stdoutTruncated?, stderrTruncated?}` | `stdout`/`stderr` base64, only once ended (first 512 KiB / last 64 KiB); `not a script session` for a PTY |
```
In the `STATE` row's payload, add `features?` and the note "`features: ["script"]` (D181)". Under the `CREATE … headless` paragraph, add:

```markdown
`CREATE` with `script: {run | exec, env, dir, timeoutMs}` (fleet-host script steps, D180) starts a script session instead of claude, always headless, `args` refused.
- **Validation:** exactly one of `run` (≤ 64 KiB) and `exec`; `env` keys `^(FLEET|ARG)_[A-Z0-9_]+$` (≤ 64, ≤ 256 KiB); `dir` clean under `/workspace/` (`CLAUDE_FLEET_BROKER_SCRIPT_ROOT`, tests only); `timeoutMs` 5 000–7 200 000.
- **`exec` check:** the real path is under `/opt/`, every component from `/opt` down is owned by uid 0 and not group- or world-writable, and the file is a regular file with an exec bit.
- **Process:** `run` → `/bin/bash -c <run> fleet-script`; no PTY; stdin `/dev/null`; `Setsid`; cwd `dir` (0700); env = broker env + `CLAUDE_FLEET_BROKER_SESSION_ID`, `FLEET_SCRATCH`, `env`.
- **Deadline:** SIGTERM to the group, then SIGKILL after 5 s, and `timedOut`.
- **Exit:** the group gets SIGKILL and the pipes get 2 s; the exit code is 128+n when signalled.
- **Other frames:** `ATTACH`/`INPUT`/`RESIZE` are refused (`script session`). An ended script session is removed 1 h after it ended unless released.
```

- [ ] **Step 2: Update §7 Host automations.**
- Header comment and *Validation and refusals*: replace the script-step refusal sentence with:
  > script steps run only in the hosted workspace and only as `path: /opt/…` or `loadout: <id>@<version>` + `file:` (D178); inline `run` (`steps[i].script.run: inline scripts are not available on a remote host; use path: /opt/… or loadout: <id>@<version> with file:`), `runIn: host` and `secrets` are refused.
- *Run-time gates*: drop "and `execScript`" from the throwing hooks.
- *Workspace deps*: add "`automationsWorkspace` is the hosted workspace; `emitNotify` → `inbox.host.notifyFromAutomation` (D183)".
- Add a **Script steps** bullet (D178–D184). It summarises:
  - the trust model (the bytes that start are reviewed; same-uid interference accepted);
  - dispatch: gate wait, `features` check and its message, lease fence, no owner row, `CREATE` as above with `dir` `/workspace/automations/<automationId>`;
  - polling with `freshState`, `RESULT {release}`, interrupted → `HOST_RESTART_ERROR` and the one re-run via `hostDrain.ts`, `missing`, the 30 s backstop;
  - detail `via: workspace` + `source`;
  - re-runs must be idempotent.
- Add a **Loadout scripts** paragraph after *Pinned loadouts* (D179): the env (`FLEET_LOADOUTS_REPO`/`_API` read by fleet-host too), the in-process token, the D161 resolve, in-memory tar, version and file checks, the cache and prefetch, and the log `host-config script fetch failed`.
- In the env table, note that both pods read `FLEET_LOADOUTS_REPO` and `FLEET_LOADOUTS_API`.
- In *GitHub App credentials*, add a fourth client: "loadout scripts (D179): the holder mints `contents: read` on the loadouts repo in-process".

- [ ] **Step 3: Update §6/§8 automations.**
- *Script steps*: add "On a remote host: `path` / `loadout`+`file` forms, `ResolveCtx.remote` (D185)".
- *On a remote host*: replace "Only fresh prompt steps to the hosted workspace run there: script steps, live steps…" with "Fresh prompt steps and path/loadout script steps run in the hosted workspace: inline scripts, live steps…".
- *Remote automations in the tab*: the detail lists script steps (`scriptSourceLabel`).
- D-list: append
  - **D178** what a remote script may run;
  - **D179** host-resolved loadout scripts;
  - **D180** broker script sessions;
  - **D181** `RESULT` and `features`;
  - **D182** dispatch;
  - **D183** output contract and `emitNotify`;
  - **D184** hosted workspace only;
  - **D185** desktop acceptance;
  - **D186** git-sync mirrored, no second repo.
- D135 reads: "definitions validate with `remote: true`; `source` kept".

- [ ] **Step 4: Update §9 security**, adding a bullet:
  > **Remote script steps run reviewed bytes, not workspace files** (D178, D180). The script runs as uid 1000 like sessions, so a session can interfere with a run but can't choose what starts; the host container never runs scripts; a viewer can't send `script` or `RESULT` (the hub builds `CREATE` and whitelists frames).

  Also update the source-tree listing: `hostScriptExec.ts`, `loadoutScript.ts`.

- [ ] **Step 5: Run the full gate**

```bash
cd broker && go test -race ./... && cd ..
npx vitest run
npx tsc --noEmit -p tsconfig.node.json
npx tsc --noEmit -p tsconfig.web.json
npx tsc -p tsconfig.host.json
npm run build
```
Expected: all pass. `npm run build` may be environment-blocked (see memory `run-unit-tests-env`). If it is, say so in the PR and rely on CI.

- [ ] **Step 6: Commit**

```bash
git -C <worktree> add docs/SPEC.md
git -C <worktree> commit -m "docs(spec): script steps on remote hosts (D178–D186)"
```

---

## After merge (not tasks in this repo)

- **Runner image:** the broker change ships in the runner image, so republish it. Workspace pods need a recreate before `features: ["script"]` appears.
- **Platform-ops (Work):**
  - mirror `loadouts/git-sync/` 1.0.0 into `SumerSports/claude-fleet-loadouts` (D186), or bake `/opt/fleet-agent/bin/fleet-git-sync.sh` (root-owned, 0755) meanwhile;
  - pin `git-sync-sumer`;
  - add the host-config automation from the spec's Appendix A;
  - set `FLEET_LOADOUTS_REPO`/`_API` on the host pod if they're non-default.
- **Live check:** spec Appendix A.

## Self-review

- **Spec coverage:**
  - forms and refusals: Tasks 6 and 7;
  - loadout resolution and cache: Task 9; prefetch: Task 11;
  - broker script mode, exec check, deadline and leftovers: Tasks 2–4;
  - `RESULT` and `features`: Tasks 1, 4 and 5;
  - dispatch, drain and re-run: Tasks 10 and 11 (`hostDrain.ts` unchanged because the session id keeps the `auto-<runId>-<step>` shape);
  - `emitNotify` and notices: Task 11;
  - desktop acceptance and display: Task 12;
  - SPEC: Task 13;
  - git-sync mirror: After merge.
- **Types:**
  - `BrokerScriptSpec` and `BrokerScriptResult` (Task 5) are used in Task 10;
  - `execScript` opts `runId`, `stepId`, `def` and the result's `via`/`source` (Task 8) are used in Task 10;
  - `LoadoutScripts.get({loadout, file})` (Task 9) is used in Tasks 10 and 11;
  - `fakeBroker().finishScript`, `.scripts` and `created[i].script` (Task 5) are used in Tasks 10 and 11;
  - Go `ScriptSpec`, `ScriptConfig`, `Result` and `ScriptResult` (Task 3) are used in Task 4.
- **Known limits, accepted and documented:**
  - same-uid interference with a running script;
  - a tag moved after the first fetch is not seen until fleet-host restarts;
  - output of a script whose holder died mid-run is lost (the run is `interrupted`, as for fresh steps);
  - a session holding `/shared/.git-sync.lock` can stall git-sync, which then exits 10 each run.
