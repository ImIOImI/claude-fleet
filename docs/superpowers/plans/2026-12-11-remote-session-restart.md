# Remote Session Restart Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a remote workspace, a `session`-tier viewer can Refresh a live tab (restart claude on the host with `--resume` of the same conversation), Resume a tab whose claude ended, and Join an ended session someone left on the host and resume it. Every viewer of that broker id follows along under the same id.

**Architecture:**
- **Broker (Go).** No code change. CLOSE already removes a dead session from the map, and CREATE under the freed id then works. Two characterization tests pin that, including the exact wire path the host uses: a fresh connection ATTACHes, CLOSEs and CREATEs.
- **fleet-host.**
  - `BrokerOps.close(id)`: ATTACH + CLOSE on a fresh broker connection.
  - `AttachHub.createSession`: the CREATE body moves out of `Viewer.create`, so a viewer CREATE and a restart share the owner row, attribution, MCP args, drain re-check and release-on-failure.
  - `AttachHub` keeps a set of open viewers, so it can find channels on retired, ended taps.
  - `AttachHub.restart`: a per-id lock plus a 2 s replay window. It resolves the conversation from `session_owners`, sends ENDED `restarted` to every viewer channel on the id, detaches the live upstream, closes, and re-CREATEs.
  - `sessions:restart` RPC (`restartRpc.ts`, tier `session`). New RPC errors: `RpcConflictError` → 409 and `RpcFailedError` → 500 with its message.
- **Desktop main.**
  - `remote:restartSession` IPC: one `RemoteClient.rpc` call, 15 s, with error kinds and redaction.
  - `attachRemotePty` passes an ENDED reason of `restarted` through `PtyHandle.endReason`, so `pty:end` carries `{ reason: 'restarted' }`.
- **Renderer.**
  - Pure rules in `remoteView.ts`, `signedOutView.ts` and `refreshQueue.ts`.
  - `TerminalPane` shows Refresh on remote tabs at the `session` tier, and Join… lists ended sessions.
  - `TerminalSession`:
    - routes a ready refresh to `remote:restartSession`;
    - on a `restarted` end, reattaches with no card after the per-tab jitter, ignoring `resumeOf`;
    - the remote ended card offers Resume conversation and Start new session by tier.

**Tech Stack:** TypeScript (Node 22: fleet-host, Electron main, React renderer), vitest, Go 1.22 broker (`go test -race`).

**Spec:** `docs/superpowers/specs/2026-12-11-remote-session-restart-design.md` (owner-approved 2026-12-11, decisions D187–D193).

## Global Constraints

Every task's requirements include this section.

- **Worktree only.** Work in `/workspace/claude-fleet/.claude/worktrees/remote-restart` (branch `feat/remote-session-restart`). Never `cd /workspace/claude-fleet`: that is the stale main checkout, on another branch. Use absolute paths or `git -C /workspace/claude-fleet/.claude/worktrees/remote-restart`.
- **Test environment (once, before Task 2).** The shared base `node_modules` is ABI-broken; give the worktree its own:
  ```bash
  cd /workspace/claude-fleet/.claude/worktrees/remote-restart
  npm ci --ignore-scripts --no-audit --no-fund
  printf 'electron-stub' > node_modules/electron/path.txt
  mkdir -p node_modules/electron/dist && touch node_modules/electron/dist/electron-stub
  ```
  Never install into `/workspace/claude-fleet/node_modules`.
- **Go toolchain:** `export PATH=/usr/local/go/bin:$PATH` (that is where `go` lives in this container; `~/toolchains/go/bin` does not exist).
- **Typecheck gates.** Run all three configs separately; `npm run typecheck` short-circuits after the first failure:
  - `npx tsc --noEmit -p tsconfig.node.json`
  - `npx tsc --noEmit -p tsconfig.web.json`
  - `npx tsc -p tsconfig.host.json` (that config already sets `noEmit`)

  Some errors predate this work in this container (e.g. `@xterm/addon-webgl` missing). Record the baseline count before Task 2, and each task must not add to it.
- **Comments** must be terse and only for a non-obvious why. No ticket refs and no narrative (`.claude/rules/review-conventions.md`).
- **The host enforces everything.** Renderer flags are UX. Tier, ownership, conversation resolution and refusals live in fleet-host.
- **The conversation is never named by the desktop** (D189). `sessions:restart` takes only `[id, { fresh? }]`. The claude id comes from `session_owners`, or a host-minted v4 UUID for `fresh`.
- **Local tabs are unchanged.** Their Refresh still uses `resolveTabBusy`/`resolveResumeTarget` plus close and resume, and their ended card still shows a single **Start new session**.
- **Commits:** one per task, message as given, ending with a blank line and then `Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>`. Do not push.

---

## Spec deviations

The spec was checked against the code. These adaptations are binding for the tasks below:

1. **Headless detection.** Broker `LIST` (`SessionInfo`) carries no `headless` flag; only `STATE` does. The hub gains a `headless(id)` option, wired in `main.ts` to the drain gate's last `STATE` (`gate.last()`), plus the `auto-` id prefix check in the hub. Against a legacy broker that sends no `STATE`, only the `auto-` prefix guards; every headless session fleet-host creates is `auto-*` anyway.
2. **The live upstream must be detached before CLOSE.** The broker allows one writer per session. A fresh connection's ATTACH of a session the hub's tap holds answers `session: already attached` (`session.go` `Attach`). So after notifying viewers, `restart` awaits `tap.shutdown()` (DETACH) and only then calls `ops.close`. The fake broker's `close` refuses a held live session the same way, so a test proves the order.
3. **ATTACH and CREATE wait for an in-flight restart** (`AttachHub.restartSettled(id)`). Without this, a viewer reattaching after ENDED `restarted`, or any ATTACH racing the restart, can claim the old session's writer and make `ops.close` fail, or land on the dying session. The spec doesn't mention it.
4. **`RpcFailedError` (500, keeps its message) is added alongside `RpcConflictError`.** `dispatchRpc` redacts every other 500 to `internal error`, which would drop the spec's `restart failed: <broker error>`.
5. **The owner row on restart only appears for `fresh`.** `session_owners` has primary key `(broker_session_id, session_id)` with `ON CONFLICT DO NOTHING`. A resume restart uses the same broker id and the same claude id it just read from that table, so the row exists and no row is added. D191's "writes an owner row for the restarter" therefore holds for `fresh` restarts (a new claude id) only. The in-memory owner still becomes the restarter in both cases, and `--settings` attribution still credits the restarter's commits.
6. **`remoteEndKind` lives in `signedOutView.ts`**, not `remoteView.ts`. `TabEnd` gains `{ kind: 'restarted' }`, which takes precedence over drain and blocks.
7. **`remote:restartSession` doesn't use `FederatedReader.act`.** `act` requires the action-ledger payload (`requestId`) and `parseActionReply`. The handler lives in `remoteIpc.ts` next to `remote:liveSessions`. It checks the bookmark via `backend.sources()` (`state === 'running'`, else `failed` with no request), then calls `RemoteClient.rpc('sessions:restart', …, { timeoutMs: 15_000 })`. An older host answers 404, which maps to `failed` with the fixed text "This host can't restart sessions yet; update fleet-host."
8. **An ended tab restarts itself.** Its pty stream already ended on the natural ENDED, so the host's ENDED `restarted` never reaches the renderer. After a successful Resume conversation or Start new session from the card, `TerminalSession` bumps its own epoch, with `resumeOf` ignored as for a `restarted` end. A live tab's Refresh relies on the ENDED `restarted` that its own channel receives.
9. **`paneRules.canRestart` is `true` for local panes.** They always had Refresh, so one flag drives the ⋮ item. Remote panes get `tier === 'session'`, as specified.
10. **`BrokerClient.closeChannel` now resolves with the CLOSED reply** (it resolved `void`), so `ops.close` can report a broker refusal. Existing callers ignore the value.
11. **The published check runs for resume restarts only.** A freshly minted v4 UUID can't be published. An owner-row or pin lookup that throws is 503 `sessions unavailable`.
12. **A failed CREATE after the CLOSE drops the in-memory owner,** since the broker session is gone.
13. **The broker needs no Go change.** CLOSE of a dead session followed by CREATE under the same id already works (verified 2026-12-11). Task 1's tests are characterization tests and pass on first run, so there is no red step.

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `broker/internal/session/manager_test.go` | modify | Pin: CLOSE drops a dead session, then CREATE under the id succeeds. |
| `broker/internal/server/server_test.go` | modify | Pin the wire path `ops.close` uses: a fresh connection ATTACHes a dead session, CLOSEs it, then CREATEs. |
| `src/main/broker.ts` | modify (`closeChannel`, ~line 502) | Resolve with the `CLOSED` reply. |
| `src/main/broker.test.ts` | modify | `closeChannel` reply test. |
| `src/host/brokerOps.ts` | modify (`BrokerOps`, `brokerOps()`) | `close(id)`: ATTACH + CLOSE on a fresh connection; "no such session" counts as closed. |
| `src/host/testFakes.ts` | modify (`fakeBroker`) | `close` op (refuses a held live session), `closes`, `end(id)`, `dead` sessions in `list`. |
| `src/host/attachHub.ts` | modify | `createSession`, `ownerClaim` on the hub; viewer set; `SessionTap.size`; `Viewer.dropSession`; `restart`, `restartSettled`, `RestartError`, new options. |
| `src/host/attachHub.test.ts` | modify | createSession, viewer-set and restart suites. |
| `src/host/broker.integration.test.ts` | modify | `ops.close` and `hub.restart` against the real broker (runs when `FLEET_BROKER_BIN` is set). |
| `src/host/rpc.ts` | modify | `RpcConflictError` (409) and `RpcFailedError` (500 with message). |
| `src/host/rpc.test.ts` | modify | Mapping tests. |
| `src/host/restartRpc.ts` | create | `sessions:restart` channel: strict args, maps `RestartError` codes to RPC errors. |
| `src/host/restartRpc.test.ts` | create | Tier, args, error mapping. |
| `src/host/main.ts` | modify (hub options ~214–227, rpc map ~246–251) | `headless`, `latestSessionOf`; register `restartRpcChannels(hub)`. |
| `src/host/main.test.ts` | modify | `POST /rpc/sessions:restart` wiring. |
| `src/host/testHost.ts` | modify | Register `restartRpcChannels(hub)`, return `hub` (desktop tests). |
| `src/preload/remoteTypes.ts` | modify | `PtyEndReason` + `'restarted'`; `RemoteRestartOptions`, `RemoteRestartErr`, `RemoteRestartResult`. |
| `src/preload/index.ts` | modify (types import/export ~20/35, `remote` api ~867) | `remote.restartSession`. |
| `src/main/remoteIpc.ts` | modify | `remote:restartSession` handler, `REMOTE_CHANNELS`. |
| `src/main/remoteIpc.test.ts` | modify | Handler tests; harness gets `sources`. |
| `src/main/remoteAttach.ts` | modify | Remember the ENDED reason; `endReason` → `'restarted'`. |
| `src/main/remoteAttach.test.ts` | modify | Restarted end over a real test host. |
| `src/renderer/src/signedOutView.ts` | modify | `TabEnd` `restarted`; `remoteEndKind`. |
| `src/renderer/src/signedOutView.test.ts` | modify | Restarted end tests. |
| `src/renderer/src/remoteView.ts` | modify | `paneRules.canRestart`, `joinableSessions` (ended rows, live first), `joinLabel`, `endedCardView`, `refreshNotice`, `restartErrorText`, `attachResumeTarget`. |
| `src/renderer/src/remoteView.test.ts` | modify | paneRules shape, join ordering, card and notice rules. |
| `src/renderer/src/components/refreshQueue.ts` | modify | `refreshVia(remote)`. |
| `src/renderer/src/components/refreshQueue.test.ts` | modify | `refreshVia` test. |
| `src/renderer/src/components/TerminalSession.tsx` | modify | Remote refresh path, `restarted` reattach, remote ended card, refresh notice, `canRestart` prop. |
| `src/renderer/src/components/TerminalPane.tsx` | modify | Refresh on `canRestart`; Join… ended rows; pass `canRestart`. |
| `src/renderer/src/styles.css` | modify | `.session-restart-notice`, join dots. |
| `docs/SPEC.md` | modify | §6 *Remote*, §6 *PTY* (*Remote attach*), §7 *Remote host*, §8 *Remote panes*, §9, §11 *Remote host: what remains*. |

---

## Task 1: Broker characterization tests (CLOSE dead → CREATE same id)

**Files:**
- Modify: `broker/internal/session/manager_test.go` (append after `TestManager_CloseDropsAndKills`, ~line 278)
- Modify: `broker/internal/server/server_test.go` (append at end of file)

**Interfaces:**
- Consumes: `Manager.Create`, `Manager.Close`, `Manager.Get`, `ErrIDInUse` (`manager.go`); `startTestServerWithPath`, `expectFrame`, `readUntilFrame` (`server_test.go`); `proto.CreateRequest{ID,Cols,Rows,Args}`, `proto.AttachRequest`, `proto.ChannelRequest`, `proto.AttachResponse`, `proto.ChannelResponse`, `proto.CreateResponse`.
- Produces: nothing new (tests only).

- [ ] **Step 1: Write the manager test.** Append to `broker/internal/session/manager_test.go`:

```go
// The host's restart (sessions:restart) relies on this: a dead session
// stays listed until Close, and Close frees its id for a new Create.
func TestManager_CloseDeadThenRecreateSameID(t *testing.T) {
	mgr := NewManager(ManagerConfig{ClaudeExec: "/bin/true", RingBufBytes: 1024})
	defer mgr.CloseAll()
	dead, err := mgr.Create("tab-1", 80, 24, nil)
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	select {
	case <-dead.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("session never exited")
	}
	if mgr.Get("tab-1") == nil {
		t.Fatal("a dead session should stay listed until Close")
	}
	if _, err := mgr.Create("tab-1", 80, 24, nil); err != ErrIDInUse {
		t.Fatalf("Create over a dead session: got %v, want ErrIDInUse", err)
	}
	mgr.Close("tab-1")
	again, err := mgr.Create("tab-1", 80, 24, []string{"--resume", "x"})
	if err != nil {
		t.Fatalf("Create after Close: %v", err)
	}
	if again == dead {
		t.Fatal("Create after Close returned the dead session")
	}
}
```

- [ ] **Step 2: Write the server test.** Append to `broker/internal/server/server_test.go`:

```go
// The wire path of fleet-host's BrokerOps.close: a fresh connection
// ATTACHes a dead session (ok + ENDED), CLOSEs it, and the id is free.
func TestServer_CloseDeadSessionFromFreshConnThenCreate(t *testing.T) {
	conn, sockPath, cleanup := startTestServerWithPath(t)
	defer cleanup()

	// cat of /dev/null exits at once: a dead session that stays listed.
	_ = proto.WriteJSONFrame(conn, proto.FrameCreate, proto.CreateRequest{ID: "tab", Cols: 80, Rows: 24, Args: []string{"/dev/null"}})
	expectFrame(t, conn, proto.FrameCreated)
	_ = proto.WriteJSONFrame(conn, proto.FrameAttach, proto.AttachRequest{ID: "tab", Channel: 1})
	expectFrame(t, conn, proto.FrameAttached)
	readUntilFrame(t, conn, proto.FrameEnded)
	_ = proto.WriteJSONFrame(conn, proto.FrameDetach, proto.ChannelRequest{Channel: 1})
	readUntilFrame(t, conn, proto.FrameDetached)

	c2, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c2.Close()
	_ = proto.WriteJSONFrame(c2, proto.FrameAttach, proto.AttachRequest{ID: "tab", Channel: 1})
	var att proto.AttachResponse
	_ = json.Unmarshal(expectFrame(t, c2, proto.FrameAttached), &att)
	if !att.OK {
		t.Fatalf("ATTACH of a dead session: %+v", att)
	}
	readUntilFrame(t, c2, proto.FrameEnded)
	_ = proto.WriteJSONFrame(c2, proto.FrameClose, proto.ChannelRequest{Channel: 1})
	var closed proto.ChannelResponse
	_ = json.Unmarshal(readUntilFrame(t, c2, proto.FrameClosed), &closed)
	if !closed.OK {
		t.Fatalf("CLOSE of a dead session: %+v", closed)
	}

	_ = proto.WriteJSONFrame(c2, proto.FrameCreate, proto.CreateRequest{ID: "tab", Cols: 80, Rows: 24})
	var created proto.CreateResponse
	_ = json.Unmarshal(readUntilFrame(t, c2, proto.FrameCreated), &created)
	if !created.OK {
		t.Fatalf("CREATE after CLOSE: %+v", created)
	}
}
```

(`net`, `encoding/json` and `proto` are already imported in `server_test.go`.)

- [ ] **Step 3: Run the tests.**

```bash
export PATH=/usr/local/go/bin:$PATH
cd /workspace/claude-fleet/.claude/worktrees/remote-restart/broker && go test -race -run 'CloseDead' ./internal/session/ ./internal/server/
```
Expected: `ok` for both packages. These are characterization tests and pass on first run (deviation 13). If either fails, stop: the host design below depends on this behavior.

- [ ] **Step 4: Run the full broker suites.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart/broker && go test -race ./internal/session/ ./internal/server/
```
Expected: `ok` for both.

- [ ] **Step 5: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add broker/internal/session/manager_test.go broker/internal/server/server_test.go
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
test(broker): pin CLOSE of a dead session then CREATE under the same id

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 2: `BrokerOps.close` and the fake broker

**Files:**
- Modify: `src/main/broker.ts:502-507` (`closeChannel`), and add an exported `ChannelResponse` interface next to `AttachResponse` (~line 146)
- Modify: `src/main/broker.test.ts` (new `describe` after `drain frames`, which ends ~line 283)
- Modify: `src/host/brokerOps.ts:31-43` (`BrokerOps`), `:65-129` (`brokerOps()`)
- Modify: `src/host/testFakes.ts:14-110` (`FakeSession`, `fakeBroker`)
- Modify: `src/host/broker.integration.test.ts` (new `it` inside `describe.runIf(BIN)`)

**Interfaces:**
- Consumes: `BrokerClient.attachSession(id, channel): Promise<AttachResponse>`, `withClient(endpoint, fn)`, `UPSTREAM_CHANNEL`.
- Produces:
  - `export interface ChannelResponse { channel: number; ok: boolean; error?: string }` (`src/main/broker.ts`)
  - `BrokerClient.closeChannel(channel: number): Promise<ChannelResponse>`
  - `BrokerOps.close(id: string): Promise<{ ok: boolean; error?: string }>`
  - `fakeBroker(...)` adds: `ops.close`, `closes: string[]`, `end(id: string): void`; `FakeSession.dead: boolean`.

- [ ] **Step 1: Write the failing client test.** Append to `src/main/broker.test.ts`:

```ts
describe('CLOSE', () => {
  it('closeChannel resolves with the CLOSED reply', async () => {
    const { client, toClient, fromClient } = pair();
    const p = client.closeChannel(1);
    toClient.write(encodeFrame(FrameType.CLOSED, Buffer.from('{"channel":1,"ok":false,"error":"channel not attached"}')));
    expect(await p).toEqual({ channel: 1, ok: false, error: 'channel not attached' });
    expect(JSON.parse(fromClient.at(-1)!.subarray(5).toString())).toEqual({ channel: 1 });
  });
});
```

- [ ] **Step 2: Write the failing integration test.** In `src/host/broker.integration.test.ts`, add inside `describe.runIf(BIN)(…)`, after the first `it`:

```ts
  it('ops.close kills a live session and drops a dead one; a missing id counts as closed', async () => {
    const ops = brokerOps(socket);
    expect(await ops.create('cl1', 80, 24, [])).toMatchObject({ ok: true });
    expect(await ops.close('cl1')).toEqual({ ok: true });
    expect(await ops.list()).not.toContainEqual(expect.objectContaining({ id: 'cl1' }));
    expect(await ops.create('cl1', 80, 24, [])).toMatchObject({ ok: true });
    const c = new BrokerClient(socket);
    await c.ready();
    try {
      await c.attachSession('cl1', 3);
      c.sendInput(3, Buffer.from('\x04'));
      await expect.poll(async () => (await ops.list()).find((s) => s.id === 'cl1')?.alive, { timeout: 5000 }).toBe(false);
    } finally {
      c.close();
    }
    expect(await ops.close('cl1')).toEqual({ ok: true });
    expect(await ops.create('cl1', 80, 24, [])).toMatchObject({ ok: true });
    expect(await ops.close('cl1')).toEqual({ ok: true });
    expect(await ops.close('never-existed')).toEqual({ ok: true });
  });
```

- [ ] **Step 3: Run them to verify they fail.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/main/broker.test.ts src/host/broker.integration.test.ts
```
Expected: `closeChannel resolves with the CLOSED reply` FAILS (`expected undefined to deeply equal {...}`). The integration file is skipped unless `FLEET_BROKER_BIN` is set. To run it locally:

```bash
export PATH=/usr/local/go/bin:$PATH
cd broker && CGO_ENABLED=0 go build -o /tmp/broker ./cmd/broker
cd .. && FLEET_BROKER_BIN=/tmp/broker npx vitest run src/host/broker.integration.test.ts
```
Expected: a type error or `ops.close is not a function`.

- [ ] **Step 4: Implement `closeChannel`.** In `src/main/broker.ts`, after `interface AttachResponse { … }` add:

```ts
export interface ChannelResponse {
  channel: number;
  ok: boolean;
  error?: string;
}
```

Replace `closeChannel`:

```ts
  async closeChannel(channel: number): Promise<ChannelResponse> {
    const payload = await this.rpc(
      { type: FrameType.CLOSE, payload: Buffer.from(JSON.stringify({ channel }), 'utf8') },
      FrameType.CLOSED
    );
    return JSON.parse(payload.toString('utf8')) as ChannelResponse;
  }
```

- [ ] **Step 5: Implement `BrokerOps.close`.** In `src/host/brokerOps.ts`, add to `interface BrokerOps` after `create`:

```ts
  /** CLOSE on a fresh connection: kills a live session or drops a dead one; a missing one counts as closed. The session must not be attached elsewhere. */
  close(id: string): Promise<{ ok: boolean; error?: string }>;
```

In `brokerOps()`, add after `create: …`:

```ts
    close: (id) =>
      withClient(endpoint, async (c) => {
        const a = await c.attachSession(id, UPSTREAM_CHANNEL);
        if (!a.ok) return /no such session/i.test(a.error ?? '') ? { ok: true } : { ok: false, error: a.error ?? 'attach failed' };
        const r = await c.closeChannel(UPSTREAM_CHANNEL);
        return r.ok ? { ok: true } : { ok: false, error: r.error ?? 'close failed' };
      }),
```

- [ ] **Step 6: Extend the fake broker.** In `src/host/testFakes.ts`:

Add `dead: boolean;` to `FakeSession` (after `detached: number;`). In `add`:

```ts
    const s: FakeSession = { handlers: null, inputs: [], resizes: [], closed: false, detached: 0, dead: false };
```

Next to `const killed: number[] = [];` add `const closes: string[] = [];`. In `ops`, add after `create`:

```ts
    async close(id) {
      closes.push(id);
      const s = sessions.get(id);
      // As the real broker: a fresh connection can't ATTACH a live session another connection holds.
      if (s?.handlers && !s.dead) return { ok: false, error: 'session: already attached' };
      sessions.delete(id);
      return { ok: true };
    },
```

In `list`, replace the non-script branch:

```ts
      return [...sessions.keys()].map((id) => {
        const sc = scripts.get(id);
        const s = sessions.get(id)!;
        if (!sc) return { id, alive: !s.closed && !s.dead };
        return { id, alive: sc.result == null, ...(sc.result?.ended ? { ended: sc.result.ended } : {}) };
      });
```

In the returned object add `closes,` after `killed,` and:

```ts
    /** claude exits: the upstream gets ENDED and the session stays listed, dead. */
    end: (id: string) => {
      const s = sessions.get(id)!;
      s.dead = true;
      const h = s.handlers;
      s.handlers = null;
      h?.onEnded();
    },
```

- [ ] **Step 7: Run the tests to verify they pass.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/main/broker.test.ts src/host/attachHub.test.ts src/host/rpc.test.ts src/host/main.test.ts
FLEET_BROKER_BIN=/tmp/broker npx vitest run src/host/broker.integration.test.ts
npx tsc -p tsconfig.host.json && npx tsc --noEmit -p tsconfig.node.json
```
Expected: all pass, and no new type errors over the baseline.

- [ ] **Step 8: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/main/broker.ts src/main/broker.test.ts src/host/brokerOps.ts src/host/testFakes.ts src/host/broker.integration.test.ts
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
feat(host): BrokerOps.close closes a live or dead session on a fresh connection

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 3: `AttachHub.createSession` refactor and the viewer set

**Files:**
- Modify: `src/host/attachHub.ts` (constants ~line 33; `AttachHub` class ~211–290; `Viewer.dispose` ~412–418; `Viewer.ownerClaim`/`create` ~530–587)
- Modify: `src/host/attachHub.test.ts` (import line 1; new `describe` after `CREATE records the owner from the principal`)

**Interfaces:**
- Consumes: `ownerOfIdentity`, `withAttribution`, `ownerKey`, `AttachHub.recordOwner/releaseOwner/createArgs/draining/setOwner/log/now`.
- Produces:
  - `export const OWNER_REFUSED_ERROR = 'could not record the session owner'`
  - `AttachHub.createSession(principal: Principal, id: string, c: { args: string[]; sessionId: string }, cols: number, rows: number, o?: { record?: boolean }): Promise<{ ok: boolean; error?: string }>`
  - `AttachHub.ownerClaim(principal: Principal, brokerSessionId: string, sessionId: string): OwnerClaim | null`
  - `AttachHub.forgetViewer(v: Viewer): void`, `AttachHub.viewerCount: number` (getter)

- [ ] **Step 1: Write the failing tests.** In `src/host/attachHub.test.ts` change line 1 to `import { describe, expect, it, vi } from 'vitest';`. Add after the `describe('CREATE records the owner from the principal', …)` block:

```ts
describe('AttachHub.createSession', () => {
  const ALICE = { identity: alice, tier: 'session' as const };

  it('writes the owner row, starts claude with attribution and makes the caller the CLOSE owner', async () => {
    const broker = fakeBroker([]);
    const claims: OwnerClaim[] = [];
    const hub = new AttachHub(broker.ops, { now: () => 42, recordOwner: async (c) => { claims.push(c); return true; } });
    const create = vi.spyOn(broker.ops, 'create');
    expect(await hub.createSession(ALICE, 'n', { args: ['--settings', RUNNER_HOOK_SETTINGS, '--resume', UUID], sessionId: UUID }, 100, 30)).toEqual({ ok: true });
    expect(claims).toEqual([{ brokerSessionId: 'n', sessionId: UUID, startedAt: 42, owner: ownerOfIdentity(alice) }]);
    expect(create).toHaveBeenCalledWith('n', 100, 30, ['--settings', SETTINGS_ARG, '--resume', UUID]);
    expect(hub.owners.get('n')).toBe('github:1');
  });

  it('record: false writes no row', async () => {
    const broker = fakeBroker([]);
    const claims: OwnerClaim[] = [];
    const hub = new AttachHub(broker.ops, { recordOwner: async (c) => { claims.push(c); return true; } });
    expect(await hub.createSession(ALICE, 'n', { args: [], sessionId: UUID }, 80, 24, { record: false })).toEqual({ ok: true });
    expect(claims).toEqual([]);
  });

  it('a broker refusal releases the row it wrote and sets no owner', async () => {
    const broker = fakeBroker(['n']);
    const released: OwnerClaim[] = [];
    const hub = new AttachHub(broker.ops, { recordOwner: async () => true, releaseOwner: async (c) => { released.push(c); } });
    expect(await hub.createSession(ALICE, 'n', { args: [], sessionId: UUID }, 80, 24)).toEqual({ ok: false, error: 'session id in use' });
    expect(released.map((c) => c.sessionId)).toEqual([UUID]);
    expect(hub.owners.has('n')).toBe(false);
  });

  it('an unrecordable owner or a failed row write refuses before the broker', async () => {
    const broker = fakeBroker([]);
    const hub = new AttachHub(broker.ops, { recordOwner: async () => { throw new Error('fenced off'); } });
    expect(await hub.createSession(ALICE, 'n', { args: [], sessionId: UUID }, 80, 24)).toEqual({ ok: false, error: 'could not record the session owner' });
    expect(await hub.createSession({ identity: person('-odd', 3), tier: 'session' }, 'n', { args: [], sessionId: UUID }, 80, 24))
      .toEqual({ ok: false, error: 'could not record the session owner' });
    expect(broker.created).toEqual([]);
  });
});

describe('viewer set', () => {
  it('holds every open viewer until it is disposed', async () => {
    const hub = new AttachHub(fakeBroker([]).ops);
    const v = hub.viewer({ identity: alice, tier: 'read' }, sinkRecorder().sink);
    expect(hub.viewerCount).toBe(1);
    await v.dispose();
    expect(hub.viewerCount).toBe(0);
  });
});
```

- [ ] **Step 2: Run to verify they fail.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/host/attachHub.test.ts
```
Expected: the new tests FAIL with `hub.createSession is not a function`, and `viewerCount` is `undefined`. Existing tests still pass.

- [ ] **Step 3: Implement.** In `src/host/attachHub.ts`:

After `export const DRAINING_CREATE_ERROR = …;` add:

```ts
export const OWNER_REFUSED_ERROR = 'could not record the session owner';
```

In `class AttachHub`, after `readonly draining: () => boolean;` add the field:

```ts
  private readonly openViewers = new Set<Viewer>();
```

Replace `viewer(…)` with:

```ts
  viewer(principal: Principal, sink: ViewerSink): Viewer {
    const v = new Viewer(this, principal, sink);
    this.openViewers.add(v);
    return v;
  }

  forgetViewer(v: Viewer): void {
    this.openViewers.delete(v);
  }

  get viewerCount(): number {
    return this.openViewers.size;
  }

  /** Only the verified principal names the owner; nothing in the frame does. */
  ownerClaim(principal: Principal, brokerSessionId: string, sessionId: string): OwnerClaim | null {
    try {
      return { brokerSessionId, sessionId, owner: ownerOfIdentity(principal.identity), startedAt: this.now() };
    } catch (err) {
      this.log?.log('error', 'session owner unusable', { id: brokerSessionId, error: err });
      return null;
    }
  }

  /** The CREATE a viewer frame and a restart share: owner row first (D116), then the broker. */
  async createSession(
    principal: Principal,
    id: string,
    c: { args: string[]; sessionId: string },
    cols: number,
    rows: number,
    o: { record?: boolean } = {}
  ): Promise<{ ok: boolean; error?: string }> {
    const claim = this.ownerClaim(principal, id, c.sessionId);
    if (!claim) return { ok: false, error: OWNER_REFUSED_ERROR };
    let recorded = false;
    try {
      recorded = (o.record ?? true) ? ((await this.recordOwner?.(claim)) ?? false) : false;
    } catch (err) {
      this.log?.log('error', 'session owner not recorded', { id, error: err });
      return { ok: false, error: OWNER_REFUSED_ERROR };
    }
    const args = this.createArgs(withAttribution(c.args, claim.owner));
    // The owner lookups await: a drain may have started since the first check.
    const r = this.draining() ? { ok: false, error: DRAINING_CREATE_ERROR } : await this.ops.create(id, cols, rows, args);
    if (r.ok) this.setOwner(id, ownerKey(principal.identity));
    else if (recorded) {
      await this.releaseOwner?.(claim).catch((err: Error) => this.log?.log('warn', 'session owner release failed', { id, error: err.message }));
    }
    return r;
  }
```

In `Viewer.dispose`, after `this.closed = true;` add `this.hub.forgetViewer(this);`.

Delete `Viewer.ownerClaim` (the private method at ~530–538). Replace `Viewer.create` with:

```ts
  private async create(req: Json): Promise<void> {
    const { id } = req;
    if (!validSessionId(id)) return this.reply(FrameType.CREATED, { id, ok: false, error: 'bad session id' });
    if (this.hub.draining()) return this.reply(FrameType.CREATED, { id, ok: false, error: DRAINING_CREATE_ERROR });
    const gated = hostCreateArgs(req.args);
    if (!gated) return this.reply(FrameType.CREATED, { id, ok: false, error: 'forbidden: unsupported create args' });
    let record = true;
    if (gated.fromViewer) {
      let pin: { ok: boolean; record: boolean };
      try {
        pin = await this.pinCheck(gated.sessionId);
      } catch (err) {
        this.hub.log?.log('error', 'session id lookup failed', { id, error: err });
        return this.reply(FrameType.CREATED, { id, ok: false, error: OWNER_REFUSED_ERROR });
      }
      if (!pin.ok) return this.reply(FrameType.CREATED, { id, ok: false, error: 'forbidden: unsupported session id' });
      record = pin.record;
    }
    const r = await this.hub.createSession(this.principal, id, gated, dim(req.cols, 80), dim(req.rows, 24), { record });
    this.reply(FrameType.CREATED, { id, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
  }
```

Keep the `ownerOfIdentity` import; `withAttribution` and `ownerKey` are now used by the hub.

- [ ] **Step 4: Run the tests to verify they pass.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/host/attachHub.test.ts src/host/server.test.ts src/host/main.test.ts src/main/remoteAttach.test.ts
npx tsc -p tsconfig.host.json
```
Expected: all pass, including every existing `CREATE args`, `a viewer-supplied claude id`, `CREATE records the owner` and drain test (behavior unchanged).

- [ ] **Step 5: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/host/attachHub.ts src/host/attachHub.test.ts
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
refactor(host): AttachHub.createSession shared CREATE path; hub keeps its open viewers

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 4: `AttachHub.restart`

**Files:**
- Modify: `src/host/attachHub.ts` (imports; options; `SessionTap`; `AttachHub`; `Viewer.attach`/`create`; new `Viewer.dropSession`)
- Modify: `src/host/attachHub.test.ts` (new `describe('AttachHub.restart (D187–D193)')`; extend import on line 4)
- Modify: `src/host/broker.integration.test.ts` (one `it`)

**Interfaces:**
- Consumes: `BrokerOps.close` and `fakeBroker().closes/end` (Task 2); `AttachHub.createSession` (Task 3); `claudeCreateArgs(resumeOf?, sessionId?)` (`src/main/claudeArgs.ts`); `randomUUID` (`node:crypto`).
- Produces:
  - `AttachHubOptions.latestSessionOf?: (brokerSessionIds: readonly string[]) => Promise<Map<string, string>>`
  - `AttachHubOptions.headless?: (id: string) => boolean`
  - `export const RESTART_REPLAY_MS = 2_000`
  - `export const AUTOMATION_RESTART_ERROR = "forbidden: automation sessions can't be restarted"`
  - `export type RestartRefusal = 'draining' | 'gone' | 'headless' | 'no-conversation' | 'published' | 'unavailable' | 'failed'`
  - `export class RestartError extends Error { readonly code: RestartRefusal }`
  - `export interface RestartResult { ok: true; replayed: boolean; fresh: boolean }`
  - `AttachHub.restart(id: string, principal: Principal, opts?: { fresh?: boolean }): Promise<RestartResult>` (throws `RestartError`)
  - `AttachHub.restartSettled(id: string): Promise<void>`

- [ ] **Step 1: Write the failing tests.** In `src/host/attachHub.test.ts` extend the import on line 4 with `RestartError`. Append:

```ts
describe('AttachHub.restart (D187–D193)', () => {
  const ALICE = { identity: alice, tier: 'session' as const };
  const BOB = { identity: bob, tier: 'session' as const };

  function rig(o: Partial<AttachHubOptions> = {}, sessions = ['tab']) {
    const broker = fakeBroker(sessions);
    const claims: OwnerClaim[] = [];
    const released: OwnerClaim[] = [];
    let t = 1_000;
    const hub = new AttachHub(broker.ops, {
      now: () => t,
      recordOwner: async (c) => { claims.push(c); return true; },
      releaseOwner: async (c) => { released.push(c); },
      latestSessionOf: async (ids) => new Map(ids.map((i) => [i, UUID] as [string, string])),
      pinState: async () => ({ owned: true, published: false, known: true }),
      ...o
    });
    const watch = async (id: string, channel: number, tier: Tier = 'read') => {
      const rec = sinkRecorder();
      const v = hub.viewer({ identity: bob, tier }, rec.sink);
      await v.receive(jsonFrame(FrameType.ATTACH, { id, channel }));
      return { rec, v };
    };
    return { broker, hub, claims, released, watch, advance: (ms: number) => void (t += ms) };
  }
  const endedOf = (rec: ReturnType<typeof sinkRecorder>) => rec.frames.filter((f) => f.type === FrameType.ENDED).map((f) => f.json);

  it('resumes the newest owner row: detaches, CLOSEs, then CREATEs the same id with --resume; the restarter owns CLOSE', async () => {
    const latestSessionOf = vi.fn(async (ids: readonly string[]) => new Map(ids.map((i) => [i, UUID] as [string, string])));
    const { broker, hub, claims, watch } = rig({ latestSessionOf });
    hub.setOwner('tab', 'github:2');
    const { rec } = await watch('tab', 3);
    const old = broker.sessions.get('tab')!;
    expect(await hub.restart('tab', ALICE)).toEqual({ ok: true, replayed: false, fresh: false });
    expect(latestSessionOf).toHaveBeenCalledWith(['tab']);
    expect(old.detached).toBe(1);
    expect(broker.closes).toEqual(['tab']);
    expect(broker.created).toEqual([{ id: 'tab', args: ['--settings', SETTINGS_ARG, '--resume', UUID] }]);
    expect(claims.map((c) => [c.brokerSessionId, c.sessionId, c.owner.login])).toEqual([['tab', UUID, 'alice']]);
    expect(hub.owners.get('tab')).toBe('github:1');
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'restarted' }]);
  });

  it('fresh mints a v4 claude id with --session-id and never reads owner rows', async () => {
    const latestSessionOf = vi.fn(async () => new Map<string, string>());
    const { broker, hub } = rig({ latestSessionOf });
    expect(await hub.restart('tab', ALICE, { fresh: true })).toEqual({ ok: true, replayed: false, fresh: true });
    const args = broker.created[0].args;
    expect(args.slice(0, 3)).toEqual(['--settings', SETTINGS_ARG, '--session-id']);
    expect(args[3]).toMatch(PINNED);
    expect(latestSessionOf).not.toHaveBeenCalled();
  });

  it('a dead session is closed and recreated; its viewers on the retired tap get ENDED restarted', async () => {
    const { broker, hub, watch } = rig();
    const { rec } = await watch('tab', 3);
    broker.end('tab');
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'exit' }]);
    await hub.restart('tab', ALICE);
    expect(endedOf(rec)).toEqual([{ channel: 3, reason: 'exit' }, { channel: 3, reason: 'restarted' }]);
    expect(broker.created.map((c) => c.id)).toEqual(['tab']);
    expect((await broker.ops.list()).find((s) => s.id === 'tab')?.alive).toBe(true);
  });

  it('every viewer on the id is detached; its channel is free and input never reaches the new session', async () => {
    const { broker, hub, watch } = rig();
    const a = await watch('tab', 3);
    const b = await watch('tab', 5, 'steer');
    await hub.restart('tab', ALICE);
    expect(endedOf(a.rec)).toEqual([{ channel: 3, reason: 'restarted' }]);
    expect(endedOf(b.rec)).toEqual([{ channel: 5, reason: 'restarted' }]);
    await b.v.receive(inputFrame(5, 'late'));
    expect(broker.sessions.get('tab')!.inputs).toEqual([]);
    await b.v.receive(jsonFrame(FrameType.ATTACH, { id: 'tab', channel: 5 }));
    expect(last(b.rec).json).toMatchObject({ channel: 5, ok: true });
  });

  it("CREATEs at the session's last viewer size, else 80x24", async () => {
    const { broker, hub, watch } = rig({}, ['tab', 'other']);
    const create = vi.spyOn(broker.ops, 'create');
    const { v } = await watch('tab', 3, 'steer');
    await v.receive(resizeFrame(3, 120, 40));
    broker.end('tab');
    await hub.restart('tab', ALICE);
    await hub.restart('other', ALICE);
    expect(create.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([['tab', 120, 40], ['other', 80, 24]]);
  });

  it('a concurrent call and one within 2 s are replayed; after that it restarts again', async () => {
    const { broker, hub, advance } = rig();
    const [a, b] = await Promise.all([hub.restart('tab', ALICE), hub.restart('tab', BOB)]);
    expect([a.replayed, b.replayed]).toEqual([false, true]);
    advance(1_999);
    expect(await hub.restart('tab', BOB)).toEqual({ ok: true, replayed: true, fresh: false });
    expect(broker.created).toHaveLength(1);
    advance(1);
    expect(await hub.restart('tab', BOB)).toEqual({ ok: true, replayed: false, fresh: false });
    expect(broker.created).toHaveLength(2);
  });

  it('an ATTACH that arrives mid-restart waits and lands on the new session', async () => {
    const { broker, hub } = rig();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const close = broker.ops.close.bind(broker.ops);
    broker.ops.close = async (id) => { await gate; return close(id); };
    const p = hub.restart('tab', ALICE);
    await new Promise((r) => setTimeout(r, 0));
    const rec = sinkRecorder();
    const attached = hub.viewer({ identity: bob, tier: 'read' }, rec.sink).receive(jsonFrame(FrameType.ATTACH, { id: 'tab', channel: 1 }));
    release();
    expect(await p).toMatchObject({ ok: true, replayed: false });
    await attached;
    expect(last(rec).json).toMatchObject({ channel: 1, ok: true });
    expect(broker.sessions.get('tab')!.handlers).not.toBeNull();
  });

  describe('refusals leave every viewer attached and close nothing', () => {
    const refused = async (r: ReturnType<typeof rig>, call: Promise<unknown>, code: string, message: string) => {
      await expect(call).rejects.toMatchObject({ code, message });
      await expect(call).rejects.toBeInstanceOf(RestartError);
      expect(r.broker.closes).toEqual([]);
      expect(r.broker.created).toEqual([]);
    };

    it('draining', async () => {
      const r = rig({ draining: () => true });
      const { rec } = await r.watch('tab', 3);
      await refused(r, r.hub.restart('tab', ALICE), 'draining', DRAINING_CREATE_ERROR);
      expect(endedOf(rec)).toEqual([]);
    });

    it('an id the broker does not list', async () => {
      const r = rig();
      await refused(r, r.hub.restart('nope', ALICE), 'gone', 'no such session');
    });

    it('a headless session or an auto- id', async () => {
      const r = rig({ headless: (id) => id === 'tab' });
      await refused(r, r.hub.restart('tab', ALICE), 'headless', AUTOMATION_RESTART_ERROR);
      const a = rig({}, ['auto-01JC0000000000000000000000-s1']);
      await refused(a, a.hub.restart('auto-01JC0000000000000000000000-s1', ALICE, { fresh: true }), 'headless', AUTOMATION_RESTART_ERROR);
    });

    it('no owner row and not fresh', async () => {
      const r = rig({ latestSessionOf: async () => new Map() });
      await refused(r, r.hub.restart('tab', ALICE), 'no-conversation', 'no-conversation');
    });

    it('a published conversation', async () => {
      const r = rig({ pinState: async () => ({ owned: false, published: true, known: false }) });
      await refused(r, r.hub.restart('tab', ALICE), 'published', 'forbidden: published session');
    });

    it('no owner store (no db:) or a failed lookup, unless fresh', async () => {
      const r = rig({ latestSessionOf: undefined });
      await refused(r, r.hub.restart('tab', ALICE), 'unavailable', 'sessions unavailable');
      const f = rig({ latestSessionOf: async () => { throw new Error('the host store is not open'); } });
      await refused(f, f.hub.restart('tab', ALICE), 'unavailable', 'sessions unavailable');
      const fresh = rig({ latestSessionOf: undefined, recordOwner: undefined });
      expect(await fresh.hub.restart('tab', ALICE, { fresh: true })).toMatchObject({ ok: true, fresh: true });
    });
  });

  it('a drain that starts during the owner write refuses the CREATE after the CLOSE and releases the row', async () => {
    let draining = false;
    const r = rig({ draining: () => draining, recordOwner: async () => { draining = true; return true; } });
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'draining', message: DRAINING_CREATE_ERROR });
    expect(r.broker.closes).toEqual(['tab']);
    expect(r.broker.created).toEqual([]);
    expect(r.released.map((c) => c.sessionId)).toEqual([UUID]);
  });

  it('a broker CREATE failure releases the row, drops the owner and reports the broker error', async () => {
    const r = rig();
    r.hub.setOwner('tab', 'github:2');
    r.broker.ops.create = async () => ({ ok: false, error: 'boom' });
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'failed', message: 'restart failed: boom' });
    expect(r.released.map((c) => c.sessionId)).toEqual([UUID]);
    expect(r.hub.owners.has('tab')).toBe(false);
  });

  it('a broker CLOSE failure reports it and CREATEs nothing', async () => {
    const r = rig();
    r.broker.ops.close = async () => ({ ok: false, error: 'nope' });
    await expect(r.hub.restart('tab', ALICE)).rejects.toMatchObject({ code: 'failed', message: 'restart failed: nope' });
    expect(r.broker.created).toEqual([]);
  });

  it('logs the restart with the restarter', async () => {
    const lines: string[] = [];
    const r = rig({ log: createLogger((l) => lines.push(l)) });
    await r.hub.restart('tab', ALICE);
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ level: 'info', msg: 'session restarted', id: 'tab', sessionId: UUID, fresh: false, by: 'alice' })
    );
  });
});
```

Add `AUTOMATION_RESTART_ERROR` to the import on line 4 as well. `inputFrame`, `resizeFrame`, `createLogger`, `PINNED`, `SETTINGS_ARG`, `UUID`, `bob`, `last` and `Tier` already exist in this file. `createLogger` lines are JSON with `level` and `msg` keys plus the fields (`src/host/log.ts`).

- [ ] **Step 2: Add the integration case.** In `src/host/broker.integration.test.ts`, inside `describe.runIf(BIN)`:

```ts
  it('hub.restart closes and re-CREATEs a live and a dead session under the same id', async () => {
    let t = 0;
    const ops = brokerOps(socket);
    const hub = new AttachHub(ops, { now: () => t, latestSessionOf: async (ids) => new Map(ids.map((i) => [i, '0b7e6c1e-1f6a-4c55-9c39-6f1f8d6c2a11'] as [string, string])) });
    const owner = { identity: person('owner', 1), tier: 'session' as const };
    const rec = sinkRecorder();
    const v = hub.viewer(owner, rec.sink);
    await v.receive(jsonFrame(FrameType.CREATE, { id: 'rs1', cols: 80, rows: 24 }));
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'rs1', channel: 1 }));
    expect(await hub.restart('rs1', owner)).toEqual({ ok: true, replayed: false, fresh: false });
    expect(rec.frames.some((f) => f.type === FrameType.ENDED && f.json?.reason === 'restarted')).toBe(true);
    expect((await ops.list()).find((s) => s.id === 'rs1')?.alive).toBe(true);
    await v.receive(jsonFrame(FrameType.ATTACH, { id: 'rs1', channel: 2 }));
    await v.receive(inputFrame(2, '\x04'));
    await expect.poll(async () => (await ops.list()).find((s) => s.id === 'rs1')?.alive, { timeout: 5000 }).toBe(false);
    t += 5_000;
    expect(await hub.restart('rs1', owner, { fresh: true })).toMatchObject({ ok: true, replayed: false, fresh: true });
    expect((await ops.list()).find((s) => s.id === 'rs1')?.alive).toBe(true);
    await v.dispose();
    await ops.close('rs1');
  });
```

- [ ] **Step 3: Run to verify they fail.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/host/attachHub.test.ts
```
Expected: the new `AttachHub.restart` tests FAIL (`hub.restart is not a function`; `RestartError` is not exported).

- [ ] **Step 4: Implement.** In `src/host/attachHub.ts`:

Imports, at the top:

```ts
import { randomUUID } from 'node:crypto';
```
and after the `frameGate.js` import:
```ts
import { claudeCreateArgs } from '../main/claudeArgs.js';
```

Constants after `OWNER_REFUSED_ERROR`:

```ts
/** A restart of the same id this soon after a successful one is answered as replayed (D187). */
export const RESTART_REPLAY_MS = 2_000;
export const AUTOMATION_RESTART_ERROR = "forbidden: automation sessions can't be restarted";

export type RestartRefusal = 'draining' | 'gone' | 'headless' | 'no-conversation' | 'published' | 'unavailable' | 'failed';

export class RestartError extends Error {
  constructor(
    readonly code: RestartRefusal,
    message: string
  ) {
    super(message);
    this.name = 'RestartError';
  }
}

export interface RestartResult {
  ok: true;
  replayed: boolean;
  fresh: boolean;
}
```

In `AttachHubOptions`, after `draining?: () => boolean;`:

```ts
  /** broker session id → the claude session of its newest owner row in the hosted workspace (D189); absent without db. */
  latestSessionOf?: (brokerSessionIds: readonly string[]) => Promise<Map<string, string>>;
  /** The broker's last STATE marks the session headless (automation fresh and script steps). */
  headless?: (id: string) => boolean;
```

In `SessionTap`, after `ended = false;`:

```ts
  /** The last size a viewer set; a restart CREATEs at it. */
  size: { cols: number; rows: number } | null = null;
```
and make `resize` record it:

```ts
  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    this.upstream?.resize(cols, rows);
  }
```

In `class AttachHub`, add fields after `readonly draining: () => boolean;`:

```ts
  readonly latestSessionOf: ((ids: readonly string[]) => Promise<Map<string, string>>) | undefined;
  readonly headless: (id: string) => boolean;
  private readonly restarts = new Map<string, Promise<RestartResult>>();
  private readonly recentRestarts = new Map<string, { at: number; fresh: boolean }>();
```
and in the constructor after `this.draining = …;`:

```ts
    this.latestSessionOf = opts.latestSessionOf;
    this.headless = opts.headless ?? (() => false);
```

Add these methods to `AttachHub` (after `createSession`):

```ts
  /** Resolves once an in-flight restart of `id` settles, so an ATTACH or CREATE lands on the new session. */
  restartSettled(id: string): Promise<void> {
    return this.restarts.get(id)?.then(() => undefined, () => undefined) ?? Promise.resolve();
  }

  /** Close the broker session `id` (live or dead) and CREATE it again under the same id (D187–D193). */
  async restart(id: string, principal: Principal, opts: { fresh?: boolean } = {}): Promise<RestartResult> {
    const inflight = this.restarts.get(id);
    if (inflight) return { ...(await inflight), replayed: true };
    const t = this.now();
    for (const [k, r] of this.recentRestarts) if (t - r.at >= RESTART_REPLAY_MS) this.recentRestarts.delete(k);
    const recent = this.recentRestarts.get(id);
    if (recent) return { ok: true, replayed: true, fresh: recent.fresh };
    const p = this.runRestart(id, principal, opts.fresh === true);
    this.restarts.set(id, p);
    try {
      const r = await p;
      this.recentRestarts.set(id, { at: this.now(), fresh: r.fresh });
      return r;
    } finally {
      this.restarts.delete(id);
    }
  }

  private async runRestart(id: string, principal: Principal, fresh: boolean): Promise<RestartResult> {
    if (this.draining()) throw new RestartError('draining', DRAINING_CREATE_ERROR);
    if (!(await this.ops.list()).some((s) => s.id === id)) throw new RestartError('gone', 'no such session');
    if (id.startsWith('auto-') || this.headless(id)) throw new RestartError('headless', AUTOMATION_RESTART_ERROR);
    const sessionId = fresh ? randomUUID() : await this.conversationOf(id);
    const dropped = [...this.openViewers].flatMap((v) => v.dropSession(id).map((d) => ({ v, ...d })));
    const live = this.taps.get(id);
    const size = live?.size ?? dropped.find((d) => d.tap.size)?.tap.size ?? { cols: 80, rows: 24 };
    for (const d of dropped) d.v.deliverEnded(d.channel, 'restarted');
    // The broker refuses a second connection's ATTACH while the tap holds the session.
    await live?.shutdown();
    const closed = await this.ops.close(id).catch((err: Error) => ({ ok: false, error: err.message }));
    if (!closed.ok) throw new RestartError('failed', `restart failed: ${closed.error ?? 'close failed'}`);
    const args = fresh ? claudeCreateArgs(undefined, sessionId) : claudeCreateArgs(sessionId);
    const r = await this.createSession(principal, id, { args, sessionId }, size.cols, size.rows);
    if (!r.ok) {
      this.dropOwner(id);
      if (r.error === DRAINING_CREATE_ERROR) throw new RestartError('draining', DRAINING_CREATE_ERROR);
      throw new RestartError('failed', `restart failed: ${r.error ?? 'create failed'}`);
    }
    this.log?.log('info', 'session restarted', { id, sessionId, fresh, by: principal.identity.login });
    return { ok: true, replayed: false, fresh };
  }

  /** The newest owner row's claude id; never one the desktop names (D189). */
  private async conversationOf(id: string): Promise<string> {
    if (!this.latestSessionOf) throw new RestartError('unavailable', 'sessions unavailable');
    let sessionId: string | undefined;
    let published = false;
    try {
      sessionId = (await this.latestSessionOf([id])).get(id);
      if (sessionId) published = (await this.pinState?.(sessionId))?.published ?? false;
    } catch (err) {
      this.log?.log('error', 'session lookup failed', { id, error: err });
      throw new RestartError('unavailable', 'sessions unavailable');
    }
    if (!sessionId) throw new RestartError('no-conversation', 'no-conversation');
    if (published) throw new RestartError('published', 'forbidden: published session');
    return sessionId;
  }
```

In `class Viewer`, add after `deliverNotice`:

```ts
  /** Forget every channel on session `id` without leaving its tap; the hub retires the tap itself. */
  dropSession(id: string): Array<{ channel: number; tap: SessionTap }> {
    const out: Array<{ channel: number; tap: SessionTap }> = [];
    for (const [channel, tap] of this.channels) {
      if (tap.id !== id) continue;
      this.channels.delete(channel);
      this.noticedAt.delete(channel);
      out.push({ channel, tap });
    }
    return out;
  }
```

In `Viewer.attach`, after the `if (!validSessionId(id) || !isChannel(channel)) { … }` block, add:

```ts
    await this.hub.restartSettled(id);
```

In `Viewer.create`, after the `validSessionId` line, add the same line:

```ts
    await this.hub.restartSettled(id);
```

- [ ] **Step 5: Run the tests to verify they pass.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/host/attachHub.test.ts src/host/server.test.ts src/host/main.test.ts src/main/remoteAttach.test.ts
FLEET_BROKER_BIN=/tmp/broker npx vitest run src/host/broker.integration.test.ts
npx tsc -p tsconfig.host.json
```
Expected: all pass.

- [ ] **Step 6: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/host/attachHub.ts src/host/attachHub.test.ts src/host/broker.integration.test.ts
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
feat(host): AttachHub.restart closes and re-creates a session under the same id

Resolves the conversation from session_owners (or mints one for fresh),
sends ENDED restarted to every viewer on the id, detaches the upstream,
closes and re-CREATEs. Per-id lock with a 2 s replay window.

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 5: `sessions:restart` RPC, new RPC errors, host wiring

**Files:**
- Modify: `src/host/rpc.ts:16-46` (error classes, `dispatchRpc`)
- Modify: `src/host/rpc.test.ts` (import line 3; one `it` in `describe('dispatchRpc')`)
- Create: `src/host/restartRpc.ts`
- Create: `src/host/restartRpc.test.ts`
- Modify: `src/host/main.ts` (imports ~line 28; hub options ~214–227; rpc map ~246–251)
- Modify: `src/host/main.test.ts` (one `it` in `describe('runHost')`)
- Modify: `src/host/testHost.ts` (rpc map, return value)

**Interfaces:**
- Consumes: `AttachHub.restart`, `RestartError`, `RestartRefusal`, `RestartResult` (Task 4); `validSessionId` (`frameGate.ts`); `DrainGate.last()`; `Holder.owners.latestSessionOf`.
- Produces:
  - `export class RpcConflictError extends Error {}` → 409; `export class RpcFailedError extends Error {}` → 500 with its message (`rpc.ts`).
  - `export function restartRpcChannels(hub: Pick<AttachHub, 'restart'>): Map<string, RpcChannel>` (`restartRpc.ts`), registering `sessions:restart` at tier `session`, args `[id, opts?]`.
  - `startTestHost(...)` additionally returns `hub`.

- [ ] **Step 1: Write the failing tests.**

In `src/host/rpc.test.ts`, extend the import to `import { brokerRpcChannels, dispatchRpc, RpcArgError, RpcConflictError, RpcFailedError, RpcUnavailableError, type RpcChannel } from './rpc.js';` and add inside `describe('dispatchRpc')`:

```ts
  it('maps RpcConflictError to 409 and RpcFailedError to 500, both with their message', async () => {
    const r = new Map<string, RpcChannel>([
      ['c', { tier: 'read', handle: async () => { throw new RpcConflictError('no-conversation'); } }],
      ['f', { tier: 'read', handle: async () => { throw new RpcFailedError('restart failed: boom'); } }]
    ]);
    expect(await dispatchRpc(r, 'c', { args: [] }, caller('read'))).toEqual({ status: 409, body: { ok: false, error: 'no-conversation' } });
    expect(await dispatchRpc(r, 'f', { args: [] }, caller('read'))).toEqual({ status: 500, body: { ok: false, error: 'restart failed: boom' } });
  });
```

Create `src/host/restartRpc.test.ts`:

```ts
import { describe, expect, it, vi } from 'vitest';
import type { Tier } from '../main/identity/grants.js';
import { RestartError, type Principal, type RestartRefusal, type RestartResult } from './attachHub.js';
import { restartRpcChannels } from './restartRpc.js';
import { dispatchRpc } from './rpc.js';
import { person } from './testFakes.js';

const caller = (tier: Tier): Principal => ({ identity: person('alice', 1), tier });
const OK: RestartResult = { ok: true, replayed: false, fresh: false };
const hubOf = () => ({ restart: vi.fn(async (_id: string, _p: Principal, _o?: { fresh?: boolean }) => OK) });

describe('sessions:restart', () => {
  it('is session tier; read and steer get 403 without reaching the hub', async () => {
    const hub = hubOf();
    const reg = restartRpcChannels(hub);
    expect(reg.get('sessions:restart')!.tier).toBe('session');
    for (const t of ['read', 'steer'] as const) {
      expect((await dispatchRpc(reg, 'sessions:restart', { args: ['tab'] }, caller(t))).status).toBe(403);
    }
    expect(hub.restart).not.toHaveBeenCalled();
  });

  it('passes the id, the verified caller and fresh to the hub', async () => {
    const hub = hubOf();
    const reg = restartRpcChannels(hub);
    expect(await dispatchRpc(reg, 'sessions:restart', { args: ['tab'] }, caller('session'))).toEqual({ status: 200, body: { ok: true, result: OK } });
    await dispatchRpc(reg, 'sessions:restart', { args: ['tab', { fresh: true }] }, caller('session'));
    await dispatchRpc(reg, 'sessions:restart', { args: ['tab', {}] }, caller('session'));
    expect(hub.restart.mock.calls).toEqual([
      ['tab', caller('session'), { fresh: false }],
      ['tab', caller('session'), { fresh: true }],
      ['tab', caller('session'), { fresh: false }]
    ]);
  });

  it.each([[[]], [['bad id']], [[7]], [['tab', { fresh: 'yes' }]], [['tab', { fresh: true, owner: 'x' }]], [['tab', null]], [['tab', []]], [['tab', {}, 1]]])(
    '400s %j',
    async (args) => {
      const hub = hubOf();
      expect((await dispatchRpc(restartRpcChannels(hub), 'sessions:restart', { args }, caller('session'))).status).toBe(400);
      expect(hub.restart).not.toHaveBeenCalled();
    }
  );

  it.each<[RestartRefusal, number]>([
    ['draining', 503], ['gone', 400], ['headless', 403], ['no-conversation', 409], ['published', 403], ['unavailable', 503], ['failed', 500]
  ])('maps %s to %d with its message', async (code, status) => {
    const reg = restartRpcChannels({ restart: async () => { throw new RestartError(code, `${code} text`); } });
    expect(await dispatchRpc(reg, 'sessions:restart', { args: ['tab'] }, caller('session'))).toEqual({ status, body: { ok: false, error: `${code} text` } });
  });
});
```

In `src/host/main.test.ts`, add inside `describe('runHost')`:

```ts
  it('serves sessions:restart on the hub at session tier; without db: only fresh', async () => {
    const r = await start();
    const post = (args: unknown[]) =>
      fetch(`${r.url}/rpc/sessions:restart`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ args })
      });
    const resume = await post(['s1']);
    expect([resume.status, await resume.json()]).toEqual([503, { ok: false, error: 'sessions unavailable' }]);
    const fresh = await post(['s1', { fresh: true }]);
    expect([fresh.status, await fresh.json()]).toEqual([200, { ok: true, result: { ok: true, replayed: false, fresh: true } }]);
    expect(r.broker.closes).toEqual(['s1']);
    expect(r.broker.created.map((c) => c.id)).toEqual(['s1']);
  });
```

- [ ] **Step 2: Run to verify they fail.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/host/rpc.test.ts src/host/restartRpc.test.ts src/host/main.test.ts
```
Expected:
- `rpc.test.ts` fails: `RpcConflictError` is not exported.
- `restartRpc.test.ts` fails: cannot resolve `./restartRpc.js`.
- The new `main.test.ts` case fails with a 404 `no such channel`.

- [ ] **Step 3: Implement the RPC errors.** In `src/host/rpc.ts`, after `export class RpcUnavailableError extends Error {}`:

```ts
export class RpcConflictError extends Error {}
/** A 500 whose message the caller may see (no secrets in it). */
export class RpcFailedError extends Error {}
```

In `dispatchRpc`, after the `RpcUnavailableError` line:

```ts
    if (err instanceof RpcConflictError) return { status: 409, body: { ok: false, error: err.message } };
    if (err instanceof RpcFailedError) {
      log?.log('warn', 'rpc failed', { channel, error: err.message });
      return { status: 500, body: { ok: false, error: err.message } };
    }
```

- [ ] **Step 4: Create `src/host/restartRpc.ts`.**

```ts
// sessions:restart (D187–D193): close a broker session and CREATE it again under the same id.
import { RestartError, type AttachHub, type RestartRefusal } from './attachHub.js';
import { validSessionId } from './frameGate.js';
import { RpcArgError, RpcConflictError, RpcFailedError, RpcForbiddenError, RpcUnavailableError, type RpcChannel } from './rpc.js';

const RPC_ERROR: Record<RestartRefusal, new (message: string) => Error> = {
  draining: RpcUnavailableError,
  gone: RpcArgError,
  headless: RpcForbiddenError,
  'no-conversation': RpcConflictError,
  published: RpcForbiddenError,
  unavailable: RpcUnavailableError,
  failed: RpcFailedError
};

const ARGS = 'args must be [sessionId, { fresh?: boolean }?]';

function parseFresh(opts: unknown): boolean {
  if (opts === undefined) return false;
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new RpcArgError(ARGS);
  const o = opts as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'fresh') || (o.fresh !== undefined && typeof o.fresh !== 'boolean')) throw new RpcArgError(ARGS);
  return o.fresh === true;
}

/** `session`: the tier that may already CREATE and resume any non-published conversation (D188). */
export function restartRpcChannels(hub: Pick<AttachHub, 'restart'>): Map<string, RpcChannel> {
  return new Map<string, RpcChannel>([[
    'sessions:restart',
    {
      tier: 'session',
      handle: async (args, caller) => {
        const [id, opts] = args;
        if (args.length > 2 || !validSessionId(id)) throw new RpcArgError(ARGS);
        const fresh = parseFresh(opts);
        try {
          return await hub.restart(id, caller, { fresh });
        } catch (err) {
          if (err instanceof RestartError) throw new RPC_ERROR[err.code](err.message);
          throw err;
        }
      }
    }
  ]]);
}
```

- [ ] **Step 5: Wire `main.ts`.** Add the import after `import { brokerRpcChannels } from './rpc.js';`:

```ts
import { restartRpcChannels } from './restartRpc.js';
```

In the `new AttachHub(ops, { … })` options, after the `draining: …` line:

```ts
    headless: (id) => gate.last()?.sessions.some((s) => s.id === id && s.headless === true) ?? false,
```
and inside the `config.db ? { … }` object, after `pinState: …`:

```ts
          latestSessionOf: async (ids: readonly string[]) => (await readyHolder()).owners.latestSessionOf(ids)
```
(add the comma after the `pinState` entry).

In the `rpc: new Map([ … ])` list, after `...brokerRpcChannels(ops, hub.owners, env.port),`:

```ts
      ...restartRpcChannels(hub),
```

- [ ] **Step 6: Wire `testHost.ts`.** Import `restartRpcChannels` from `./restartRpc.js`. Replace `rpc: brokerRpcChannels(broker.ops, hub.owners),` with:

```ts
    rpc: new Map([...brokerRpcChannels(broker.ops, hub.owners), ...restartRpcChannels(hub)]),
```
and return `hub` as well: `return { url, host, hub, broker, events, setLease: …, close: … };`.

- [ ] **Step 7: Run the tests to verify they pass.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/host/rpc.test.ts src/host/restartRpc.test.ts src/host/main.test.ts src/host/server.test.ts src/main/remoteAttach.test.ts src/host/importGraph.test.ts
npx tsc -p tsconfig.host.json && npx tsc --noEmit -p tsconfig.node.json
```
Expected: all pass. `importGraph.test.ts` still passes, because `restartRpc.ts` imports only host modules.

- [ ] **Step 8: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/host/rpc.ts src/host/rpc.test.ts src/host/restartRpc.ts src/host/restartRpc.test.ts src/host/main.ts src/host/main.test.ts src/host/testHost.ts
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
feat(host): sessions:restart RPC (session tier) with 409/500 RPC errors

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 6: Desktop main: `remote:restartSession` and the `restarted` pty end

**Files:**
- Modify: `src/preload/remoteTypes.ts:5-11` (`PtyEndReason`), and after `RemoteLiveSession` (~line 66)
- Modify: `src/preload/index.ts:20,35` (type import/export), `~867` (`remote` api)
- Modify: `src/main/remoteIpc.ts` (imports, `REMOTE_CHANNELS` line 15, constants ~line 94, new handler after `remote:liveSessions` ~line 292)
- Modify: `src/main/remoteIpc.test.ts` (harness ~19–53, new tests after the `liveSessions` tests ~line 239)
- Modify: `src/main/remoteAttach.ts:75-134`
- Modify: `src/main/remoteAttach.test.ts` (`rig` return ~line 26, one `it`)

**Interfaces:**
- Consumes: `RemoteBackend.sources(): RemoteSourceInfo[]`, `RemoteClient.rpc(channel, args, { timeoutMs })`, `RemoteClient.redact`, `RemoteError.status`, `startTestHost().hub` (Task 5), `AttachHub.restart` (Task 4).
- Produces:
  - `export type PtyEndReason = 'unauthorized' | 'forbidden' | 'restarted'`
  - `export interface RemoteRestartOptions { fresh?: boolean }`
  - `export type RemoteRestartErrorKind = 'no-conversation' | 'draining' | 'forbidden' | 'gone' | 'failed'`
  - `export interface RemoteRestartErr { ok: false; kind: RemoteRestartErrorKind; message: string }`
  - `export type RemoteRestartResult = { ok: true; replayed: boolean; fresh: boolean } | RemoteRestartErr`
  - IPC `remote:restartSession(id, brokerSessionId, opts?) → RemoteRestartResult`; `export const RESTART_TIMEOUT_MS = 15_000`
  - preload `window.api.remote.restartSession(id: string, brokerSessionId: string, opts?: RemoteRestartOptions): Promise<RemoteRestartResult>`

- [ ] **Step 1: Write the failing tests.**

In `src/main/remoteIpc.test.ts`:
- add `import type { RemoteSourceInfo } from './remote.js';` (merge with the existing `RemoteBackend` import);
- add `sources?: RemoteSourceInfo[];` to `HarnessOpts`;
- change the backend line to:

```ts
    backend: { clientFor: (u: string) => (urls.push(u), client), sources: () => opts.sources ?? [] } as unknown as RemoteBackend,
```

Then add after the `liveSessions refuses a workspace that is not a remote bookmark` test:

```ts
  describe('restartSession (D187)', () => {
    const RUNNING: RemoteSourceInfo[] = [{ id: ID, url: 'https://h', name: 'my-name', hue: null, tier: 'session', state: 'running' }];
    const rig = (rpc: (...a: unknown[]) => Promise<unknown>, sources = RUNNING) =>
      harness(async () => WHO, { manifests: [bookmarkAt('https://h')], rpc, sources });

    it('makes one sessions:restart call with a 15 s timeout and returns only ok/replayed/fresh', async () => {
      const rpc = vi.fn(async () => ({ ok: true, replayed: true, fresh: false, extra: TOKEN }));
      const h = rig(rpc);
      expect(await h.call('remote:restartSession', ID, 'tab1')).toEqual({ ok: true, replayed: true, fresh: false });
      await h.call('remote:restartSession', ID, 'tab1', { fresh: true });
      expect(rpc.mock.calls).toEqual([
        ['sessions:restart', ['tab1'], { timeoutMs: 15_000 }],
        ['sessions:restart', ['tab1', { fresh: true }], { timeoutMs: 15_000 }]
      ]);
    });

    it('validates its arguments before any request', async () => {
      const rpc = vi.fn(async () => ({ ok: true, replayed: false, fresh: false }));
      const h = rig(rpc);
      await expect(h.call('remote:restartSession', ID, '../x')).rejects.toThrow(/session id/);
      await expect(h.call('remote:restartSession', ID, 'tab1', { fresh: 'y' })).rejects.toThrow(/fresh must be a boolean/);
      await expect(h.call('remote:restartSession', ID, 'tab1', { fresh: true, id: 'x' })).rejects.toThrow(/unknown field/);
      await expect(h.call('remote:restartSession', 'nope', 'tab1')).rejects.toThrow(/Not a remote/);
      expect(rpc).not.toHaveBeenCalled();
    });

    it('refuses without a call when the bookmark is not running', async () => {
      const rpc = vi.fn(async () => ({}));
      for (const state of ['unreachable', null] as const) {
        const r = (await rig(rpc, [{ ...RUNNING[0], state }]).call('remote:restartSession', ID, 'tab1')) as { ok: boolean; kind: string };
        expect(r).toMatchObject({ ok: false, kind: 'failed' });
      }
      expect(((await rig(rpc, []).call('remote:restartSession', ID, 'tab1')) as { ok: boolean }).ok).toBe(false);
      expect(rpc).not.toHaveBeenCalled();
    });

    it.each([
      [409, 'https://h answered 409: no-conversation', 'no-conversation'],
      [503, 'https://h answered 503: draining: the workspace is restarting', 'draining'],
      [403, 'forbidden: published session', 'forbidden'],
      [400, 'https://h answered 400: no such session', 'gone'],
      [500, 'https://h answered 500: restart failed: boom', 'failed'],
      [503, 'https://h answered 503: sessions unavailable', 'failed']
    ])('a %d (%s) is %s, with the host text redacted', async (status, message, kind) => {
      const h = rig(async () => { throw new RemoteError('protocol', `${message} ${TOKEN}`, status); });
      expect(await h.call('remote:restartSession', ID, 'tab1')).toEqual({ ok: false, kind, message: `${message} [redacted]` });
    });

    it('an older host (404) and a malformed reply are failed with fixed text', async () => {
      const old = rig(async () => { throw new RemoteError('protocol', 'https://h answered 404: no such channel', 404); });
      expect(await old.call('remote:restartSession', ID, 'tab1')).toEqual({ ok: false, kind: 'failed', message: "This host can't restart sessions yet; update fleet-host." });
      const bad = rig(async () => ({ ok: true, replayed: 'no' }));
      expect(await bad.call('remote:restartSession', ID, 'tab1')).toEqual({ ok: false, kind: 'failed', message: 'malformed host reply' });
    });
  });
```

In `src/main/remoteAttach.test.ts`, add inside `describe('attachRemotePty')`:

```ts
  it("reports the host's restart as a restarted end; the next attach finds the new session", async () => {
    const { broker, client, hub } = await rig(['s1']);
    const h = await attachRemotePty({ client: client(OWNER), sessionId: 's1', cols: 80, rows: 24, canCreate: true });
    const out = collect(h);
    await expect.poll(() => broker.sessions.get('s1')!.handlers !== null).toBe(true);
    await hub.restart('s1', { identity: person('owner', 2, ['acme/platform']), tier: 'session' }, { fresh: true });
    await expect.poll(() => out.ended()).toBe(true);
    expect(h.endReason?.()).toBe('restarted');
    const again = await attachRemotePty({ client: client(OWNER), sessionId: 's1', cols: 80, rows: 24, canCreate: true });
    expect(broker.created.map((c) => c.id)).toEqual(['s1']);
    again.detach();
  });
```

(`rig` already spreads `startTestHost`'s return, so `hub` is available once Task 5 returns it.)

- [ ] **Step 2: Run to verify they fail.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/main/remoteIpc.test.ts src/main/remoteAttach.test.ts
```
Expected:
- the `restartSession` tests fail (no handler);
- `registers exactly the remote channels` still passes (`REMOTE_CHANNELS` and the handlers are unchanged so far);
- the restarted-end test fails (`endReason()` is `undefined`).

- [ ] **Step 3: Preload types.** In `src/preload/remoteTypes.ts` replace the `PtyEndReason` block:

```ts
/** The host closed a live remote socket (4401 `unauthorized`, 4403 `forbidden`), or restarted its session (`restarted`, D192). */
export type PtyEndReason = 'unauthorized' | 'forbidden' | 'restarted';
```

After `RemoteLiveSession` add:

```ts
export interface RemoteRestartOptions {
  /** Start a new conversation under the same broker id instead of resuming the host-known one (D190). */
  fresh?: boolean;
}

export type RemoteRestartErrorKind = 'no-conversation' | 'draining' | 'forbidden' | 'gone' | 'failed';

export interface RemoteRestartErr {
  ok: false;
  kind: RemoteRestartErrorKind;
  /** Host text, redacted, one line. */
  message: string;
}

export type RemoteRestartResult = { ok: true; replayed: boolean; fresh: boolean } | RemoteRestartErr;
```

In `src/preload/index.ts`:
- add `RemoteRestartOptions, RemoteRestartResult` to the `./remoteTypes` type import on line 20;
- add `RemoteRestartErr, RemoteRestartOptions, RemoteRestartResult` to the type re-export on line 35;
- add to the `remote` object after `liveSessions`:

```ts
    /** Restart a host session under the same id: `--resume` of its host-known conversation, or `fresh` (D187). */
    restartSession: (id: string, brokerSessionId: string, opts?: RemoteRestartOptions): Promise<RemoteRestartResult> =>
      ipcRenderer.invoke('remote:restartSession', id, brokerSessionId, opts),
```

- [ ] **Step 4: IPC handler.** In `src/main/remoteIpc.ts`:
- add `RemoteRestartErrorKind, RemoteRestartResult` to the `../preload/remoteTypes.js` type import;
- change `REMOTE_CHANNELS` to:

```ts
export const REMOTE_CHANNELS = ['remote:probe', 'remote:add', 'remote:rename', 'remote:liveSessions', 'remote:restartSession', 'remote:drainStates', 'remote:authState'] as const;
```

After `const SESSION_ID_RE = …;` add:

```ts
export const RESTART_TIMEOUT_MS = 15_000;
const RESTART_UNSUPPORTED = "This host can't restart sessions yet; update fleet-host.";

function parseRestartOptions(raw: unknown): { fresh?: true } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('remote:restartSession options must be an object');
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'fresh')) throw new Error('remote:restartSession options: unknown field');
  if (o.fresh !== undefined && typeof o.fresh !== 'boolean') throw new Error('remote:restartSession options: fresh must be a boolean');
  return o.fresh === true ? { fresh: true } : {};
}

function restartErrorKind(err: RemoteError): RemoteRestartErrorKind {
  if (err.status === 409) return 'no-conversation';
  if (err.status === 503 && /draining/.test(err.message)) return 'draining';
  if (err.status === 403 || err.kind === 'forbidden') return 'forbidden';
  if (err.status === 400 && /no such session/.test(err.message)) return 'gone';
  return 'failed';
}
```

After the `remote:liveSessions` handler add:

```ts
  ipc.handle('remote:restartSession', async (_e, id: unknown, brokerSessionId: unknown, rawOpts: unknown): Promise<RemoteRestartResult> => {
    if (typeof brokerSessionId !== 'string' || !SESSION_ID_RE.test(brokerSessionId)) throw new Error('remote:restartSession needs a session id');
    const opts = parseRestartOptions(rawOpts);
    const m = await bookmark(id);
    const src = deps.backend.sources().find((s) => s.id === m.id);
    if (src?.state !== 'running') {
      return { ok: false, kind: 'failed', message: src?.state === null ? `${m.name} is still being checked` : `${m.name} is unreachable; try again when it's back` };
    }
    const client = deps.backend.clientFor(m.remote.url);
    let reply: unknown;
    try {
      reply = await client.rpc<unknown>('sessions:restart', opts.fresh ? [brokerSessionId, opts] : [brokerSessionId], { timeoutMs: RESTART_TIMEOUT_MS });
    } catch (err) {
      if (!(err instanceof RemoteError)) return { ok: false, kind: 'failed', message: 'Unexpected error talking to the host' };
      if (err.status === 404) return { ok: false, kind: 'failed', message: RESTART_UNSUPPORTED };
      return { ok: false, kind: restartErrorKind(err), message: await client.redact(err.message) };
    }
    const o = reply as { ok?: unknown; replayed?: unknown; fresh?: unknown } | null;
    if (o?.ok !== true || typeof o.replayed !== 'boolean' || typeof o.fresh !== 'boolean') return { ok: false, kind: 'failed', message: 'malformed host reply' };
    return { ok: true, replayed: o.replayed, fresh: o.fresh };
  });
```

- [ ] **Step 5: Pass the ENDED reason through.** In `src/main/remoteAttach.ts`, right after `const broker = new BrokerClient(createWebSocketStream(ws));` add:

```ts
  let endedWith: string | null = null;
  broker.on('ended', (ch: number, reason: unknown) => {
    if (ch === CHANNEL && typeof reason === 'string') endedWith = reason;
  });
```

Replace the `endReason` line in the returned handle:

```ts
    endReason: () =>
      closing ? undefined : endedWith === 'restarted' ? 'restarted' : closedWith === 4401 ? 'unauthorized' : closedWith === 4403 ? 'forbidden' : undefined,
```

- [ ] **Step 6: Run the tests to verify they pass.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/main/remoteIpc.test.ts src/main/remoteAttach.test.ts src/main/remoteClient.test.ts
npx tsc --noEmit -p tsconfig.node.json && npx tsc --noEmit -p tsconfig.web.json
```
Expected: all pass, and no new type errors.

- [ ] **Step 7: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/preload/remoteTypes.ts src/preload/index.ts src/main/remoteIpc.ts src/main/remoteIpc.test.ts src/main/remoteAttach.ts src/main/remoteAttach.test.ts
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
feat(remote): remote:restartSession IPC and pty:end reason restarted

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 7: Renderer rules (pure)

**Files:**
- Modify: `src/renderer/src/signedOutView.ts:64-78` (`TabEnd`, `remoteEndKind`)
- Modify: `src/renderer/src/signedOutView.test.ts` (inside `describe('tab end and card (D170, D176)')`)
- Modify: `src/renderer/src/remoteView.ts` (imports line 2; `PaneRules`/`paneRules` 116–133; `joinableSessions` 176–178; new helpers)
- Modify: `src/renderer/src/remoteView.test.ts` (import line 4; `paneRules` tests 134–154 and line 282; `joinableSessions` 156–166; new `describe`)
- Modify: `src/renderer/src/components/refreshQueue.ts`, `refreshQueue.test.ts`

**Interfaces:**
- Consumes: `RemoteLiveSession`, `RemoteRestartErr`, `PtyEndReason` (Task 6).
- Produces:
  - `TabEnd` gains `{ kind: 'restarted' }`; `remoteEndKind(…, 'restarted')` → `{ kind: 'restarted' }`.
  - `PaneRules.canRestart: boolean`.
  - `joinableSessions(live: RemoteLiveSession[], tabIds: string[]): RemoteLiveSession[]` (now includes ended rows, live first).
  - `joinLabel(l: RemoteLiveSession): string`.
  - `NO_CONVERSATION_TEXT: string`, `ENDED_HINT: string`.
  - `restartErrorText(e: RemoteRestartErr): string`.
  - `interface EndedCardView { resume: boolean; fresh: boolean; hint: string | null; error: string | null }`.
  - `endedCardView(canRestart: boolean, err: RemoteRestartErr | null): EndedCardView`.
  - `refreshNotice(e: RemoteRestartErr): { text: string; fresh: boolean }`.
  - `attachResumeTarget(afterRestart: boolean, override: string | null, resumeOf: string | undefined): string | undefined`.
  - `refreshVia(remote: boolean): 'host-restart' | 'local-resume'` (`refreshQueue.ts`).

- [ ] **Step 1: Write the failing tests.**

`src/renderer/src/signedOutView.test.ts`, inside `describe('tab end and card (D170, D176)')`:

```ts
  it('a host restart is its own end, whatever the drain or block (D192)', () => {
    expect(remoteEndKind(false, null, 'restarted')).toEqual({ kind: 'restarted' });
    expect(remoteEndKind(true, 'unreachable', 'restarted')).toEqual({ kind: 'restarted' });
    expect(remoteEndKind(false, 'expired', 'restarted')).toEqual({ kind: 'restarted' });
    expect(shownRemoteBlock(true, { kind: 'restarted' }, 'forbidden')).toBeNull();
  });
```

`src/renderer/src/remoteView.test.ts`:
- extend the line-4 import with `attachResumeTarget, endedCardView, joinLabel, refreshNotice, ENDED_HINT, NO_CONVERSATION_TEXT`;
- add `import type { RemoteRestartErr } from '../../preload/remoteTypes';` (merge with line 2);
- replace the four `paneRules` expectations and line 282 with `canRestart` added:

```ts
    expect(paneRules(undefined)).toEqual({ remote: false, readOnly: false, canNew: true, defaultTab: true, restarting: false, canRestart: true });
```
```ts
    expect(paneRules('read')).toEqual({ remote: true, readOnly: true, canNew: false, defaultTab: false, restarting: false, canRestart: false });
```
```ts
    expect(paneRules('steer')).toEqual({ remote: true, readOnly: false, canNew: false, defaultTab: false, restarting: false, canRestart: false });
```
```ts
    expect(paneRules('session')).toEqual({ remote: true, readOnly: false, canNew: true, defaultTab: true, restarting: false, canRestart: true });
```
```ts
    expect(paneRules('session', draining)).toEqual({ remote: true, readOnly: true, canNew: false, defaultTab: false, restarting: true, canRestart: true });
```

Replace the `joinableSessions` test body:

```ts
  it('lists host sessions that are not already tabs, live first, then ended', () => {
    const live = [
      { id: 'z-dead', alive: false, mine: false },
      { id: 'a', alive: true, mine: false },
      { id: 'b-dead', alive: false, mine: true },
      { id: 'c', alive: true, mine: true }
    ];
    expect(joinableSessions(live, ['c']).map((l) => l.id)).toEqual(['a', 'z-dead', 'b-dead']);
    expect(joinableSessions([], [])).toEqual([]);
  });

  it('labels ended rows', () => {
    expect(joinLabel({ id: 'tab1', alive: true, mine: false })).toBe('tab1');
    expect(joinLabel({ id: 'tab1', alive: false, mine: false })).toBe('tab1 · ended');
  });
```

New `describe`:

```ts
describe('session restart (D187–D193)', () => {
  const e = (kind: RemoteRestartErr['kind'], message = `${kind} msg`): RemoteRestartErr => ({ ok: false, kind, message });

  it('the ended card offers Resume and Start new session only at session tier', () => {
    expect(endedCardView(true, null)).toEqual({ resume: true, fresh: true, hint: null, error: null });
    expect(endedCardView(false, null)).toEqual({ resume: false, fresh: false, hint: ENDED_HINT, error: null });
    expect(ENDED_HINT).toBe('Someone with session access can resume it.');
  });

  it('no-conversation hides Resume and keeps Start new session; other refusals keep both', () => {
    expect(endedCardView(true, e('no-conversation'))).toEqual({ resume: false, fresh: true, hint: null, error: NO_CONVERSATION_TEXT });
    expect(NO_CONVERSATION_TEXT).toBe("This session's conversation isn't known to the host.");
    expect(endedCardView(true, e('draining'))).toEqual({ resume: true, fresh: true, hint: null, error: 'The host is restarting; try again when it is back.' });
    expect(endedCardView(true, e('gone')).error).toBe('This session is no longer on the host.');
    expect(endedCardView(true, e('forbidden', 'forbidden: published session')).error).toBe('forbidden: published session');
    expect(endedCardView(true, e('failed', 'boom')).error).toBe('boom');
  });

  it('a refused Refresh offers a fresh start only when the host has no conversation', () => {
    expect(refreshNotice(e('no-conversation'))).toEqual({ text: NO_CONVERSATION_TEXT, fresh: true });
    expect(refreshNotice(e('failed', 'boom'))).toEqual({ text: 'Refresh failed: boom', fresh: false });
  });

  it('the attach after a host restart ignores resumeOf and any reload override', () => {
    expect(attachResumeTarget(true, 'override', 'prop')).toBeUndefined();
    expect(attachResumeTarget(false, 'override', 'prop')).toBe('override');
    expect(attachResumeTarget(false, null, 'prop')).toBe('prop');
    expect(attachResumeTarget(false, null, undefined)).toBeUndefined();
  });
});
```

`src/renderer/src/components/refreshQueue.test.ts`: change the import to `import { readyToRefresh, refreshVia } from './refreshQueue';` and append:

```ts
describe('refreshVia', () => {
  it('a remote tab restarts on the host; a local one closes and resumes', () => {
    expect(refreshVia(true)).toBe('host-restart');
    expect(refreshVia(false)).toBe('local-resume');
  });
});
```

- [ ] **Step 2: Run to verify they fail.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/renderer/src/signedOutView.test.ts src/renderer/src/remoteView.test.ts src/renderer/src/components/refreshQueue.test.ts
```
Expected:
- the new and changed tests FAIL: `remoteEndKind` returns `{ kind: 'natural', authEnd: true }` for `restarted`, `canRestart` is missing, ended rows are filtered out, and `endedCardView`/`refreshVia` are undefined;
- every other test still passes.

- [ ] **Step 3: Implement `signedOutView.ts`.** Replace `TabEnd` and `remoteEndKind`:

```ts
/** `authEnd`: the host closed it 4401/4403, so a block that lands later explains it. `restarted`: the host restarted the session (D192). */
export type TabEnd =
  | { kind: 'natural'; authEnd?: boolean }
  | { kind: 'restarting' }
  | { kind: 'restarted' }
  | { kind: 'remote'; block: RemoteBlockKind }
  | { kind: 'attach-error'; message: string };

/** A block explains an end only if the host closed it (`reason`) or the link dropped; an `/exit` under a block stays natural. */
export function remoteEndKind(restarting: boolean, block: RemoteBlockKind | null, reason?: PtyEndReason): TabEnd {
  if (reason === 'restarted') return { kind: 'restarted' };
  const blocked = block !== null && (reason !== undefined || block === 'unreachable');
  if (blocked && isSignInBlock(block)) return { kind: 'remote', block };
  if (restarting) return { kind: 'restarting' };
  if (blocked) return { kind: 'remote', block };
  return reason ? { kind: 'natural', authEnd: true } : { kind: 'natural' };
}
```

- [ ] **Step 4: Implement `remoteView.ts`.** On line 2, add `RemoteRestartErr` to the type import. Replace `PaneRules`/`paneRules`:

```ts
export interface PaneRules {
  remote: boolean;
  /** Keystrokes are dropped; the host drops them too. */
  readOnly: boolean;
  canNew: boolean;
  /** An empty inventory (or closing the last tab) gets a fresh tab; creating one would fail below `session` or while restarting. */
  defaultTab: boolean;
  /** The workspace pod is restarting (D152). */
  restarting: boolean;
  /** Tab ⋮ Refresh and the ended card's Resume: local always, remote at `session` (D188). */
  canRestart: boolean;
}

/** `undefined` means a local or container workspace. */
export function paneRules(t: RemoteTier | null | undefined, drain?: RemoteDrain | null): PaneRules {
  if (t === undefined) return { remote: false, readOnly: false, canNew: true, defaultTab: true, restarting: false, canRestart: true };
  const canNew = canStartSessions(t);
  const r = restarting(drain);
  return { remote: true, readOnly: !canType(t) || r, canNew: canNew && !r, defaultTab: canNew && !r, restarting: r, canRestart: canNew };
}
```

Replace `joinableSessions` and add `joinLabel` plus the restart helpers after it:

```ts
/** Host sessions not already open as tabs: live ones first, then ended ones, each in host order. */
export function joinableSessions(live: RemoteLiveSession[], tabIds: string[]): RemoteLiveSession[] {
  const rows = live.filter((l) => !tabIds.includes(l.id));
  return [...rows.filter((l) => l.alive), ...rows.filter((l) => !l.alive)];
}

export function joinLabel(l: RemoteLiveSession): string {
  return l.alive ? l.id : `${l.id} · ended`;
}

export const NO_CONVERSATION_TEXT = "This session's conversation isn't known to the host.";
export const ENDED_HINT = 'Someone with session access can resume it.';

export function restartErrorText(e: RemoteRestartErr): string {
  switch (e.kind) {
    case 'no-conversation':
      return NO_CONVERSATION_TEXT;
    case 'draining':
      return 'The host is restarting; try again when it is back.';
    case 'gone':
      return 'This session is no longer on the host.';
    default:
      return e.message;
  }
}

export interface EndedCardView {
  /** Primary: restart with the host-known conversation. */
  resume: boolean;
  /** Secondary: restart with a new conversation. */
  fresh: boolean;
  hint: string | null;
  error: string | null;
}

/** The remote "claude session ended" card (D190): Resume and Start new session at `session`, neither below. */
export function endedCardView(canRestart: boolean, err: RemoteRestartErr | null): EndedCardView {
  if (!canRestart) return { resume: false, fresh: false, hint: ENDED_HINT, error: null };
  return { resume: err?.kind !== 'no-conversation', fresh: true, hint: null, error: err ? restartErrorText(err) : null };
}

/** Inline notice for a refused Refresh on a live remote tab. */
export function refreshNotice(e: RemoteRestartErr): { text: string; fresh: boolean } {
  return e.kind === 'no-conversation' ? { text: NO_CONVERSATION_TEXT, fresh: true } : { text: `Refresh failed: ${restartErrorText(e)}`, fresh: false };
}

/** The claude id an attach may CREATE with; after a host restart the session already exists, so none (D192). */
export function attachResumeTarget(afterRestart: boolean, override: string | null, resumeOf: string | undefined): string | undefined {
  return afterRestart ? undefined : (override ?? resumeOf);
}
```

- [ ] **Step 5: Implement `refreshVia`.** Append to `src/renderer/src/components/refreshQueue.ts`:

```ts
/** How a ready refresh runs: a remote tab restarts on the host (D187), a local one closes and resumes. */
export function refreshVia(remote: boolean): 'host-restart' | 'local-resume' {
  return remote ? 'host-restart' : 'local-resume';
}
```

- [ ] **Step 6: Run the tests to verify they pass.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx vitest run src/renderer/src/signedOutView.test.ts src/renderer/src/remoteView.test.ts src/renderer/src/components/refreshQueue.test.ts
npx tsc --noEmit -p tsconfig.web.json
```
Expected: the tests pass. The web typecheck may report `TerminalPane.tsx`/`TerminalSession.tsx` errors only if they read `PaneRules` exhaustively; they don't today, so expect no new errors.

- [ ] **Step 7: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/renderer/src/signedOutView.ts src/renderer/src/signedOutView.test.ts src/renderer/src/remoteView.ts src/renderer/src/remoteView.test.ts src/renderer/src/components/refreshQueue.ts src/renderer/src/components/refreshQueue.test.ts
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
feat(renderer): restart rules for remote tabs (canRestart, ended card, join ended rows)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 8: Renderer wiring: `TerminalSession`, `TerminalPane`, CSS

**Files:**
- Modify: `src/renderer/src/components/TerminalSession.tsx`:
  - imports (lines 27, 41);
  - `Props` (~97–172) and the destructure (~174–195);
  - refs and state (~212–252);
  - attach-effect start (~244–250);
  - `resumeTarget` (~582–585);
  - `onEnd` (~692–728);
  - reload effect (~877–915);
  - the natural card JSX (~1042–1058).
- Modify: `src/renderer/src/components/TerminalPane.tsx` (import line 19; join menu ~990–1000; Refresh item ~1026–1040; `<TerminalSession>` props ~1136–1162)
- Modify: `src/renderer/src/styles.css` (after `.session-join-empty`, ~line 4071; after `.session-ended-actions .btn`, ~line 2123)

**Interfaces:**
- Consumes:
  - `window.api.remote.restartSession` and `RemoteRestartResult`/`RemoteRestartErr` (Task 6);
  - from Task 7: `paneRules().canRestart`, `joinLabel`, `endedCardView`, `refreshNotice`, `attachResumeTarget`, `remoteEndKind`/`TabEnd` `restarted`, `refreshVia`;
  - `reattachJitterMs`, `ipcErrorText`.
- Produces: `TerminalSession` prop `canRestart?: boolean` (default `false`).

This task has no unit test. `.tsx` components aren't covered by vitest here, and there is no display in this container. The gate is the typechecks plus the full renderer unit suite. Host behavior goes on the §11 checklist (Task 9).

- [ ] **Step 1: `TerminalSession.tsx` imports.** Replace line 27:

```ts
import { attachResumeTarget, endedCardView, ipcErrorText, reattachAfterAuthEnd, refreshNotice, resumesAfterDrain } from '../remoteView';
import { refreshVia } from './refreshQueue';
```
After line 41 add:

```ts
import type { RemoteRestartErr, RemoteRestartResult } from '../../../preload/remoteTypes';
```

- [ ] **Step 2: Prop.** In `interface Props`, after `remoteName?: string;`:

```ts
  /** Remote only: Refresh, Resume conversation and Start new session restart on the host (`session` tier, D188). */
  canRestart?: boolean;
```
In the destructure, after `remoteName,` add `canRestart = false,`.

- [ ] **Step 3: State and refs.** After `const lastReloadTokenRef = useRef<number>(0);` add:

```ts
  // The next attach follows a host restart: the session already exists, so no resume target (D192).
  const afterRestartRef = useRef(false);
  const [restartNotice, setRestartNotice] = useState<RemoteRestartErr | null>(null);
  const [cardError, setCardError] = useState<RemoteRestartErr | null>(null);
  const [restartBusy, setRestartBusy] = useState(false);

  async function restartOnHost(fresh: boolean, from: 'card' | 'refresh'): Promise<void> {
    setRestartBusy(true);
    const r: RemoteRestartResult = await window.api.remote
      .restartSession(workspaceId, sessionId, fresh ? { fresh: true } : undefined)
      .catch((err: unknown): RemoteRestartResult => ({ ok: false, kind: 'failed', message: ipcErrorText(err) }));
    setRestartBusy(false);
    if (!r.ok) {
      if (from === 'card') setCardError(r);
      else setRestartNotice(r);
      return;
    }
    setCardError(null);
    setRestartNotice(null);
    // An ended tab's stream is already over, so the host's ENDED `restarted` never reaches it.
    if (endedRef.current) {
      afterRestartRef.current = true;
      setSessionEpoch((e) => e + 1);
    }
  }
```

- [ ] **Step 4: Attach effect.** After `endedRef.current = null;` at the start of the attach effect add:

```ts
    setCardError(null);
    setRestartNotice(null);
```

Replace:

```ts
        // A reload sets resumeOverrideRef just before bumping the epoch; it wins
        // over the resumeOf prop for this one attach, then is cleared.
        const resumeTarget = resumeOverrideRef.current ?? resumeOf;
        resumeOverrideRef.current = null;
```
with:

```ts
        // A reload's override wins over the resumeOf prop for this one attach; after a host restart neither applies.
        const resumeTarget = attachResumeTarget(afterRestartRef.current, resumeOverrideRef.current, resumeOf);
        resumeOverrideRef.current = null;
        afterRestartRef.current = false;
```

- [ ] **Step 5: `onEnd`.** Replace the opening of the handler:

```ts
        unsubEnd = window.api.pty.onEnd(sid, ({ reason }) => {
          term.writeln('\r\n[session ended]');
```
with:

```ts
        unsubEnd = window.api.pty.onEnd(sid, ({ reason }) => {
          if (reason === 'restarted') {
            term.writeln('\r\n[restarting claude…]');
            if (disposed) return;
            setBusy(false);
            afterRestartRef.current = true;
            setTimeout(() => {
              if (!disposed) setSessionEpoch((e) => e + 1);
            }, reattachJitterMs(sessionId));
            return;
          }
          term.writeln('\r\n[session ended]');
```
The later `const end = remoteEndKind(…)` stays; it can no longer be `restarted`.

- [ ] **Step 6: Reload effect.** In the reload effect's `void (async () => { try {`, insert before `// Resume-grade lookup only:`:

```ts
        if (refreshVia(remoteRef.current) === 'host-restart') {
          // The tab's own channel then gets ENDED `restarted` and reattaches like every viewer.
          await restartOnHost(false, 'refresh');
          return;
        }
```

- [ ] **Step 7: Refresh notice and remote ended card JSX.** Insert, right after `<div className="terminal-host" ref={hostRef}>`:

```tsx
        {restartNotice && !endedReason && (() => {
          const n = refreshNotice(restartNotice);
          return (
            <div className="session-restart-notice" role="status">
              <span>{n.text}</span>
              {n.fresh && (
                <button className="btn" disabled={restartBusy} onClick={() => void restartOnHost(true, 'refresh')}>
                  Start new session
                </button>
              )}
              <button className="btn" onClick={() => setRestartNotice(null)}>
                Dismiss
              </button>
            </div>
          );
        })()}
```

Replace the whole `{endedReason?.kind === 'natural' && !shown && ( … )}` block with:

```tsx
        {endedReason?.kind === 'natural' && !shown && !remote && (
          <div className="session-ended-overlay" role="alertdialog" aria-label="Session ended">
            <div className="session-ended-card">
              <div className="session-ended-title">claude session ended</div>
              <div className="session-ended-help">
                The workspace is still running. Start a new <code>claude</code> session in this
                terminal to keep going.
              </div>
              <button
                className="btn primary"
                onClick={() => setSessionEpoch((e) => e + 1)}
              >
                Start new session
              </button>
            </div>
          </div>
        )}
        {endedReason?.kind === 'natural' && !shown && remote && (() => {
          const card = endedCardView(canRestart, cardError);
          return (
            <div className="session-ended-overlay" role="alertdialog" aria-label="Session ended">
              <div className="session-ended-card">
                <div className="session-ended-title">claude session ended</div>
                {card.hint && <div className="session-ended-help">{card.hint}</div>}
                {card.error && <div className="session-ended-help error-text" role="status">{card.error}</div>}
                {(card.resume || card.fresh) && (
                  <div className="session-ended-actions">
                    {card.fresh && (
                      <button className="btn" disabled={restartBusy} onClick={() => void restartOnHost(true, 'card')}>
                        Start new session
                      </button>
                    )}
                    {card.resume && (
                      <button className="btn primary" disabled={restartBusy} onClick={() => void restartOnHost(false, 'card')}>
                        Resume conversation
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })()}
```

- [ ] **Step 8: `TerminalPane.tsx`.**
- Line 19: add `joinLabel` to the `../remoteView` import.
- Join menu: replace `<div className="session-join-empty">No other sessions are running on the host.</div>` with `<div className="session-join-empty">No other sessions on the host.</div>`, and replace the `joinable.map(…)` body:

```tsx
              joinable.map((l) => (
                <button key={l.id} role="menuitem" className="session-join-item" onClick={() => joinSession(l.id)}>
                  <span className={`session-join-dot${l.alive ? '' : ' ended'}`} aria-hidden="true" />
                  <span>{joinLabel(l)}</span>
                </button>
              ))
```
- Refresh item: change `{!rules.remote && (` immediately before the `<button role="menuitem" disabled={endedIds.has(s.id)} … title="Exit and resume this session (waits until it's idle)"` block to `{rules.canRestart && (`. Leave the Auto rename `{!rules.remote && (` unchanged.
- `<TerminalSession …>`: after `remoteName={remoteName}` add `canRestart={rules.canRestart}`.

- [ ] **Step 9: CSS.** In `src/renderer/src/styles.css`, after `.session-ended-actions .btn { align-self: auto; }` add:

```css
.session-restart-notice {
  position: absolute;
  top: 8px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 4;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: calc(100% - 24px);
  padding: 6px 10px;
  background: var(--bg-card, #161613);
  border: 1px solid var(--rule, #27241e);
  border-radius: var(--r-sm, 4px);
  color: var(--ink-1, #b8b1a3);
  font-size: 12px;
  box-shadow: 0 8px 24px rgb(0 0 0 / 0.4);
}
```
After `.session-join-empty { … }` add:

```css
.session-join-item .session-join-dot { flex: none; min-width: 6px; width: 6px; height: 6px; border-radius: 50%; background: var(--ok); }
.session-join-item .session-join-dot.ended { background: var(--ink-2); }
```

- [ ] **Step 10: Gate.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && npx tsc --noEmit -p tsconfig.web.json && npx tsc --noEmit -p tsconfig.node.json
npx vitest run src/renderer
```
Expected: no new type errors over the baseline, and every renderer unit test passes. UI behavior is verified on the host (Task 9 checklist); say so in the PR.

- [ ] **Step 11: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add src/renderer/src/components/TerminalSession.tsx src/renderer/src/components/TerminalPane.tsx src/renderer/src/styles.css
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
feat(renderer): Refresh, Resume and Join ended sessions on remote tabs

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Task 9: SPEC.md

**Files:**
- Modify: `docs/SPEC.md`:
  - §6 *Remote*: `remote:liveSessions` bullet, line 334;
  - §6 *PTY*, *Remote attach*: line 380;
  - §7 *Remote host*: RPC channels paragraph, line 1713; `/attach` bullets, ~1797–1799;
  - §8 *Remote panes*: lines 1898, 1901, 1904;
  - §9: line 2259;
  - §11 *Remote host: what remains*: line 2488.

**Interfaces:** documentation only. Wording must match Tasks 2–8 exactly (names, statuses, texts).

- [ ] **Step 1: §6 *Remote*.** Insert after the line starting ``- `remote:liveSessions(id)` →`` (line 334):

```markdown
- `remote:restartSession(id, brokerSessionId, opts?: { fresh?: boolean })` → `RemoteRestartResult`: `{ ok: true, replayed, fresh } | { ok: false, kind, message }` (D187). `brokerSessionId` must match the `remote:liveSessions` id pattern and `opts` is strict (only that boolean key); either failing throws, as does a non-remote id. A bookmark the probe loop doesn't report `running` gets `failed` with no request. Otherwise one `POST /rpc/sessions:restart` with `[brokerSessionId]` or `[brokerSessionId, { fresh: true }]`, 15 s (`RESTART_TIMEOUT_MS`), not deduplicated (the host replays). `kind` comes from the host's status: 409 `no-conversation`; 503 naming `draining` `draining`; 403 `forbidden`; 400 `no such session` `gone`; anything else `failed`. An older host's 404 reads "This host can't restart sessions yet; update fleet-host.". `message` is the host text through `RemoteClient.redact`. A reply without boolean `replayed` and `fresh` is `failed` (`malformed host reply`).
```

- [ ] **Step 2: §6 *PTY*, *Remote attach*.** In the line-380 paragraph, replace `No \`broker_sessions\` row is written (remote data is live-only).` with:

```markdown
No `broker_sessions` row is written (remote data is live-only). An `ENDED` whose reason is `restarted` (the host's `sessions:restart`, §7 *Remote host*, *`/attach`*) ends the stream with `pty:end` `{ reason: 'restarted' }` (`PtyEndReason`); a close the desktop started still reports none.
```

- [ ] **Step 3: §7 RPC channels.** In the line-1713 paragraph, after `… and \`read\` already sees those sessions through \`history:*\` and \`/attach\`.` append:

```markdown
 `sessions:restart` (`session`; `restartRpc.ts` → `AttachHub.restart`, D187–D193) takes `[id, opts?]`: `id` per `validSessionId`, `opts` strictly `{ fresh?: boolean }`, otherwise 400. It answers `{ ok: true, replayed, fresh }`. Refusals:
 - while draining: 503 `draining: the workspace is restarting`;
 - an id not in the broker's `LIST`: 400 `no such session`;
 - a headless session (the drain gate's last `STATE`) or an `auto-` id: 403 `forbidden: automation sessions can't be restarted`;
 - no owner row and not `fresh`: 409 `no-conversation` (`RpcConflictError`);
 - a published conversation: 403 `forbidden: published session`;
 - without `db:`, or with a failed owner lookup, and not `fresh`: 503 `sessions unavailable`;
 - a broker CLOSE or CREATE failure: 500 `restart failed: <broker error>` (`RpcFailedError`, the only 500 that keeps its message).
```

- [ ] **Step 4: §7 `/attach`.** Insert a new bullet after the `` - `CLOSE` ownership: … `` bullet (directly before ``- While the drain gate reads `draining` (D147, D148)``):

```markdown
- **Restart** (`AttachHub.restart(id, principal, { fresh })`, D187–D193).
  - **Replay.** One restart per id at a time: a call while one is in flight waits and returns its result with `replayed: true`. So does a call within 2 s (`RESTART_REPLAY_MS`) of a successful one.
  - **Order:**
    1. Refuse while draining.
    2. The id must be in `LIST`.
    3. Refuse a headless or `auto-` session.
    4. Resolve the conversation. `fresh` uses a host-minted v4 UUID. Otherwise it is the newest `session_owners` row for the broker id in the hosted workspace (`latestSessionOf`), never an id the desktop names, and it is refused if published.
    5. Every viewer channel on the id gets `ENDED {channel, reason: "restarted"}` and is detached. That includes channels on the live tap and on a retired ended tap; the hub keeps every open `Viewer` in a set to find them.
    6. The live tap's upstream is detached, because the broker refuses a second connection's ATTACH of a held session.
    7. `BrokerOps.close(id)`: a fresh broker connection ATTACHes and CLOSEs, which kills a live session or drops a dead one. "no such session" counts as closed.
    8. CREATE through the same path as a viewer CREATE (`AttachHub.createSession`): owner row from the verified principal, `withAttribution`, `createArgs`, the drain re-check, and release of a row this call wrote if the broker refuses. Args are `--resume <id>` or `--session-id <id>`, at the session's last viewer size or 80×24.
  - **Result.** Success makes the restarter the in-memory `CLOSE` owner (D191) and logs `session restarted { id, sessionId, fresh, by }` at `info`. A failed CREATE drops the in-memory owner.
  - **Owner rows.** A resume under the same broker and claude ids adds no `session_owners` row, because that pair is the key; a `fresh` restart adds the restarter's row.
  - **Waiting.** An `ATTACH` or `CREATE` for an id being restarted waits until the restart settles (`restartSettled`). The viewer pin check stays in `Viewer.create` only.
```

- [ ] **Step 5: §8 *Remote panes*.** Replace line 1898:

```markdown
- **Join…** lists the host's sessions (`remote:liveSessions`) that aren't already tabs: live ones first, then ended ones, each in host order (`joinableSessions`). Ended rows have a grey dot and "· ended" (`joinLabel`). Picking one opens it as a tab. An ended one attaches, replays its history and shows the ended card. A listing failure shows its error.
```

Replace line 1901 (``- The mirror toggle, Refresh and Auto rename are hidden (no local transcript).``) with:

```markdown
- The mirror toggle and Auto rename are hidden (no local transcript).
- **Refresh** (tab ⋮; shown when `paneRules.canRestart`, i.e. the `session` tier; disabled on an ended tab, as on local tabs) joins the same `pendingRefresh` queue as local tabs and fires once the tab is idle (D193). `TerminalSession` then calls `remote:restartSession` (`refreshVia`) instead of the local close and resume. The tab's own channel gets `ENDED restarted` and reattaches like every other viewer. A refusal shows an inline notice on the tab (`refreshNotice`, Dismiss). For `no-conversation` it reads "This session's conversation isn't known to the host." and offers **Start new session**, which restarts with `fresh`.
- **Ended card** (a natural end with no remote block; `endedCardView`):
  - At the `session` tier: **Resume conversation** (primary: `remote:restartSession`) and **Start new session** (`fresh`). On success the tab reattaches itself, since its stream already ended.
  - Below `session`: no buttons, and "Someone with session access can resume it."
  - A refusal shows inline on the card, and `no-conversation` hides Resume.
  - Local tabs keep the single **Start new session**.
- **Restarted end** (`TabEnd` `restarted`, D192): no card. The tab bumps its session epoch after `reattachJitterMs(tab id)`, and that attach ignores `resumeOf` (`attachResumeTarget`).
```

- [ ] **Step 6: §9.** Insert after line 2259 (``- **fleet-host authenticates every request** …``):

```markdown
- **Restart skips the creator-only CLOSE (D188).** `sessions:restart` (`session` tier) closes and re-CREATEs any session of the hosted workspace, including a live one someone else started. Otherwise it is only a CLOSE plus a CREATE that tier could already send. Viewers still can't send `CLOSE` for a session they didn't create; `BrokerOps.close` is host-internal. The conversation is always host-resolved from `session_owners` (D189), so restart can't widen which claude ids are resumable, and a published one is refused. Headless and `auto-` sessions are refused, because the automation runner owns their lifecycle and run ledger.
```

- [ ] **Step 7: §11 *Remote host: what remains*.** Insert before the line ``- **Script steps on the host:** …`` (line 2488):

```markdown
- **Host checklist for session restart (D187–D193):**
  - Refresh a busy remote tab: it waits for idle, then restarts the same conversation.
  - Restart while a second desktop watches: it reattaches with no card.
  - `/exit`, then Resume conversation.
  - Join… an ended session from another account, then resume it.
  - Start new session on a session from before owner rows (`no-conversation`).
```

- [ ] **Step 8: Check.**

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart && grep -n "Refresh and Auto rename are hidden" docs/SPEC.md; grep -c "sessions:restart" docs/SPEC.md
```
Expected: no output from the first grep. The count is at least 5 (§6 *Remote*, §6 *PTY*, §7 RPC, §7 `/attach`, §9).

- [ ] **Step 9: Commit.**

```bash
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart add docs/SPEC.md
git -C /workspace/claude-fleet/.claude/worktrees/remote-restart commit -m "$(cat <<'EOF'
docs(spec): remote session restart (sessions:restart, remote:restartSession, panes)

Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>
EOF
)"
```

---

## Final verification

- [ ] Run each:

```bash
cd /workspace/claude-fleet/.claude/worktrees/remote-restart
npx vitest run src/host src/main/remoteIpc.test.ts src/main/remoteAttach.test.ts src/main/broker.test.ts src/renderer
npx tsc -p tsconfig.host.json; npx tsc --noEmit -p tsconfig.node.json; npx tsc --noEmit -p tsconfig.web.json
export PATH=/usr/local/go/bin:$PATH && (cd broker && go test -race ./...)
```
Expected: all green. Type errors equal the baseline recorded before Task 2. The `*.pg.test.ts` suites are not in the default config (`vitest.pg.config.ts`), and CI runs them.
