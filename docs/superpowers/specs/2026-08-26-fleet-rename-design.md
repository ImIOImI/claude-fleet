# Fleet — rename `claude-fleet` → Fleet — design

The app is becoming agent-agnostic; the name `claude-fleet` hard-codes an
assumption (Claude) that is no longer true. This renames the **product** to
**Fleet** and the state MCP server to **`fleet-state`**.

The core insight that keeps this cheap: **the rename is a subtraction, not a
find-replace.** The product was always "the fleet" with a vendor prefix; we
drop the prefix. The architecture's existing vocabulary (`fleetRoot`, "cost
across the fleet", the Fleet scope toggle) already uses the word, so it stays
accurate and untouched. Only the *product-name* occurrences of `claude-fleet`
change. It also matches the public site, fleet-agents.com, which already calls
the product Fleet.

## Decisions (locked with the user)

| Area | Decision |
|---|---|
| Product name | **`claude-fleet` → Fleet.** Drops "claude" for agent-agnosticism and keeps the name users and the site already use. |
| Capitalization | **"Fleet"** (capital F) when naming the product in prose, titles and messages; lowercase **`fleet`** in identifiers and where the surrounding element is styled lowercase (the first-run eyebrow, log prefixes). |
| The common noun "fleet" | **Kept.** UI text describing the actual fleet of workspaces ("Fleet root", "cost across the fleet", the Fleet scope toggle) stays as is. Product and noun now share a word; that's intended, not a collision to engineer around. |
| MCP server name | **`claude-fleet-state` → `fleet-state`.** Drops `claude`; now also reads as the product's state server. |
| MCP migration | **Aliased, not hard-cut.** Register `fleet-state` alongside `claude-fleet-state` for one release, migrate all callers, then drop the old name. It's a contract other things type. |
| Bare `fleet` MCP name | **Reserved, not used here.** The state server is the read-only observability+committee surface; leave the unqualified name for a possible future action server. |
| Ownability / trademark | **Deferred.** "Fleet" is a generic word (SEO crowding, existing products with the name); acceptable at the current audience, revisit if it becomes a product. The domain fleet-agents.com disambiguates. |
| Rollout | **Phased by risk** (below). Zero-risk brand strings first; packaging/repo/registry next; the MCP contract last. |

## Why Fleet (rationale, for the record)

- **Solves the actual problem**: drops "claude" and says nothing about *which*
  agent.
- **Already the name in use**: the site, the left rail, the common noun and
  `fleet-state` all say "fleet", so the rename shrinks vocabulary instead of
  adding a word.
- **Superseded "Admiral"**: an earlier pass picked Admiral (commander of the
  fleet). The user preferred plain Fleet: one word, no metaphor to explain.
- **Beat `agent-fleet`**: welds the product to a saturated buzzword and keeps
  the `X-fleet` placeholder shape. Tagline survives instead: **"Fleet —
  command a fleet of agents."**

## User-visible surface inventory

The rename target is only *product-name* occurrences. Grouped by where a human
encounters them and by change cost. (Purely-internal identifiers — container
labels `com.claude-fleet.*`, env var names, IPC channel strings — are out of
scope for the *user-visible* rename and tracked separately under Phase 2/3.)

### HARD — build config, packaging, OS integration
- `electron-builder.yml` → `productName: claude-fleet` (installer name, Start-menu/dock label, window title)
- `electron-builder.yml` → `appId: com.troyknapp.claudefleet` (bundle id in Win/macOS system listings) — **changing this is an identity break for existing installs; see Migration note**
- `package.json` → `name` + `description`
- `Makefile` → installer output filenames (`dist/claude-fleet Setup <ver>.exe`, portable target)
- App icon / branding assets carrying the name

### HARD — distribution / registry (rebuild + re-push)
- Runner image ref `ghcr.io/imioimi/claude-fleet/runner:latest` (README + docker.ts)
- Loadout refs `ghcr.io/<owner>/claude-fleet-loadouts/<id>` (separate repo)
- GitHub repo names `claude-fleet` / `claude-fleet-loadouts` (the URL is a visible surface)
- CI artifact names `claude-fleet-<os>` + release-notes body (`build-app.yml`)

### MEDIUM — the one contract
- MCP server name `claude-fleet-state` → `fleet-state` (`mcpServer.ts`, referenced in `docker.ts`, `local.ts`, skills, docs, and root `CLAUDE.md` as `mcp__claude-fleet-state__*`)

### EASY — plain strings (safe, reversible)
- Window title (`src/main/index.ts`)
- First-run landing (`App.tsx`): eyebrow "claude fleet", heading
- Workspace tab-strip title (`WorkspaceTabStrip.tsx`)
- Startup log lines `[claude-fleet] error log:` and `claude-fleet <ver> starting` (`index.ts`)
- Error copy (`mcpListenerError.ts` "another claude-fleet instance…")
- Broker log prefix `claude-fleet-broker:` (`broker/cmd/broker/main.go`)
- Docs: `README.md` (both repos), `docs/SPEC.md`, `CLAUDE.md`
- Left rail nav label; Settings "Fleet root (host path)"; Observability "Fleet · cost across N workspaces" + scope toggle *(already correct — KEEP; listed so we consciously don't touch them)*

## Rollout — phased by risk

Each phase is independently shippable and leaves the app fully working.

- **Phase 1 — Brand strings (zero risk).** Every EASY surface: window title,
  UI copy, logs, docs. No behavior change, no migration, no rebuild.
- **Phase 2 — Packaging & OS identity.** `productName`, `package.json`,
  Makefile output names, icons. Decide `appId` (see Migration note). Produces
  installers that *say* Fleet.
- **Phase 3 — Registry & repos.** Rename/redirect GHCR image + loadout paths,
  CI artifact names, and the GitHub repos. Cross-repo; coordinate with
  `claude-fleet-loadouts`.
- **Phase 4 — MCP contract (`fleet-state`), last.** Register the new name
  aliased alongside the old, migrate every caller (skills, docs, `docker.ts`,
  root `CLAUDE.md`), ship one release with both, then remove
  `claude-fleet-state`.

## Migration notes

- **`appId` is a one-way door for existing installs.** Changing
  `com.troyknapp.claudefleet` makes the OS treat Fleet as a *different app*
  (new user-data dir, no auto-update continuity from old installs). Options: (a)
  keep the old `appId`, only change the display `productName` — cleanest for
  continuity; (b) change it and document a one-time reinstall. **Recommend (a)**
  unless there's a reason to sever old installs.
- **`userData` path** (`~/.config/claude-fleet/…`) is derived from the app name;
  if it changes, existing workspaces/manifests/vault/history don't carry over.
  Tie this decision to the `appId` decision — treat them as one call.
- **MCP alias window** is what makes Phase 4 non-breaking. Never rename the
  server without the overlap release.

## Verification

Per repo convention, UI changes are gated by `typecheck` + `test:unit` +
`build` in-container; a human eyeballs the actual app on the host (no display
here). Additionally:
- Phase 4: the MCP tool surface is pinned by `mcpServer.test.ts` (unit) and
  `tests/mcp-*.spec.ts` (e2e) — both must assert the new `fleet-state` name and
  the alias during the overlap release.
- Any change here that touches an IPC channel, data model, or the security
  model **must update `docs/SPEC.md` in the same commit** (spec-maintenance
  rule).

## Scope guard (YAGNI)

- **Not** renaming the common-noun "fleet" anywhere it's correct.
- **Not** claiming the bare `fleet` MCP name in this work.
- **Not** buying domains / filing trademarks (deferred with the ownability
  decision).
- **Not** a big-bang rename — each phase stands alone; we can stop after any
  phase and the app is coherent.
