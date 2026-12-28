// Latest renderer report of open tabs (the side rail's Open group), served by
// the `list_tabs` MCP tool. In-memory only: the renderer re-reports on change.
import { sessionDisplayTitle } from '../preload/sessionTitle.js';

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

const MAX_WORKSPACES = 500;
const MAX_TABS = 200;
const STATUSES = new Set<unknown>(['waiting', 'busy', 'idle']);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;

export function sanitizeTabReport(payload: unknown): TabReportPayload | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { selectedWorkspaceId?: unknown; workspaces?: unknown };
  if (p.selectedWorkspaceId !== null && !isId(p.selectedWorkspaceId)) return null;
  if (!Array.isArray(p.workspaces) || p.workspaces.length > MAX_WORKSPACES) return null;
  const workspaces: TabReportPayload['workspaces'] = [];
  for (const w of p.workspaces as Array<{ workspaceId?: unknown; tabs?: unknown } | null>) {
    if (!w || !isId(w.workspaceId) || !Array.isArray(w.tabs) || w.tabs.length > MAX_TABS) return null;
    const tabs: ReportedTab[] = [];
    for (const t of w.tabs as Array<Record<string, unknown> | null>) {
      if (!t || !isId(t.tabId) || !(t.claudeSessionId === null || isId(t.claudeSessionId))) return null;
      if (!STATUSES.has(t.status) || typeof t.active !== 'boolean') return null;
      tabs.push({ tabId: t.tabId, claudeSessionId: t.claudeSessionId, status: t.status as TabStatus, active: t.active });
    }
    workspaces.push({ workspaceId: w.workspaceId, tabs });
  }
  return { selectedWorkspaceId: p.selectedWorkspaceId, workspaces };
}

let latest: TabReportPayload = { selectedWorkspaceId: null, workspaces: [] };
export function setTabReport(p: TabReportPayload): void {
  latest = p;
}
export function getTabReport(): TabReportPayload {
  return latest;
}

export interface TabLookups {
  workspaceName(id: string): Promise<string | undefined>;
  tabNames(id: string): Promise<Map<string, string>>;
  /** The tab is popped out into its own window. */
  inWindow(tabId: string): boolean;
  session(id: string): Promise<{
    userSetName: string | null;
    aiTitle: string | null;
    firstUserMessage: string | null;
    lastActiveAt: number | null;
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
  inWindow: boolean;
  lastActiveAt: number | null;
  lastActiveAt_iso: string | null;
}
export interface ListedWorkspace {
  workspaceId: string;
  workspaceName: string;
  selected: boolean;
  tabs: ListedTab[];
}

export async function listTabs(
  p: TabReportPayload,
  allowed: Set<string>,
  workspaceId: string | undefined,
  look: TabLookups
): Promise<ListedWorkspace[]> {
  if (workspaceId !== undefined && !allowed.has(workspaceId)) throw new Error(`workspace not readable: ${workspaceId}`);
  const ids =
    workspaceId !== undefined ? [workspaceId] : p.workspaces.map((w) => w.workspaceId).filter((id) => allowed.has(id));
  return Promise.all(
    ids.map(async (id) => {
      const reported = p.workspaces.find((w) => w.workspaceId === id)?.tabs ?? [];
      const selected = p.selectedWorkspaceId === id;
      const names = reported.length ? await look.tabNames(id) : new Map<string, string>();
      const tabs = await Promise.all(
        reported.map(async (t, i): Promise<ListedTab> => {
          const s = t.claudeSessionId ? await look.session(t.claudeSessionId) : null;
          const tabName = names.get(t.tabId) ?? null;
          const inWindow = look.inWindow(t.tabId);
          const lastActiveAt = s?.lastActiveAt ?? null;
          return {
            position: i + 1,
            tabId: t.tabId,
            claudeSessionId: t.claudeSessionId,
            title: (s && sessionDisplayTitle(s)) ?? tabName ?? '(untitled session)',
            tabName,
            status: t.status,
            active: t.active,
            current: selected && t.active && !inWindow,
            inWindow,
            lastActiveAt,
            lastActiveAt_iso: lastActiveAt === null ? null : new Date(lastActiveAt).toISOString()
          };
        })
      );
      return { workspaceId: id, workspaceName: (await look.workspaceName(id)) ?? id, selected, tabs };
    })
  );
}
