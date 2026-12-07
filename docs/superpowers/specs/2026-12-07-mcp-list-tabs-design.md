# `list_tabs` — open tabs over fleet-state MCP

**Date:** 2026-12-07
**Status:** design approved, awaiting spec review

## Goal

A session can name another open tab in its workspace the way the user sees it — by the title shown in the side rail's **Open** group — instead of by a session UUID or broker id. "The *Session check* tab is waiting on you", not "session `966f1e5e…` is waiting".

## Approach

The renderer already computes the Open group: live tab ids per workspace (`liveBrokerByWorkspace`), the broker→claude mapping (`summaryForBrokerSession`), the effective busy/waiting sets (`resolveBusyClaudeIds`, `resolveWaitingClaudeIds`), the current tab, and the row title (`displayTitle`). Main does not re-derive any of it. The renderer reports the snapshot it renders; main caches it; MCP serves it.

The MCP server runs in the same Electron process as the renderer, so a snapshot exists whenever the tool can answer. Before the first report (a moment at boot) a workspace has no entry and the tool returns an empty `tabs` list for it.

## Components

### 1. Renderer: report effect (`App.tsx`)

One effect, keyed on the inputs the Open group already uses (`liveBrokerByWorkspace`, `openSessions`, effective busy/waiting sets, current tab, session list items). For each workspace with live tabs it builds:

```ts
interface TabReport {
  workspaceId: string;
  tabs: Array<{
    tabId: string;                 // broker session id
    claudeSessionId: string | null; // null until the mapping is learned
    title: string;                 // displayTitle(item); tab-strip name when unmapped
    status: 'waiting' | 'busy' | 'idle';
    current: boolean;              // the row highlighted in the side rail
    lastActiveAt: number | null;
    tags: string[];
  }>; // tab-strip order
}
```

The builder is a pure function (`tabReport.ts`) so it is unit-testable; `displayTitle` moves out of `SessionsPane.tsx` into a shared module so the rail and the report cannot diverge. The effect sends `TabReport[]` via `tabs:report` only when the serialized value changes. A workspace that drops to zero live tabs is sent with `tabs: []` so main forgets it.

### 2. IPC: `tabs:report` (fire-and-forget)

`ipcRenderer.send('tabs:report', reports: TabReport[])`, exposed as `window.api.tabs.report`. Main validates shape (strings, enum, array lengths capped) and replaces its `Map<workspaceId, TabReport>` entries. No reply.

### 3. Main: tab snapshot store (`tabSnapshot.ts`)

In-memory `Map<workspaceId, TabReport>` with `set(reports)` and `get(workspaceIds)`. Not persisted. Cleared for a workspace on remove.

### 4. MCP: `list_tabs`

- **Args:** `workspace_id?` (string).
- **Scope:** omitted → caller's workspace plus every workspace it holds `read` on; given → that workspace, rejected if not readable. Same grant check as the other read tools.
- **Returns:** `Array<{ workspaceId, workspaceName, tabs: [...TabReport tabs, + position (1-based strip order), + lastActiveAt_iso] }>`.
- **Description text** tells the model: refer to tabs by `title` (add the position, e.g. "tab 2, *Session check*", only when titles collide); find your own tab by matching `$CLAUDE_FLEET_BROKER_SESSION_ID` to `tabId`; never show ids to the user unless asked.

## Error handling

- Malformed `tabs:report` payloads are dropped and logged once per type (`logError`, `tabs-report-invalid`).
- Unknown or unreadable `workspace_id` → the same RPC error the other scoped read tools return.
- No snapshot yet → `tabs: []`, not an error.

## Testing

- Unit: `tabReport.ts` (title fallback when unmapped, waiting beats busy, current flag, strip order); `tabSnapshot.ts` (replace, forget on empty); `list_tabs` scoping (own, granted, refused) and `position`/ISO decoration.
- Contract: add `list_tabs` to the `mcpServer.test.ts` tool-surface pin and the e2e `tests/mcp-*.spec.ts` list.
- Host: with three tabs open, ask one session "which tabs are open and what is each doing?" and check the answer uses the side-rail titles and matching statuses.

## SPEC.md updates

- §6 IPC surface: `tabs:report`.
- §11 Fleet-state MCP: `list_tabs`.

## Out of scope

- Writing to tabs (focus, rename, post) — `committee_post` already covers messaging.
- Top-rail tab names as a separate field; `title` falls back to them only when no session is mapped.
- Persisting snapshots across restarts.
