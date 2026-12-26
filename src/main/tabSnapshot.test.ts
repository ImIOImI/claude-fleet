import { describe, it, expect } from 'vitest';
import { listTabs, sanitizeTabReport, type TabLookups } from './tabSnapshot.js';

const report = {
  selectedWorkspaceId: 'w1',
  workspaces: [
    {
      workspaceId: 'w1',
      tabs: [
        { tabId: 'b1', claudeSessionId: 'c1', status: 'busy' as const, active: false },
        { tabId: 'b2', claudeSessionId: null, status: 'idle' as const, active: true }
      ]
    },
    { workspaceId: 'w2', tabs: [{ tabId: 'b9', claudeSessionId: 'c9', status: 'waiting' as const, active: true }] }
  ]
};

const look: TabLookups = {
  workspaceName: async (id) => ({ w1: 'Fleet', w2: 'Other' } as Record<string, string>)[id],
  tabNames: async () => new Map([['b1', 'main'], ['b2', 'session 2'], ['b9', 'main']]),
  inWindow: () => false,
  session: async (id) =>
    id === 'c1'
      ? { userSetName: null, aiTitle: 'Session check', firstUserMessage: 'hi', lastActiveAt: 0 }
      : id === 'c9'
        ? { userSetName: 'Renamed', aiTitle: 'x', firstUserMessage: null, lastActiveAt: null }
        : null
};

describe('listTabs', () => {
  it('decorates tabs with title, position, current, ISO time', async () => {
    const [w1] = await listTabs(report, new Set(['w1']), undefined, look);
    expect(w1).toMatchObject({ workspaceId: 'w1', workspaceName: 'Fleet', selected: true });
    expect(w1.tabs[0]).toMatchObject({
      position: 1,
      tabId: 'b1',
      title: 'Session check',
      tabName: 'main',
      status: 'busy',
      active: false,
      current: false,
      inWindow: false,
      lastActiveAt: 0,
      lastActiveAt_iso: '1970-01-01T00:00:00.000Z'
    });
    expect(w1.tabs[1]).toMatchObject({ position: 2, title: 'session 2', active: true, current: true, lastActiveAt_iso: null });
  });

  it('marks popped-out tabs, which are never current in the main window', async () => {
    const [w1] = await listTabs(report, new Set(['w1']), undefined, { ...look, inWindow: (id) => id === 'b2' });
    expect(w1.tabs.map((t) => [t.tabId, t.inWindow, t.current])).toEqual([
      ['b1', false, false],
      ['b2', true, false]
    ]);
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
    expect(
      sanitizeTabReport({
        selectedWorkspaceId: null,
        workspaces: [{ workspaceId: 'w', tabs: [{ tabId: 'b', claudeSessionId: null, status: 'nope', active: false }] }]
      })
    ).toBeNull();
    expect(sanitizeTabReport({ selectedWorkspaceId: 5, workspaces: [] })).toBeNull();
  });
});
