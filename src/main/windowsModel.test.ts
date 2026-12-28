import { describe, it, expect } from 'vitest';
import {
  Placement,
  clampToDisplays,
  isTabRef,
  newWindowBounds,
  parsePersistedWindows,
  resolveDrop,
  stripToScreen,
  type DropTarget
} from './windowsModel.js';

const W = '01WORKSPACEA00000000000000';
const OTHER = '01WORKSPACEB00000000000000';

describe('Placement', () => {
  it('places, moves and returns tabs', () => {
    const p = new Placement();
    p.addWindow(7, W);
    p.addWindow(8, W);
    p.place('t1', 7);
    p.place('t2', 7);
    expect(p.tabsOf(7)).toEqual(['t1', 't2']);
    p.place('t1', 8);
    expect(p.windowOf('t1')).toBe(8);
    expect(p.tabsOf(7)).toEqual(['t2']);
    p.place('t2', null);
    expect(p.windowOf('t2')).toBeNull();
    expect(p.snapshot()).toEqual([
      { windowId: 7, workspaceId: W, tabs: [] },
      { windowId: 8, workspaceId: W, tabs: ['t1'] }
    ]);
  });

  it('removing a window returns its tabs to main', () => {
    const p = new Placement();
    p.addWindow(7, W);
    p.place('t1', 7);
    expect(p.removeWindow(7)).toEqual(['t1']);
    expect(p.windowOf('t1')).toBeNull();
    expect(p.hasWindow(7)).toBe(false);
  });

  it('refuses an unknown window', () => {
    expect(() => new Placement().place('t1', 3)).toThrow('no such window');
  });

  it('lists windows per workspace', () => {
    const p = new Placement();
    p.addWindow(1, W);
    p.addWindow(2, OTHER);
    p.addWindow(3, W);
    expect(p.windowsFor(W)).toEqual([1, 3]);
  });
});

describe('resolveDrop', () => {
  const main: DropTarget = { windowId: null, workspaceId: null, bounds: { x: 0, y: 0, width: 1400, height: 900 }, strip: { x: 280, y: 72, width: 840, height: 40 } };
  const popA: DropTarget = { windowId: 5, workspaceId: W, bounds: { x: 1500, y: 100, width: 900, height: 600 }, strip: { x: 1500, y: 130, width: 900, height: 40 } };
  const popOther: DropTarget = { windowId: 6, workspaceId: OTHER, bounds: { x: 1500, y: 800, width: 900, height: 600 }, strip: { x: 1500, y: 830, width: 900, height: 40 } };
  const all = [main, popA, popOther];

  it('ignores a release over the source strip', () => {
    expect(resolveDrop(W, null, { x: 400, y: 90 }, all)).toEqual({ kind: 'none' });
    expect(resolveDrop(W, 5, { x: 1600, y: 140 }, all)).toEqual({ kind: 'none' });
  });

  it('moves onto a same-workspace window strip', () => {
    expect(resolveDrop(W, null, { x: 1600, y: 140 }, all)).toEqual({ kind: 'move', windowId: 5 });
  });

  it('returns to main from a popout over the main strip or body', () => {
    expect(resolveDrop(W, 5, { x: 400, y: 90 }, all)).toEqual({ kind: 'move', windowId: null });
    expect(resolveDrop(W, 5, { x: 400, y: 500 }, all)).toEqual({ kind: 'move', windowId: null });
  });

  it('opens a new window over another workspace or empty screen', () => {
    expect(resolveDrop(W, null, { x: 1600, y: 840 }, all)).toEqual({ kind: 'new' });
    expect(resolveDrop(W, null, { x: 3000, y: 3000 }, all)).toEqual({ kind: 'new' });
  });

  it('opens a new window when the main window tab is released over its own body', () => {
    expect(resolveDrop(W, null, { x: 600, y: 500 }, all)).toEqual({ kind: 'new' });
  });

  it('checks the source window first where windows overlap', () => {
    const over: DropTarget = { ...popA, bounds: { x: 200, y: 300, width: 600, height: 400 }, strip: { x: 200, y: 330, width: 600, height: 40 } };
    expect(resolveDrop(W, 5, { x: 400, y: 500 }, [main, over])).toEqual({ kind: 'none' });
  });

  it('a window without a reported strip is matched by body', () => {
    expect(resolveDrop(W, null, { x: 1600, y: 400 }, [main, { ...popA, strip: null }])).toEqual({ kind: 'move', windowId: 5 });
  });
});

describe('geometry', () => {
  it('maps a CSS strip rect to screen DIP', () => {
    expect(stripToScreen({ x: 100, y: 50, width: 800, height: 600 }, { x: 10, y: 20, width: 300, height: 40 }, 1.25)).toEqual({
      x: 112.5,
      y: 75,
      width: 375,
      height: 50
    });
  });

  it('places a new window under the cursor or cascades from the source', () => {
    expect(newWindowBounds({ x: 500, y: 400 }, null)).toMatchObject({ x: 420, y: 384 });
    expect(newWindowBounds(null, { x: 10, y: 20, width: 1, height: 1 })).toMatchObject({ x: 58, y: 68 });
  });

  it('clamps onto the display it overlaps most', () => {
    const areas = [
      { x: 0, y: 0, width: 1920, height: 1040 },
      { x: 1920, y: 0, width: 1280, height: 1000 }
    ];
    expect(clampToDisplays({ x: 3000, y: 900, width: 960, height: 640 }, areas)).toEqual({ x: 2240, y: 360, width: 960, height: 640 });
    // A window from a display that is gone lands on the first one.
    expect(clampToDisplays({ x: -5000, y: -5000, width: 960, height: 640 }, areas)).toEqual({ x: 0, y: 0, width: 960, height: 640 });
    // Shrinks to fit a small work area.
    expect(clampToDisplays({ x: 0, y: 0, width: 4000, height: 3000 }, areas)).toEqual({ x: 0, y: 0, width: 1920, height: 1040 });
  });
});

describe('parsePersistedWindows', () => {
  it('keeps valid windows and drops malformed or foreign tabs', () => {
    const out = parsePersistedWindows([
      { workspaceId: W, bounds: { x: 1, y: 2, width: 900, height: 600 }, tabs: [{ workspaceId: W, tabId: 'abc' }, { workspaceId: OTHER, tabId: 'x' }, 'junk'] },
      { workspaceId: W, bounds: { x: 1, y: 2, width: 0, height: 600 }, tabs: [{ workspaceId: W, tabId: 'abc' }] },
      { workspaceId: '../etc', bounds: { x: 1, y: 2, width: 9, height: 6 }, tabs: [] },
      { workspaceId: W, bounds: { x: 1, y: 2, width: 9, height: 6 }, tabs: [] },
      null
    ]);
    expect(out).toEqual([{ workspaceId: W, bounds: { x: 1, y: 2, width: 900, height: 600 }, tabs: [{ workspaceId: W, tabId: 'abc' }] }]);
  });

  it('returns undefined for a non-array', () => {
    expect(parsePersistedWindows({})).toBeUndefined();
  });

  it('validates tab refs', () => {
    expect(isTabRef({ workspaceId: W, tabId: 'browser-1' })).toBe(true);
    expect(isTabRef({ workspaceId: W, tabId: '../x y' })).toBe(false);
    expect(isTabRef({ workspaceId: 'w/x', tabId: 'a' })).toBe(false);
  });
});
