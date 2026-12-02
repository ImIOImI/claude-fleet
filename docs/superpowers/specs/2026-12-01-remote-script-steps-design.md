# Script steps on remote hosts — design

Status: design for owner review. The owner (Troy) chose option B on 2026-12-01: remote script steps may run image-baked absolute paths and scripts from pinned loadouts. Decisions D178–D186 are recorded in the plan (`docs/superpowers/plans/2026-12-01-remote-script-steps.md`) and summarised here. Request: `/shared/remote-agent-design/threads/004-remote-script-steps.md`.

## Goal

A host-config automation on a remote host can have script steps. The script runs in the hosted workspace's container as uid 1000, with that container's env, and has the desktop's output contract. Its todos and notifies reach the owner's desktop inbox. The first user is git-sync (`*/5`): it pushes `/shared/fleet-reviews` as the App.

## Scope

- **fleet-host:** validation and refusals, loadout-script resolution, dispatch over the broker, and wiring `emitNotify`.
- **Broker:** a script mode for `CREATE` (no PTY), a `RESULT` frame, and a `features` list in `STATE`.
- **Desktop:** remote automation reads, remote drafts and the remote detail pane accept and show the new step forms.
- Out of scope:
  - inline `run:` text in the host config (open question 1);
  - `secrets:` on a remote host (the host has no vault);
  - resolving `dependencies.loadouts`;
  - installing a loadout's `automations/` from `FLEET_LOADOUTS` (D125 stays: definitions come only from the host config);
  - a second loadouts repo (D186).

## Today

- `hostDefinition.ts` `remoteHostRefusals` refuses every script step: "script steps are not available on a remote host yet". `hostAutomations.ts` `execScript` throws as a backstop.
- **The broker can't run a script.** `CREATE` always execs `CLAUDE_FLEET_BROKER_CLAUDE` on a PTY with `args` appended. The output is one merged, CRLF-translated stream kept in a 64 KiB ring, and no exit code is reported. An unknown `CREATE` field is ignored, so an old broker that received a script request would start a bare interactive `claude`.
- **The host runtime doesn't pass `emitNotify`.** The runner calls `deps.emitNotify?.(…)` and counts the notify as posted, so on the host every `{"notify"}` line would be dropped without a warning.
- **Desktops drop the row.** They validate each remote definition with `validateDefinition` and drop any row that fails (D135, `remoteAutomationRows.ts`). A step with no `run` would fail there, so the automation would disappear from every desktop. `RemoteAutomationDetail.tsx` renders only prompt steps.
- git-sync is in the public `ImIOImI/claude-fleet-loadouts` repo, which has no version tags. Its automation is one step: `script: { run: ./fleet-git-sync.sh, runIn: $self, timeout: 4m }`. The desktop inlines `./fleet-git-sync.sh` at install (≤ 20 000 characters). The script is self-contained: it sources no sibling file.

## Trust model

- Sessions run as uid 1000, and so does the script. Sessions can write `/workspace` and `/shared`.
- So the guarantee is about **which bytes start**: exactly the reviewed bytes, either a root-owned file baked into the image or a file at a pinned, verified commit of the loadouts repo. Nothing a session wrote is ever executed as the script. A session can't choose the script text.
- The script gets a fixed system `PATH` (`/usr/local/lib/fleet-host/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`), so a session-writable `$HOME` `PATH` entry doesn't apply.
- The loadout trust root is whoever can push to the loadouts repo's default branch and move its `<id>/v*` tags. Tag protection is recommended.
- While it runs, a same-uid session can signal it, ptrace it (subject to the node's `ptrace_scope`) or edit the files it reads. This is accepted. The script holds nothing a session lacks: no token in its env, and git authenticates through `fleet-host-cred git-credential`, which any session can already call.
- What a script reads from `/shared` is untrusted data, for example `/shared/.git-sync.d/*.json`. Only its code is pinned.
- A temp file "with 0700" would not help: same-uid sessions can rewrite it. The script text travels in the `CREATE`, and the broker passes it as an argv string (`/bin/bash -c <text> fleet-script`). No file is written.
- The host container never runs a script. It holds the App key and the DB role.

## Step forms (D178, D184)

A host-config script step names exactly one source:

```yaml
# (a) image-baked
- id: sync
  script: { path: /opt/fleet-agent/bin/fleet-git-sync.sh, timeout: 4m }
# (b) pinned loadout file
- id: sync
  script: { loadout: git-sync@1.0.0, file: automations/git-sync/fleet-git-sync.sh, runIn: $self, timeout: 4m }
```

- **`path`** matches `^/opt/[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$`, with no `.` or `..` segment and at most 200 characters.
- At exec time, the broker resolves symlinks. The real path must still be under `/opt/`, and every component from `/opt` down must be owned by uid 0 and not group- or world-writable. The file must be a regular file with an exec bit (D180).
- **`loadout`** is `<id>@<version>`, with the pin syntax of D162. **`file`** is loadout-relative: segments match `[A-Za-z0-9._-]+`, no `.`, `..` or empty segment, at most 200 characters.
- **`runIn`** may be omitted, `$self`, or the hosted workspace's id or name, and all of these mean the hosted workspace. `runIn: host` is refused: "runIn: host is not available on a remote host".
- **Refused on a remote host:**
  - inline `run:` ("inline scripts are not available on a remote host; use path: /opt/… or loadout: <id>@<version> with file:");
  - `secrets:`;
  - `shell:`.
- `timeout` (5 s–2 h, default 5 m), `ensureRunning` (a no-op) and the definition's `concurrency` work as on the desktop.
- **Desktop validation** (D185): the validator accepts `path` and `loadout`+`file` only when the context says the definition is remote (`ResolveCtx.remote`). It says so on the host and in the desktop's remote reads and remote drafts. The local editor, loadout installer and proposals refuse them: "only in a remote host's config".
- **The stored definition is the config's form, unresolved.** Normalized-YAML reconcile, config-draft matching (D126) and the desktop display all see what the config says.

## Resolving a loadout script (D179)

The host resolves a loadout script itself, through `src/host/loadoutScript.ts`:

- **Repo and API.** `FLEET_LOADOUTS_REPO` and `FLEET_LOADOUTS_API` come from the host pod's env. They default to `SumerSports/claude-fleet-loadouts` and `https://api.github.com`, and are parsed by `parsePins`'s siblings `parseRepo` and `parseApiBase`. Platform-ops sets the same values on both pods.
- **Token.** It is minted in-process by the credential helper's minter: `{ owner, repositories: [repo], permissions: { contents: "read" } }`. It stays in memory only. The loadouts repo is always read-only (D168).
  - If the host has no GitHub App, a loadout step fails: "git-sync@1.0.0: token: the host has no GitHub App".
- **Resolve.** The tag `<id>/v<version>` is resolved to a commit on the default branch, exactly as in D161 (`loadoutFetch.resolveTag`). The host then downloads the tarball (`downloadTarball`, 25 MiB cap) and reads it in memory with `tarEntries`. Nothing is written to disk.
- **Checks.**
  - `loadouts/<id>/loadout.md`'s `version` must equal the pin.
  - `loadouts/<id>/<file>` must be a regular file (type `0`) of at most 65 536 bytes (`MAX_SCRIPT_BYTES`, equal to the broker's `ScriptRunMax`; inline `run` and inlined `./file` use the same cap in UTF-8 bytes), valid UTF-8, with no NUL.
  - Errors name the pin and the stage: "git-sync@1.0.0: resolve: tag git-sync/v1.0.0 is not on main".
- **Cache.** Results are cached for the fleet-host process lifetime, keyed by `(repo, id, version, file)` → `{ commit, text }`. Concurrent lookups share one fetch. A failure isn't cached.
  - Reconcile prefetches every loadout step of every valid host-config automation without waiting for it. A failure is logged as `host-config script fetch failed` `{name, loadout, file, error}`.
  - At run time a miss fetches again, and a failure fails the step.
  - A tag moved after the first fetch is not seen until fleet-host restarts.

## Broker script sessions (D180, D181)

`CREATE` gains a `script` field, which excludes `args`:

```json
{ "id": "auto-<runId>-<stepId>", "cols": 0, "rows": 0, "headless": true,
  "script": { "run": "<text>" | "exec": "/opt/…", "env": { "FLEET_RUN_ID": "…" }, "dir": "/workspace/automations/<automationId>", "timeoutMs": 240000 } }
```

**Validation.** The broker refuses a request unless all of these hold:
- exactly one of `run` (≤ 64 KiB) and `exec`;
- `env` keys match `^(FLEET|ARG)_[A-Z0-9_]+$`, with ≤ 64 keys and ≤ 256 KiB in total;
- `dir` is a clean absolute path under `/workspace/`;
- `timeoutMs` is between 5 000 and 7 200 000.

A refused request answers `CREATED {ok:false, error:"script: …"}`. A script session is always headless.

**Process.**
- `run` executes `/bin/bash -c <run> fleet-script`; `exec` executes the checked path with no arguments.
- `cwd` is `dir`, created 0700 if missing. stdin is `/dev/null`. The process gets its own session (`Setsid`), so it leads its process group.
- The env is the broker's (the container env, including `GIT_SYNC_IDENTITY` and `FLEET_HOST_CRED_ADDR`) with `PATH` replaced by the fixed system `PATH` above, plus `CLAUDE_FLEET_BROKER_SESSION_ID`, `FLEET_SCRATCH=<dir>` and `env`.
- stdout and stderr go to separate pipes. The first 512 KiB of stdout and the last 64 KiB of stderr are kept, each with a truncated flag.

**Deadline.** At `timeoutMs` the broker sends SIGTERM to the group, then SIGKILL after 5 s, and marks the session `timedOut`.

**Exit.**
- When the root process exits, the remaining group gets SIGKILL. Scripts must not leave background processes, as with loadout scripts.
- The pipes are drained for at most 2 s (`WaitDelay`).
- `exitCode` is the exit status, or 128+n when killed by signal n.

**Drain.** A script session is headless, so a drain treats it like a fresh step (D145): busy until it exits, and killed at `hardAt`. It gets no SIGINT at `softAt`: it has its own deadline. `ended` is `exit`, `drain-interrupted` or `drain-killed`.

**Other frames.** `ATTACH`, `INPUT` and `RESIZE` on a script session are refused ("script session"). The hub never forwards `script` or `RESULT` from a viewer, because `AttachHub` builds `CREATE` itself and whitelists the frames it passes on.

**`RESULT` (0x1f, host→broker) `{id, release?}` → `RESULTED` (0x20).**
- The reply is `{id, ok, error?, alive, exitCode, timedOut?, ended?, stdout, stderr, stdoutTruncated?, stderrTruncated?}`. stdout and stderr are base64 and present only once the session has ended, so a reply is at most about 770 KiB, under the 1 MiB frame cap.
- `release: true` kills a live session's group and removes the session.
- A non-script session answers `ok:false, error:"not a script session"`.
- An ended script session nobody released is removed 1 h after it ended.

**Capability.**
- `STATE` gains `features: ["script"]`. The host sends a script `CREATE` only to a broker whose last `STATE` (from the drain gate, or a one-shot `STATUS` when there's no gate) lists `script`.
- Otherwise the step fails: "the workspace's broker can't run script steps; update the runner image". So an old broker never sees a `script` field.

## Dispatch (D182)

`hostScriptExec.ts` implements `RunnerDeps.execScript` on the host:

1. **Wait for the drain gate.** As fresh steps do (D149), it waits for the gate to serve (`STEP_WAIT_MS`). It fails with "the workspace is still restarting" if the gate doesn't.
2. **Check the capability** (D181).
3. **Resolve the source.** A `path` becomes `exec`; a `loadout` becomes `run` = the cached text (D179).
4. **Run the lease fence** (an empty write transaction), as fresh steps do. No session-owner row is written, because a script has no claude transcript.
5. **Create the session.** It sends `CREATE` with session id `auto-<runId>-<stepId>`, `headless: true`, the step env from `scriptEnv`, `dir` = `/workspace/automations/<automationId>` and `timeoutMs` = the step's remaining budget. A budget under 5 s fails the step `timed-out` ("the run passed its timeout") before `CREATE`.
   - A `draining…` refusal marks the run for its one re-run and throws `interrupted by host restart` (D150), as fresh steps do.
6. **Poll every 2 s** with the fresh-step state function (`freshState`: drain gate, then broker instance, then `LIST`).
   - `ended`: `RESULT {release: true}`, then return `{exitCode, stdout, stderr, timedOut}`.
   - `interrupted`: throw `StepError(HOST_RESTART_ERROR, 'interrupted')`, leaving the session in the broker (retention drops it). `hostDrain.ts` already queues the one re-run for a headless `auto-<runId>-<step>` session that ended `drain-*`.
   - `missing`: fail with "the script session disappeared".
   - A host backstop at `timeoutMs + 30 s` releases the session (which kills it) and returns `timedOut: true`.
   - Any other failure after `CREATE` releases the session (errors ignored); `interrupted` doesn't.

A holder takeover mid-script: the new holder's `recover()` marks the run `interrupted`, then the holder releases every alive broker session whose `auto-<runId>-<step>` run id it just marked, so `concurrency: skip` isn't bypassed by an orphaned script.

The step row's detail gets `via: "workspace"` and `source`: `path` for an image script, or `git-sync@1.0.0 <commit12> automations/git-sync/fleet-git-sync.sh` for a loadout script.

**Re-runs.** A re-run starts the step from scratch, so a re-run script must be idempotent. git-sync is: it locks, then fetches, rebases and pushes.

## Output contract (D183)

The output contract is unchanged from the desktop (`scriptProtocol.ts`):
- **Inputs:** `FLEET_RUN_ID`, `FLEET_AUTOMATION`, `FLEET_ARGS`, `ARG_<NAME>`, `FLEET_STATE` and `FLEET_TRIGGER` in the env.
- **Outputs:** stdout JSON lines `{"todo"}`, `{"notify"}`, `{"state"}` and `{"next"}`, at most 50 emits per step.
- **Exit codes:** 0 continues, 10 ends the run as `nothing-to-do`, and anything else fails it. A failed or timed-out script posts nothing.

On the host:
- **Todos** go through `inbox.host.todoFromAutomation`, as today, and reach desktops through the remote inbox reads. A todo posted with `notify: true` or urgent also records a notice.
- **Notifies** go through a newly wired `emitNotify` → `inbox.host.notifyFromAutomation` (kind `post`). They are recorded undelivered (D131), and desktops pull them through `notices:feed` and pass them through the local policy (D132, D133). `post` is an accepted remote kind.
- **State** is saved per automation in the host store.

## Desktop (D185)

- `remoteAutomationRows.ts` and `remoteDrafts.ts` validate with `remote: true`, so a host row or draft with a `path` or `loadout` step is kept.
- `stepDetail` keeps `source` (one line, ≤ 300 characters).
- `RemoteAutomationDetail.tsx` lists script steps with `scriptSourceLabel` (`automationView.ts`): "script · /opt/…" or "script · git-sync@1.0.0 · automations/git-sync/fleet-git-sync.sh", plus the timeout. The local `AutomationsView.tsx` uses the same label when `run` is absent.

## The git-sync source (D186)

There is no second repo source. Platform-ops mirrors `loadouts/git-sync/` from `ImIOImI/claude-fleet-loadouts` into `SumerSports/claude-fleet-loadouts` unchanged, keeping `version: 1.0.0`, and its publish workflow tags it `git-sync/v1.0.0`.

Reasons:
- The App can't mint a token for the ImIOImI account.
- That repo has no tags.
- Trusting a personal account's repo for unattended runs adds an integrity root outside the org.

Until the mirror lands, form (a) works: platform-ops bakes the script from a pinned ImIOImI commit into `/opt/fleet-agent/bin/`, as thread 004 proposed.

## Testing

- **Go.** Run `go test -race ./...` in `broker/`. It covers spec validation, the exec-path check against a temp tree owned by the test uid, the capture caps, the deadline (SIGTERM, then SIGKILL of a `trap '' TERM` script), the exit code, SIGKILL of leftovers at exit, `RESULT`/`release`, retention, the drain `Interrupt` on a script session, and `STATE.features`.
- **TS unit.**
  - validator forms and refusals;
  - the runner passing `runId`, `stepId`, `def` and `source`;
  - `loadoutScript.ts` against `testGithubRepo.ts`: version mismatch, file missing or symlinked, over the cap, not on main, cache sharing and no-cache on failure;
  - `hostScriptExec.ts` with `fakeBroker` and `fakeDrainGate`: success, exit 10, failure, timeout backstop, draining refusal, interrupted, missing, no feature;
  - `hostAutomations` end to end with a fake broker that answers `RESULT`: a todo and a notify are recorded, the notify as an undelivered notice;
  - desktop row validation and the label.
- **Integration.** `broker.integration.test.ts`, against the real broker in CI, runs a `run` script that prints a todo and exits 10, and checks `RESULT`.
- **Not testable in this environment:** a real pod. The live check is in Appendix A.

## SPEC.md sections to update (in the implementation PR)

- **§4 broker frame table:** `CREATE.script`, `RESULT`/`RESULTED`, `STATE.features`; script sessions under *Headless sessions* (D145).
- **§7 Host automations:**
  - *Validation and refusals*: script steps are allowed in the two forms, and the rest is refused;
  - *Run-time gates*: `execScript` now runs;
  - a new *Script steps* bullet (D178–D184);
  - *Workspace deps*: `emitNotify`.
- **§7:** a new *Loadout scripts* paragraph next to *Pinned loadouts* (D179), and the env table (`FLEET_LOADOUTS_REPO`/`_API` read by both pods).
- **§6/§8 automations:**
  - *Script steps*: the remote forms;
  - *On a remote host*: no longer "only fresh prompt steps";
  - the remote detail pane;
  - the D-list (D178–D186).
- **§9 security:** the trust model above.

## Open questions

1. Inline `run:` text in the host config is reviewed in the same platform-ops PR as `path` and `loadout`. Should it also be allowed? This design refuses it, to keep to option B.
2. For git-sync's canonical home: mirror it into `SumerSports/claude-fleet-loadouts`, which this design assumes, or move it there and retire the ImIOImI copy?

## Appendix A: live check on green (Work and the owner's test agent)

1. Deploy a runner image and fleet-host with this change, and recreate the workspace pod. If a step fails with "the workspace's broker can't run script steps; update the runner image", the pod still runs the old broker.
2. Pin `git-sync-sumer` (it writes `/shared/.git-sync.d/sumer.json`) and add the automation to the host config:
   ```yaml
   automations:
     - definition:
         name: git-sync
         triggers: [{ schedule: { cron: "*/5 * * * *" } }, { manual: {} }]
         concurrency: skip
         steps:
           - id: sync
             script: { loadout: git-sync@1.0.0, file: automations/git-sync/fleet-git-sync.sh, runIn: $self, timeout: 4m }
   ```
   Until the mirror exists, use `script: { path: /opt/fleet-agent/bin/fleet-git-sync.sh, timeout: 4m }` with the script baked into the image.
3. Run it now from the desktop's remote automation detail. Expect the run to be `succeeded` or `nothing-to-do`, with step detail `via: workspace`, `source` set and an exit code.
4. Check that a new review file under `/shared/fleet-reviews/sumer-fleet-agent[bot]/` lands in `SumerSports/fleet-reviews` within one cycle, with the commit author from `GIT_SYNC_IDENTITY`.
5. Make the sync emit: for example, a file outside the author folder raises `git-sync:fleet-reviews:outside-edits`. Then check that the todo shows in the desktop's Activity for that workspace. For a notify, break the remote for three runs (`…:failing`) and check that the OS notification and the inbox entry arrive titled `<workspace> · git-sync can't sync …`.
6. Restart the workspace pod during a run (`kubectl rollout restart`). Expect the run `interrupted by host restart`, and one re-run after the new pod serves.
