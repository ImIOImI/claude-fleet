# Remote session restart (Refresh + resume an ended session) — design

Status: approved by the owner (Troy) 2026-12-11. Decisions D187–D193.

## Goal

On a remote workspace, a person at the `session` tier can:
- **Refresh** a live tab: restart claude on the host with `--resume` of the same conversation, so new loadouts and settings take effect, and stay attached;
- **Resume** a tab whose claude has ended (exit, crash, kill), in place, instead of the "claude session ended" card;
- **Join** an ended session someone else left on the host, then resume it.

This is project 1 of 2. Project 2 (on-demand workspace pods with an idle grace period and scale-down) gets its own spec.

## Today

- The tab ⋮ **Refresh** is hidden on remote tabs (`TerminalPane.tsx`, `!rules.remote`). Local Refresh looks up the tab's conversation in the desktop's `broker_sessions`, which remote tabs never write (remote data is live-only).
- **Start new session** on an ended remote tab doesn't work. The broker keeps a dead session in its map under the same id (`manager.go`: "Dead sessions stay in the map"), so the tab re-ATTACHes, receives HISTORY + ENDED again and shows the same card. `remoteAttach` only CREATEs on "no such session", and a CREATE under that id would fail with "id already in use".
- Nobody can CLOSE a dead remote session. The host drops the in-memory owner on exit, and `SessionTap.closeSession()` on an ended tap has no upstream to send CLOSE through. Dead sessions pile up until the workspace pod restarts.
- The host already has the mapping we need. `session_owners` holds one row per CREATE: `(broker_session_id, session_id = claude UUID, owner, started_at)`. Drain resume reads it through `owners.latestSessionOf`.

## Decisions

- **D187 — Restart runs on the host, under the same broker id.** It is one RPC, `sessions:restart`. The host resolves the conversation, closes the broker session (live or dead) and CREATEs again under the same id. Every viewer's tab reattaches to the same id, so other watchers follow along and no tab changes identity. Rejected: a desktop-side restart under a new broker id, which leaves the dead session on the host and other viewers on the old tab. Also rejected: a desktop-only mapping captured at CREATE, which breaks for joined tabs, other people's sessions and reinstalls.
- **D188 — Anyone at the `session` tier may restart any session in the workspace**, including a live one someone else started (owner decision, "for now"). That is the tier that may already CREATE and `--resume` any non-published conversation (§9's pin rule is unchanged). `read` and `steer` may not.
- **D189 — The conversation comes from `session_owners` only.** It uses the newest row for that broker id in the hosted workspace (`latestSessionOf`). The desktop never names the conversation, so restart can't be used to resume an arbitrary UUID: that remains the job of the side-rail Resume and its pin rule.
- **D190 — `fresh` starts a new conversation under the same id.** `sessions:restart(id, { fresh: true })` mints a host-side v4 UUID and CREATEs with `--session-id`. It is the fallback when no owner row exists (a session older than owner rows), and the ended card's secondary action.
- **D191 — Restart keeps owner rows keyed as today.** `session_owners` is keyed on (broker id, claude id), so a resume restart reuses its row and writes none; a `fresh` restart writes the restarter's row. The conversation's owner stays the earliest row (D115). The in-memory owner becomes the restarter, so **End session…** appears for them.
- **D192 — Other viewers reattach silently.** Each viewer channel on that id receives ENDED with reason `restarted`. The desktop treats it like a drain resume and re-runs its attach, with no card and no confirm dialog.
- **D193 — Refresh waits for idle.** The remote tab reuses the local refresh queue (`refreshQueue.readyToRefresh`): it is queued while the tab is busy and restarts when the turn ends. **Resume** on an ended tab runs at once.

## Host

### `sessions:restart` RPC (`src/host/restartRpc.ts`)

- **Registration:** registered with the broker channels. Tier `session`, args `[id, opts?]`. `id` must pass `validSessionId`; `opts` is strict and may only be `{ fresh?: boolean }`. Anything else is `RpcArgError` (400).
- **Implementation:** `AttachHub.restart(id, principal, { fresh })`, so the CREATE path, the owner rows and the tap bookkeeping stay in one class.
- **Result:** `{ ok: true, replayed: boolean, fresh: boolean }`.
- **Errors**, as RPC errors (the desktop shows the message):

  | case | status | message |
  |---|---|---|
  | draining | 503 | `draining: the workspace is restarting` |
  | id not in the broker's `LIST` | 400 | `no such session` |
  | headless session (broker STATE `headless`, or an `auto-` id: automation fresh and script steps) | 403 | `forbidden: automation sessions can't be restarted` |
  | no owner row and not `fresh` | 409 | `no-conversation` |
  | conversation published | 403 | `forbidden: published session` |
  | no `db:` (owner rows unavailable) and not `fresh` | 503 | `sessions unavailable` |
  | broker CLOSE or CREATE failure | 500 | `restart failed: <broker error>` |

  The RPC layer gains `RpcConflictError` → 409.

### `AttachHub.restart`

1. **Lock.** Take a per-id lock (`Map<id, Promise>`). A call that arrives while a restart of the same id is in flight waits for it and returns its result with `replayed: true`. A call within 2 s after a successful restart of the same id also returns `replayed: true`, so a double click from two desktops restarts once.
2. **Refuse** if draining (checked again just before the CREATE, as `create()` does).
3. **Resolve.** Look the id up in `ops.list()`. When not `fresh`, resolve `sessionId = latestSessionOf([id])`; when `fresh`, use `randomUUID()`. Check `pinState(sessionId).published`.
4. **Notify viewers.** For every viewer channel attached to this id, whether through the live tap or a retired ended tap, send ENDED `{ channel, reason: 'restarted' }` and detach the channel. The hub keeps a `Set<Viewer>` so it can find channels on retired taps. Then retire the tap.
5. **Close.** `ops.close(id)` is a new `BrokerOps` method: a fresh broker connection ATTACHes and CLOSEs. It works for a live session (kills claude) and a dead one (removes it from the broker map). "no such session" counts as closed.
6. **Create.** Run the same CREATE path as a viewer CREATE: owner claim from the verified principal (`recordOwner`), args `--resume <sessionId>` or `--session-id <sessionId>`, `withAttribution`, `createArgs` (MCP config), at the old session's last known size or 80×24. On success, `setOwner(id, caller)`. On failure, release the owner row, as `create()` does.
7. **Log** `session restarted { id, sessionId, fresh, by: login }` at `info`.

Refactor: step 6's CREATE body moves out of `Viewer.create` into `AttachHub.createSession(principal, id, args, cols, rows, opts)`, which both paths call. The pin check stays in `Viewer.create` (viewer-named ids only); restart's ids are host-resolved.

### `sessions:live`

Unchanged in shape (`{ id, alive, mine }`). It already lists dead sessions (`alive: false`); the desktop now uses them (below).

## Desktop

### Main

- **`remote:restartSession(workspaceId, brokerSessionId, opts?)`** → `{ ok: true, replayed, fresh } | { ok: false, kind, message }`. It makes one RPC to the owning host (`FederatedReader.act`-style: 15 s, not deduplicated). `kind` is `no-conversation`, `draining`, `forbidden`, `gone` (no such session) or `failed`; the host message passes `RemoteClient.redact`. It is refused without a call when the bookmark is unknown or not running.
- **`pty:end` reason `restarted`:** the remote attach passes the ENDED reason through. `remoteEndKind` maps `restarted` to a new end kind `'restarted'`.

### Renderer

- **`remoteView.paneRules`** gains `canRestart: tier === 'session'`.
- **Tab ⋮ Refresh** shows on remote tabs when `canRestart`, and is disabled on ended tabs, as on local tabs. On remote, `requestRefresh` feeds the same `pendingRefresh` queue. When ready, `TerminalSession` calls `remote:restartSession` instead of the local close + resume (`resolveResumeTarget` is local-only). The tab's own channel then receives ENDED `restarted` and reattaches like any other viewer. On `no-conversation`, the tab shows an inline notice "This session's conversation isn't known to the host — Start new session" with a button that restarts with `fresh`.
- **Ended remote card** (natural end, not under a remote block):
  - **`session` tier:** primary **Resume conversation** → `remote:restartSession`; secondary **Start new session** → restart with `fresh`. The old button, which re-attached to the dead session, is gone on remote.
  - **Below `session`:** the card says "claude session ended" with no buttons and a hint, "Someone with session access can resume it."
  - **Errors:** show inline on the card in the existing remote card style. `no-conversation` hides Resume and keeps Start new session.
- **`'restarted'` end kind:** no card. The tab bumps its session epoch after `reattachJitterMs(tab id)`, the same path as drain resume (`resumesAfterDrain`), and its `resumeOf` is ignored for that attach (plain ATTACH of the same id).
- **Join…** (`joinableSessions`) lists dead sessions too. They are marked `ended` (grey dot, label suffix "· ended"), sorted after live ones. Picking one opens a tab that attaches, receives HISTORY + ENDED, and shows the ended card with Resume.
- **Local tabs** are unchanged.

## Security (§9)

- No new reach: restart is a CLOSE plus a CREATE that a `session` viewer could already do, except that CLOSE skips the creator-only rule (D188). The conversation is always host-resolved (D189), so restart can't widen which UUIDs are resumable.
- Script sessions and automation fresh steps are refused (headless or `auto-` id). The runner owns their lifecycle; restarting one would break the run ledger.
- `ops.close` is a host-internal call; viewers still can't send CLOSE for a session they didn't create.

## Tests

- **Host unit (`attachHub.test.ts`, `restartRpc.test.ts`):**
  - resolves the newest owner row;
  - CLOSE then CREATE under the same id with `--resume`;
  - `fresh` mints a v4 id with `--session-id`;
  - a dead session is closed and recreated;
  - viewers on the live tap and on a retired tap get ENDED `restarted`;
  - concurrent calls and the 2 s window give `replayed`;
  - refusals: draining (both checks), tier, published, headless/`auto-`, no row, no `db:`, unknown id;
  - the owner row is written and released on CREATE failure;
  - `setOwner` is set to the restarter.
- **Broker (Go):** CLOSE on a dead session removes it, and a CREATE under the same id then succeeds (`manager_test.go`).
- **Main unit:** `remote:restartSession` arg validation, error kinds, redaction, ENDED `restarted` → `pty:end` kind.
- **Renderer unit:**
  - `paneRules.canRestart`;
  - the ended-card button choice per tier and error;
  - `joinableSessions` includes and orders ended rows;
  - `restarted` ends reattach and never show a card;
  - the refresh queue drives the remote path.
- **Host checklist (SPEC §7 *what remains*):** Refresh a busy tab (it waits, then restarts the same conversation); restart while a second desktop watches (it reattaches silently); `/exit`, then Resume conversation; Join… an ended session from another account and resume it; Start new session on a pre-owner-rows session.

## SPEC changes

- §6 *Remote*: `remote:restartSession`.
- §6 *PTY* (*Remote attach*): ENDED `restarted`.
- §7 *Remote host*: `sessions:restart`, `BrokerOps.close`, the hub viewer set.
- §8 *Remote panes*: Refresh, the ended card and Join… ended rows. Remove "Refresh … hidden".
- §9: the restart CLOSE exception.
- *What remains*: the checklist above.

## Out of scope

- Project 2: on-demand workspace pods, idle grace period, scale-down.
- Restarting automation runs or script sessions.
- Reaping dead sessions nobody restarts. They still go when the pod restarts; project 2's idle shutdown covers this.
