# Vault env changes prompt a recreate

Date: 2026-12-07
Status: approved (Troy, 2026-12-07)
Issue: https://github.com/ImIOImI/claude-fleet/issues/650

## Problem

A workspace's env is fixed when its container is created (or its local process spawned). Changing a vault value only sets the vault line's `pending` flag; stop/start reuses the container, and the only recreate path is Edit → Save → **Restart now**. Removing a workspace's line drops the key (no fallback to root) with no prompt at all.

## Rule

A workspace's env is **stale** when `isEnvPending` (`src/main/envApplied.ts`) is true: the hash recorded at create/spawn (`<stateDir>/<id>/env-applied.json`) differs from `envHash(vault.resolveWorkspaceEnv(id))`. A workspace with no recorded hash is not stale. A stopped local workspace is never stale (next spawn applies). Whenever a workspace is stale, the UI prompts to apply; nothing recreates silently.

## Design

### Main
- `Workspace` summaries from `workspace:list` gain `envStale: boolean` (container and local; always false for remote). Computed with `isEnvPending` using the same deps as `vault:list`'s `pendingFor`.
- Every mutating `vault:*` handler (`putKey`, `renameKey`, `deleteKey`, `setLine`, `removeLine`, `copyWorkspace`, `applyWorkspaceEdits`, `deleteAllForWorkspace`) calls `invalidateWorkspaceList()` and emits the existing workspace-changed push so the renderer refreshes.

### Renderer
- **Running/paused container, `envStale`:** a sticky banner on the workspace's TerminalPane: "Vault env changed · **Recreate now**", with a note "Rebuilds the container; /workspace, /shared and .claude are kept." Recreate uses the existing `applyContainerEdit` path (`restartFromBanner`).
- The Edit → Save banner (`restartBannerIds`, image/resources/mounts edits) uses the same component; its text changes from "Changes apply on next start." to "Recreate to apply these changes." with button **Recreate now**.
- **Running local workspace, `envStale`:** banner "Vault env changed · **Restart sessions**": respawns each open tab with resume, the same action as the tab menu's Refresh.
- **Dismiss:** hides the env banner for that workspace until the vault changes again (renderer remembers the dismissal keyed by workspace; any vault mutation push clears dismissals).
- **Starting a stale stopped container** (chip Start/resume and Saved-tab Resume): a confirm dialog (ModalBackdrop) "Env changed since this container was created." with **Recreate & start** (default) and **Start as-is**. Recreate & start goes through `applyContainerEdit`.
- **Vault lines:** a pending line's "recreate to apply" badge becomes a **Recreate now** button (container) / **Restart** button (local, running), calling the same actions.
- **Chip ⋮ menu:** a **Recreate** item for every container workspace (confirm inline: "Rebuild the container? /workspace, /shared and .claude are kept.").
- **Removing a line** whose key has a root value: the confirm says "<workspace> loses <KEY>; it won't fall back to the root value." The recreate banner then appears via `envStale`.

### Out of scope
Injecting env into broker sessions without a recreate (needs a broker protocol change and a runner image).

## Testing
- Unit: `envStale` in `workspace:list` (stale/not stale/no hash/stopped local/remote); vault mutations invalidate the list; the start-prompt decision helper (pure: `startAction({ kind, state, envStale }) → 'start' | 'prompt'`).
- UI (banner, dialog, buttons, menu item) verified on host.

## SPEC.md
§5 (TerminalPane banner, chip menu Recreate, start dialog, vault line actions), §6 (`workspace:list` `envStale`; vault mutations invalidate the list).
