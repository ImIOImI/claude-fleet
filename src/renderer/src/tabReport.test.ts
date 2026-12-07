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
