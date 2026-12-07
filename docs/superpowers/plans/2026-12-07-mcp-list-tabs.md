# `list_tabs` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fleet-state MCP tool `list_tabs` that returns each readable workspace's open tabs with the side-rail title and status, so sessions can name sibling tabs the way the user sees them.

**Architecture:** The renderer reports the tab/status view it already computes for the side rail's Open group over a fire-and-forget `tabs:report` IPC. Main keeps the latest report in memory. `list_tabs` reads it, scopes it to the caller's allowed workspaces, and decorates each tab with the title (`userSetName || aiTitle || firstUserMessage`, falling back to the tab-strip name) and `lastActiveAt` from the history store.

**Tech Stack:** Electron (main/preload/renderer), React, TypeScript, vitest, Playwright.

## Global Constraints

- Spec: `docs/superpowers/specs/2026-12-07-mcp-list-tabs-design.md`.
- Title formula is shared between the side rail and the tool: one function, `sessionDisplayTitle`, in `src/preload/sessionTitle.ts`.
- Status values: exactly `'waiting' | 'busy' | 'idle'`; waiting beats busy.
- `list_tabs` never widens scope: output ⊆ `ctx.allowedWorkspaces`.
- Deviation from spec: `tags` dropped (not needed to identify a tab; avoids a new ReadSource method).
- Run vitest per file: `npx vitest run <file>`. Typecheck both configs separately: `npm run typecheck:node` and `npm run typecheck:web`.

---

### Task 1: Shared title + renderer report builder

**Files:**
- Create: `src/preload/sessionTitle.ts`
- Create: `src/renderer/src/tabReport.ts`
- Test: `src/renderer/src/tabReport.test.ts`
- Modify: `tsconfig.web.json` (add `src/preload/sessionTitle.ts` to `include`)
- Modify: `src/renderer/src/components/SessionsPane.tsx:107-109` (use `sessionDisplayTitle`)

**Interfaces:**
- Produces:
  - `sessionDisplayTitle(s: { userSetName: string | null; aiTitle: string | null; firstUserMessage: string | null }): string | null`
  - `type TabStatus = 'waiting' | 'busy' | 'idle'`
  - `interface ReportedTab { tabId: string; claudeSessionId: string | null; status: TabStatus; active: boolean }`
  - `interface TabReportPayload { selectedWorkspaceId: string | null; workspaces: Array<{ workspaceId: string; tabs: ReportedTab[] }> }`
  - `buildTabReport(input: TabReportInput): TabReportPayload`

- [ ] **Step 1: Write the failing test** (`src/renderer/src/tabReport.test.ts`)

```ts
import { describe, it, expect } from 'vitest';
import { buildTabReport } from './tabReport';

const base = {
  liveBrokerByWorkspace: { w1: ['b1', 'b2', 'b3'] },
  claudeMappings: new Map([['w1', new Map([['b1', 'c1'], ['b2', 'c2']])]]),
  busyClaudeIds: new Set<string>(),
  waitingClaudeIds: new Set<string>(),
  busyBrokerByWorkspace: {} as Record<string, string[]>,
  activeTabByWorkspace: { w1: 'b2' } as Record<string, string>,
  selectedWorkspaceId: 'w1'
};

describe('buildTabReport', () => {
  it('keeps strip order, maps claude ids, flags the active tab', () => {
    const r = buildTabReport(base);
    expect(r.selectedWorkspaceId).toBe('w1');
    expect(r.workspaces[0].tabs).toEqual([
      { tabId: 'b1', claudeSessionId: 'c1', status: 'idle', active: false },
      { tabId: 'b2', claudeSessionId: 'c2', status: 'idle', active: true },
      { tabId: 'b3', claudeSessionId: null, status: 'idle', active: false }
    ]);
  });

  it('waiting beats busy for mapped tabs', () => {
    const r = buildTabReport({ ...base, busyClaudeIds: new Set(['c1']), waitingClaudeIds: new Set(['c1']) });
    expect(r.workspaces[0].tabs[0].status).toBe('waiting');
  });

  it('mapped tabs use the effective busy set, not the raw glyph', () => {
    const r = buildTabReport({ ...base, busyBrokerByWorkspace: { w1: ['b1'] } });
    expect(r.workspaces[0].tabs[0].status).toBe('idle');
  });

  it('unmapped tabs fall back to the glyph busy set', () => {
    const r = buildTabReport({ ...base, busyBrokerByWorkspace: { w1: ['b3'] } });
    expect(r.workspaces[0].tabs[2].status).toBe('busy');
  });

  it('reports workspaces with no live tabs as empty so main forgets them', () => {
    const r = buildTabReport({ ...base, liveBrokerByWorkspace: { w1: [] } });
    expect(r.workspaces).toEqual([{ workspaceId: 'w1', tabs: [] }]);
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `npx vitest run src/renderer/src/tabReport.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement**

`src/preload/sessionTitle.ts`:
```ts
export function sessionDisplayTitle(s: {
  userSetName: string | null;
  aiTitle: string | null;
  firstUserMessage: string | null;
}): string | null {
  return s.userSetName || s.aiTitle || s.firstUserMessage || null;
}
```

`src/renderer/src/tabReport.ts`:
```ts
export type TabStatus = 'waiting' | 'busy' | 'idle';

export interface ReportedTab {
  tabId: string;
  claudeSessionId: string | null;
  status: TabStatus;
  active: boolean;
}

export interface TabReportPayload {
  selectedWorkspaceId: string | null;
  workspaces: Array<{ workspaceId: string; tabs: ReportedTab[] }>;
}

export interface TabReportInput {
  liveBrokerByWorkspace: Record<string, string[]>;
  claudeMappings: Map<string, Map<string, string>>;
  /** Effective busy claude ids (peer status over glyph) — the side rail's set. */
  busyClaudeIds: Set<string>;
  waitingClaudeIds: Set<string>;
  busyBrokerByWorkspace: Record<string, string[]>;
  activeTabByWorkspace: Record<string, string>;
  selectedWorkspaceId: string | null;
}

export function buildTabReport(i: TabReportInput): TabReportPayload {
  const workspaces = Object.entries(i.liveBrokerByWorkspace).map(([workspaceId, ids]) => {
    const mapping = i.claudeMappings.get(workspaceId);
    const glyphBusy = new Set(i.busyBrokerByWorkspace[workspaceId] ?? []);
    const tabs = ids.map((tabId): ReportedTab => {
      const claudeSessionId = mapping?.get(tabId) ?? null;
      const status: TabStatus = claudeSessionId
        ? i.waitingClaudeIds.has(claudeSessionId) ? 'waiting' : i.busyClaudeIds.has(claudeSessionId) ? 'busy' : 'idle'
        : glyphBusy.has(tabId) ? 'busy' : 'idle';
      return { tabId, claudeSessionId, status, active: i.activeTabByWorkspace[workspaceId] === tabId };
    });
    return { workspaceId, tabs };
  });
  return { selectedWorkspaceId: i.selectedWorkspaceId, workspaces };
}
```

`tsconfig.web.json`: append `"src/preload/sessionTitle.ts"` to the `include` array.

`SessionsPane.tsx` — replace `displayTitle` body:
```ts
function displayTitle(s: SessionListItem): string {
  return sessionDisplayTitle(s) ?? '(untitled session)';
}
```
with `import { sessionDisplayTitle } from '../../../preload/sessionTitle';` at the top (match the relative path style other preload imports in that file use).

- [ ] **Step 4: Run tests** — `npx vitest run src/renderer/src/tabReport.test.ts` → PASS; `npm run typecheck:web` → no new errors.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(tabs): renderer tab report builder + shared session title"`

---

### Task 2: Main tab snapshot store + `listTabs` assembler

**Files:**
- Create: `src/main/tabSnapshot.ts`
- Test: `src/main/tabSnapshot.test.ts`

**Interfaces:**
- Consumes: `TabReportPayload` shape (re-declared in main as `TabReportPayload`; main must not import renderer code), `sessionDisplayTitle` from `../preload/sessionTitle.js`.
- Produces:
  - `sanitizeTabReport(payload: unknown): TabReportPayload | null`
  - `setTabReport(p: TabReportPayload): void`, `getTabReport(): TabReportPayload`
  - `interface TabLookups { workspaceName(id: string): Promise<string | undefined>; tabNames(id: string): Promise<Map<string, string>>; session(id: string): Promise<{ userSetName: string | null; aiTitle: string | null; firstUserMessage: string | null; lastActiveAt: number | null } | null> }`
  - `listTabs(p: TabReportPayload, allowed: Set<string>, workspaceId: string | undefined, look: TabLookups): Promise<ListedWorkspace[]>`
  - `ListedWorkspace = { workspaceId; workspaceName; selected: boolean; tabs: ListedTab[] }`, `ListedTab = { position; tabId; claudeSessionId; title; tabName; status; active; current; lastActiveAt; lastActiveAt_iso }`

- [ ] **Step 1: Write the failing test** (`src/main/tabSnapshot.test.ts`)

```ts
import { describe, it, expect } from 'vitest';
import { listTabs, sanitizeTabReport, type TabLookups } from './tabSnapshot.js';

const report = {
  selectedWorkspaceId: 'w1',
  workspaces: [
    { workspaceId: 'w1', tabs: [
      { tabId: 'b1', claudeSessionId: 'c1', status: 'busy' as const, active: false },
      { tabId: 'b2', claudeSessionId: null, status: 'idle' as const, active: true }
    ] },
    { workspaceId: 'w2', tabs: [{ tabId: 'b9', claudeSessionId: 'c9', status: 'waiting' as const, active: true }] }
  ]
};

const look: TabLookups = {
  workspaceName: async (id) => ({ w1: 'Fleet', w2: 'Other' })[id],
  tabNames: async () => new Map([['b1', 'main'], ['b2', 'session 2'], ['b9', 'main']]),
  session: async (id) =>
    id === 'c1' ? { userSetName: null, aiTitle: 'Session check', firstUserMessage: 'hi', lastActiveAt: 0 }
    : id === 'c9' ? { userSetName: 'Renamed', aiTitle: 'x', firstUserMessage: null, lastActiveAt: null }
    : null
};

describe('listTabs', () => {
  it('decorates tabs with title, position, current, ISO time', async () => {
    const [w1] = await listTabs(report, new Set(['w1']), undefined, look);
    expect(w1).toMatchObject({ workspaceId: 'w1', workspaceName: 'Fleet', selected: true });
    expect(w1.tabs[0]).toMatchObject({
      position: 1, tabId: 'b1', title: 'Session check', tabName: 'main', status: 'busy',
      active: false, current: false, lastActiveAt: 0, lastActiveAt_iso: '1970-01-01T00:00:00.000Z'
    });
    expect(w1.tabs[1]).toMatchObject({ position: 2, title: 'session 2', active: true, current: true, lastActiveAt_iso: null });
  });

  it('scopes to the allowed set', async () => {
    const out = await listTabs(report, new Set(['w1']), undefined, look);
    expect(out.map((w) => w.workspaceId)).toEqual(['w1']);
  });

  it('current is false outside the selected workspace', async () => {
    const out = await listTabs(report, new Set(['w1', 'w2']), 'w2', look);
    expect(out[0].tabs[0]).toMatchObject({ title: 'Renamed', active: true, current: false, status: 'waiting' });
  });

  it('rejects an unreadable workspace_id', async () => {
    await expect(listTabs(report, new Set(['w1']), 'w2', look)).rejects.toThrow('workspace not readable: w2');
  });

  it('returns an empty tab list for a readable workspace with no report', async () => {
    const out = await listTabs({ selectedWorkspaceId: null, workspaces: [] }, new Set(['w1']), 'w1', look);
    expect(out).toEqual([{ workspaceId: 'w1', workspaceName: 'Fleet', selected: false, tabs: [] }]);
  });
});

describe('sanitizeTabReport', () => {
  it('accepts a valid payload', () => {
    expect(sanitizeTabReport(report)).toEqual(report);
  });
  it('rejects bad status, bad ids, non-arrays', () => {
    expect(sanitizeTabReport({ selectedWorkspaceId: null, workspaces: 'x' })).toBeNull();
    expect(sanitizeTabReport({ selectedWorkspaceId: null, workspaces: [{ workspaceId: 'w', tabs: [{ tabId: 'b', claudeSessionId: null, status: 'nope', active: false }] }] })).toBeNull();
    expect(sanitizeTabReport({ selectedWorkspaceId: 5, workspaces: [] })).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `npx vitest run src/main/tabSnapshot.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement** `src/main/tabSnapshot.ts`

```ts
// Latest renderer report of open tabs (the side rail's Open group), served by
// the `list_tabs` MCP tool. In-memory only: the renderer re-reports on change.
import { sessionDisplayTitle } from '../preload/sessionTitle.js';

export type TabStatus = 'waiting' | 'busy' | 'idle';
export interface ReportedTab { tabId: string; claudeSessionId: string | null; status: TabStatus; active: boolean }
export interface TabReportPayload {
  selectedWorkspaceId: string | null;
  workspaces: Array<{ workspaceId: string; tabs: ReportedTab[] }>;
}

const MAX_WORKSPACES = 500;
const MAX_TABS = 200;
const STATUSES = new Set<TabStatus>(['waiting', 'busy', 'idle']);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;

export function sanitizeTabReport(payload: unknown): TabReportPayload | null {
  const p = payload as Partial<TabReportPayload> | null;
  if (!p || typeof p !== 'object') return null;
  if (p.selectedWorkspaceId !== null && !isId(p.selectedWorkspaceId)) return null;
  if (!Array.isArray(p.workspaces) || p.workspaces.length > MAX_WORKSPACES) return null;
  const workspaces: TabReportPayload['workspaces'] = [];
  for (const w of p.workspaces) {
    if (!w || !isId(w.workspaceId) || !Array.isArray(w.tabs) || w.tabs.length > MAX_TABS) return null;
    const tabs: ReportedTab[] = [];
    for (const t of w.tabs) {
      if (!t || !isId(t.tabId) || !(t.claudeSessionId === null || isId(t.claudeSessionId))) return null;
      if (!STATUSES.has(t.status) || typeof t.active !== 'boolean') return null;
      tabs.push({ tabId: t.tabId, claudeSessionId: t.claudeSessionId, status: t.status, active: t.active });
    }
    workspaces.push({ workspaceId: w.workspaceId, tabs });
  }
  return { selectedWorkspaceId: p.selectedWorkspaceId ?? null, workspaces };
}

let latest: TabReportPayload = { selectedWorkspaceId: null, workspaces: [] };
export function setTabReport(p: TabReportPayload): void { latest = p; }
export function getTabReport(): TabReportPayload { return latest; }

export interface TabLookups {
  workspaceName(id: string): Promise<string | undefined>;
  tabNames(id: string): Promise<Map<string, string>>;
  session(id: string): Promise<{
    userSetName: string | null; aiTitle: string | null; firstUserMessage: string | null; lastActiveAt: number | null;
  } | null>;
}

export interface ListedTab {
  position: number;
  tabId: string;
  claudeSessionId: string | null;
  title: string;
  tabName: string | null;
  status: TabStatus;
  active: boolean;
  current: boolean;
  lastActiveAt: number | null;
  lastActiveAt_iso: string | null;
}
export interface ListedWorkspace { workspaceId: string; workspaceName: string; selected: boolean; tabs: ListedTab[] }

export async function listTabs(
  p: TabReportPayload,
  allowed: Set<string>,
  workspaceId: string | undefined,
  look: TabLookups
): Promise<ListedWorkspace[]> {
  if (workspaceId !== undefined && !allowed.has(workspaceId)) throw new Error(`workspace not readable: ${workspaceId}`);
  const ids = workspaceId !== undefined ? [workspaceId] : p.workspaces.map((w) => w.workspaceId).filter((id) => allowed.has(id));
  return Promise.all(ids.map(async (id) => {
    const reported = p.workspaces.find((w) => w.workspaceId === id)?.tabs ?? [];
    const selected = p.selectedWorkspaceId === id;
    const names = reported.length ? await look.tabNames(id) : new Map<string, string>();
    const tabs = await Promise.all(reported.map(async (t, i): Promise<ListedTab> => {
      const s = t.claudeSessionId ? await look.session(t.claudeSessionId) : null;
      const tabName = names.get(t.tabId) ?? null;
      const lastActiveAt = s?.lastActiveAt ?? null;
      return {
        position: i + 1,
        tabId: t.tabId,
        claudeSessionId: t.claudeSessionId,
        title: (s && sessionDisplayTitle(s)) ?? tabName ?? '(untitled session)',
        tabName,
        status: t.status,
        active: t.active,
        current: selected && t.active,
        lastActiveAt,
        lastActiveAt_iso: lastActiveAt === null ? null : new Date(lastActiveAt).toISOString()
      };
    }));
    return { workspaceId: id, workspaceName: (await look.workspaceName(id)) ?? id, selected, tabs };
  }));
}
```

- [ ] **Step 4: Run tests** — `npx vitest run src/main/tabSnapshot.test.ts` → PASS.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(tabs): main tab snapshot store + listTabs assembler"`

---

### Task 3: Wire IPC, preload, App effect, and the `list_tabs` MCP tool

**Files:**
- Modify: `src/preload/index.ts` (new `tabs` namespace)
- Modify: `src/renderer/src/App.tsx` (report effect)
- Modify: `src/main/mcpCore.ts` (handler injection + tool)
- Modify: `src/main/ipc.ts` (`ipcMain.on('tabs:report')`, `setTabsHandler`)
- Test: `src/main/mcpCore.test.ts` (tool wiring), `src/main/__snapshots__/mcpServer.contract.json` (regenerate), `tests/mcp-server.spec.ts` (tool list)

**Interfaces:**
- Consumes: `buildTabReport`, `TabReportPayload` (Task 1); `sanitizeTabReport`, `setTabReport`, `getTabReport`, `listTabs` (Task 2).
- Produces: `window.api.tabs.report(p: TabReportPayload): void`; `setTabsHandler(fn: TabsHandler)` where `type TabsHandler = (allowed: Set<string>, workspaceId: string | undefined) => Promise<unknown>`.

- [ ] **Step 1: Write the failing MCP test** — add to `src/main/mcpCore.test.ts` (follow the file's existing `callTool` setup for read source / scope resolver):

```ts
describe('list_tabs', () => {
  it('passes the allowed set and workspace_id to the handler', async () => {
    const seen: Array<[string[], string | undefined]> = [];
    setTabsHandler(async (allowed, ws) => { seen.push([[...allowed].sort(), ws]); return [{ workspaceId: 'w1' }]; });
    const out = await callTool({ name: 'list_tabs', arguments: { workspace_id: 'w1' } }, 'w1');
    expect(seen).toEqual([[['w1'], 'w1']]);
    expect(out).toBeDefined();
  });
});
```

- [ ] **Step 2: Run** — `npx vitest run src/main/mcpCore.test.ts -t list_tabs` → FAIL (`setTabsHandler` not exported / Unknown tool).

- [ ] **Step 3: Implement**

`mcpCore.ts`, next to the other injected handlers:
```ts
/** Injected by ipc.ts: open tabs from the renderer's latest report, scoped to `allowed`. */
export type TabsHandler = (allowed: Set<string>, workspaceId: string | undefined) => Promise<unknown>;
let tabsHandler: TabsHandler | null = null;
export function setTabsHandler(fn: TabsHandler | null): void {
  tabsHandler = fn;
}
```
Tool entry in `TOOLS` (after `session_summary`):
```ts
  {
    name: 'list_tabs',
    description:
      "Open terminal tabs per workspace, as the user sees them in the side rail's Open group: " +
      '{ workspaceId, workspaceName, selected, tabs: [{ position, tabId, claudeSessionId, title, tabName, ' +
      'status (waiting|busy|idle), active, current, lastActiveAt, lastActiveAt_iso }] } in tab-strip order. ' +
      'Your own workspace plus any you hold read on; optional workspace_id narrows to one. ' +
      'When telling the user about a tab, call it by `title` (add "tab <position>" only if titles collide) — ' +
      'never by id unless asked. Your own tab is the one whose tabId equals $CLAUDE_FLEET_BROKER_SESSION_ID.',
    inputSchema: { type: 'object', properties: { workspace_id: { type: 'string' } } },
    run: async (_rs, a, ctx) => {
      if (!tabsHandler) throw new Error('list_tabs is unavailable (no handler wired)');
      return tabsHandler(ctx.allowedWorkspaces, typeof a.workspace_id === 'string' ? a.workspace_id : undefined);
    }
  },
```

`ipc.ts` — import `setTabsHandler` with the other mcpCore setters, `getSession` from `./db.js`, `readInventory` from `./sessions.js`, and `{ sanitizeTabReport, setTabReport, getTabReport, listTabs }` from `./tabSnapshot.js`. Next to `ipcMain.on('perf:samples', …)`:
```ts
  // One-way renderer→main snapshot of the side rail's open tabs, served by list_tabs.
  ipcMain.on('tabs:report', (_e, payload: unknown) => {
    const report = sanitizeTabReport(payload);
    if (report) setTabReport(report);
  });
```
Next to `setPlanUsageHandler(...)`:
```ts
  setTabsHandler(async (allowed, workspaceId) => {
    const all = await listAllWorkspaces();
    return listTabs(getTabReport(), allowed, workspaceId, {
      workspaceName: async (id) => all.find((w) => w.id === id)?.name,
      tabNames: async (id) => new Map((await readInventory(id)).sessions.map((s) => [s.id, s.name])),
      session: (id) => getSession(id).catch(() => null)
    });
  });
```

`preload/index.ts` — new namespace beside `perf`:
```ts
  tabs: {
    /** Fire-and-forget: the side rail's open tabs + status, for the list_tabs MCP tool. */
    report: (payload: {
      selectedWorkspaceId: string | null;
      workspaces: Array<{ workspaceId: string; tabs: Array<{ tabId: string; claudeSessionId: string | null; status: 'waiting' | 'busy' | 'idle'; active: boolean }> }>;
    }): void => ipcRenderer.send('tabs:report', payload)
  },
```

`App.tsx` — after `effectiveBusySessionIds` is defined:
```ts
  const tabReportKey = useRef('');
  useEffect(() => {
    if (!apiReady) return;
    const report = buildTabReport({
      liveBrokerByWorkspace,
      claudeMappings,
      busyClaudeIds: effectiveBusySessionIds,
      waitingClaudeIds: waitingSessionIds,
      busyBrokerByWorkspace,
      activeTabByWorkspace,
      selectedWorkspaceId
    });
    const key = JSON.stringify(report);
    if (key === tabReportKey.current) return;
    tabReportKey.current = key;
    window.api.tabs.report(report);
  }, [apiReady, liveBrokerByWorkspace, claudeMappings, effectiveBusySessionIds, waitingSessionIds, busyBrokerByWorkspace, activeTabByWorkspace, selectedWorkspaceId]);
```
with `import { buildTabReport } from './tabReport';`.

`tests/mcp-server.spec.ts`: add `'list_tabs'` to the `arrayContaining` tool list.

- [ ] **Step 4: Run** — `npx vitest run src/main/mcpCore.test.ts src/main/tabSnapshot.test.ts src/renderer/src/tabReport.test.ts` → PASS; `npx vitest run src/main/mcpServer.contract.test.ts -u` then inspect the snapshot diff (only `list_tabs` added); `npm run typecheck:node` and `npm run typecheck:web` → no new errors.

- [ ] **Step 5: Commit** — `git add -A && git commit -m "feat(mcp): list_tabs tool fed by renderer tabs:report"`

---

### Task 4: SPEC.md

**Files:**
- Modify: `docs/SPEC.md` — §6 IPC surface (add `tabs:report` near the other one-way renderer→main sends, e.g. `perf:samples`); §11 Fleet-state MCP tool list (add `list_tabs`).

- [ ] **Step 1:** Add to §6:
  `- tabs:report(payload)` (one-way `send`) — the renderer's open-tab snapshot `{ selectedWorkspaceId, workspaces: [{ workspaceId, tabs: [{ tabId, claudeSessionId, status, active }] }] }`, built by `tabReport.ts:buildTabReport` from the same state as the side rail's Open group and sent on change. Main validates it (`tabSnapshot.ts:sanitizeTabReport`) and keeps only the latest, in memory.
- [ ] **Step 2:** Add to §11:
  `list_tabs({ workspace_id? })` — open tabs per readable workspace in strip order: `title` (`userSetName || aiTitle || firstUserMessage`, else the tab-strip name), `status` (waiting|busy|idle, as the side rail shows it), `active`, `current`, `position`, ids, `lastActiveAt`. Source: the latest `tabs:report`; a workspace with no report yet returns `tabs: []`.
- [ ] **Step 3: Commit** — `git add docs/SPEC.md && git commit -m "docs(spec): tabs:report IPC + list_tabs MCP tool"`
