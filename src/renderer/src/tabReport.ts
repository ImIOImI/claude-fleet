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
        ? i.waitingClaudeIds.has(claudeSessionId)
          ? 'waiting'
          : i.busyClaudeIds.has(claudeSessionId)
            ? 'busy'
            : 'idle'
        : glyphBusy.has(tabId)
          ? 'busy'
          : 'idle';
      return { tabId, claudeSessionId, status, active: i.activeTabByWorkspace[workspaceId] === tabId };
    });
    return { workspaceId, tabs };
  });
  return { selectedWorkspaceId: i.selectedWorkspaceId, workspaces };
}
