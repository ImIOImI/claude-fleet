import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WindowRect } from '../preload/windowTypes.js';

const cursor = { x: 0, y: 0 };
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  screen: {
    getCursorScreenPoint: () => ({ ...cursor }),
    getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 3000, height: 2000 } }]
  }
}));

const { WindowManager } = await import('./windows.js');

let nextId = 1;
class FakeWin extends EventEmitter {
  id = nextId++;
  destroyed = false;
  sent: unknown[] = [];
  webContents = { send: (_c: string, s: unknown) => this.sent.push(s), getZoomFactor: () => 1 };
  constructor(public bounds: WindowRect) {
    super();
  }
  getBounds = (): WindowRect => this.bounds;
  getNormalBounds = (): WindowRect => this.bounds;
  getContentBounds = (): WindowRect => this.bounds;
  isDestroyed = (): boolean => this.destroyed;
  isVisible = (): boolean => true;
  isMinimized = (): boolean => false;
  focus = vi.fn();
  show = vi.fn();
  restore = vi.fn();
  setPosition = vi.fn();
  close(): void {
    this.emit('close');
    this.destroyed = true;
    this.emit('closed');
  }
}

const W = '01WORKSPACEA00000000000000';

function setup(persisted: unknown[] = [], inventory: Record<string, string[] | null> = { [W]: ['t1', 't2', 'browser-x'] }) {
  const m = new WindowManager();
  const main = new FakeWin({ x: 0, y: 0, width: 1400, height: 900 });
  const created: FakeWin[] = [];
  const writes: unknown[] = [];
  const moved: Array<[string, number]> = [];
  m.configure({
    createWindow: (_ws, bounds) => {
      const w = new FakeWin(bounds);
      created.push(w);
      return w as never;
    },
    readPersisted: () => persisted as never,
    writePersisted: async (w) => void writes.push(w),
    inventoryTabs: async (id) => (inventory[id] ? new Set(inventory[id]) : null),
    moveBrowserTab: (tabId, win) => void moved.push([tabId, (win as unknown as FakeWin).id]),
    logError: () => undefined
  });
  m.setMain(main as never);
  return { m, main, created, writes, moved };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 450));

describe('WindowManager', () => {
  beforeEach(() => {
    cursor.x = 0;
    cursor.y = 0;
  });

  it('pops a tab out into a new window and tells every window', async () => {
    const { m, main, created, moved, writes } = setup();
    m.popOut({ workspaceId: W, tabId: 'browser-x' }, undefined, main as never);
    expect(created).toHaveLength(1);
    const win = created[0];
    expect(m.windowOf('browser-x')).toBe(win.id);
    expect(moved).toEqual([['browser-x', win.id]]);
    expect(main.sent.at(-1)).toMatchObject({ mainWindowId: main.id, selfWindowId: main.id, windows: [{ windowId: win.id, tabs: ['browser-x'] }] });
    expect(win.sent.at(-1)).toMatchObject({ selfWindowId: win.id });
    await flush();
    expect(writes.at(-1)).toEqual([{ workspaceId: W, bounds: win.bounds, tabs: [{ workspaceId: W, tabId: 'browser-x' }] }]);
  });

  it('closing a popout returns its tabs to main; nothing is killed', async () => {
    const { m, main, created, moved, writes } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    m.moveTab({ workspaceId: W, tabId: 'browser-x' }, created[0].id);
    created[0].close();
    expect(m.windowOf('t1')).toBeNull();
    expect(moved.at(-1)).toEqual(['browser-x', main.id]);
    await flush();
    // Back to the persisted state at startup (none), so nothing is rewritten.
    expect(writes).toEqual([]);
  });

  it('moving the last tab out closes the window', () => {
    const { m, main, created } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    m.returnTab({ workspaceId: W, tabId: 't1' });
    expect(created[0].destroyed).toBe(true);
    expect(main.sent.at(-1)).toMatchObject({ windows: [] });
  });

  it('a drop on a popout strip moves the tab there', () => {
    const { m, main, created } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    const win = created[0];
    m.reportStrip(win as never, { x: 0, y: 0, width: 600, height: 36 });
    cursor.x = win.bounds.x + 100;
    cursor.y = win.bounds.y + 10;
    m.popOut({ workspaceId: W, tabId: 't2' }, { x: 0, y: 0 }, main as never);
    expect(m.windowOf('t2')).toBe(win.id);
    expect(created).toHaveLength(1);
  });

  it('a lone tab dropped on empty screen moves its window instead of opening another', () => {
    const { m, main, created } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    cursor.x = 2500;
    cursor.y = 1500;
    m.popOut({ workspaceId: W, tabId: 't1' }, { x: 0, y: 0 }, created[0] as never);
    expect(created).toHaveLength(1);
    expect(created[0].setPosition).toHaveBeenCalled();
  });

  it('refuses moving a tab into another workspace window', () => {
    const { m, main, created } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    expect(() => m.moveTab({ workspaceId: '01WORKSPACEB00000000000000', tabId: 'zz' }, created[0].id)).toThrow('another workspace');
  });

  it('prunes closed tabs: the owning window at once, others after a grace period', () => {
    const { m, main, created } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    const win = created[0];
    m.moveTab({ workspaceId: W, tabId: 't2' }, win.id);
    m.pruneTabs(W, new Set(['t2']), main.id);
    expect(m.windowOf('t1')).toBe(win.id);
    m.pruneTabs(W, new Set(['t2']), win.id);
    expect(m.windowOf('t1')).toBeNull();
    m.pruneTabs(W, new Set(), win.id);
    expect(win.destroyed).toBe(true);
  });

  it('a deleted workspace closes its windows without returning tabs', () => {
    const { m, main, created, moved } = setup();
    m.popOut({ workspaceId: W, tabId: 'browser-x' }, undefined, main as never);
    moved.length = 0;
    m.forgetWorkspace(W);
    expect(created[0].destroyed).toBe(true);
    expect(moved).toEqual([]);
    expect(m.windowOf('browser-x')).toBeNull();
  });

  it('restores persisted windows, dropping closed tabs and deleted workspaces', async () => {
    const { m, created } = setup(
      [
        { workspaceId: W, bounds: { x: 9000, y: 9000, width: 800, height: 600 }, tabs: [{ workspaceId: W, tabId: 't1' }, { workspaceId: W, tabId: 'gone' }] },
        { workspaceId: '01DELETED0000000000000000', bounds: { x: 0, y: 0, width: 800, height: 600 }, tabs: [{ workspaceId: '01DELETED0000000000000000', tabId: 'x' }] }
      ],
      { [W]: ['t1'] }
    );
    // Before restore, persisted tabs are already away from main.
    expect(m.windowOf('t1')).toBeLessThan(0);
    expect(m.state(null).windows.map((w) => w.tabs)).toEqual([['t1', 'gone'], ['x']]);
    await m.restore();
    expect(m.windowOf('x')).toBeNull();
    expect(m.windowOf('gone')).toBeNull();
    expect(created).toHaveLength(1);
    expect(created[0].bounds).toEqual({ x: 2200, y: 1400, width: 800, height: 600 });
    expect((await m.list(null)).windows).toEqual([{ windowId: created[0].id, workspaceId: W, tabs: ['t1'] }]);
  });

  it('quitting keeps the persisted set instead of returning tabs', async () => {
    const { m, main, created, writes } = setup();
    m.popOut({ workspaceId: W, tabId: 't1' }, undefined, main as never);
    await flush();
    const before = writes.length;
    m.markQuitting();
    created[0].close();
    await flush();
    expect(writes.length).toBe(before);
    expect(writes.at(-1)).toEqual([{ workspaceId: W, bounds: created[0].bounds, tabs: [{ workspaceId: W, tabId: 't1' }] }]);
  });
});
