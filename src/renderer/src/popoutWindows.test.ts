import { describe, it, expect } from 'vitest';
import { inWindowLabel, isPopOutShortcut, poppedOutCounts, popoutTitle, tabDroppedOutside, tabIsHere } from './popoutWindows';
import { popoutWorkspaceFromSearch, windowOfTabs, type WindowsState } from '../../preload/windowTypes';

const state: WindowsState = {
  mainWindowId: 1,
  selfWindowId: 2,
  windows: [
    { windowId: 2, workspaceId: 'A', tabs: ['a1', 'a2'] },
    { windowId: 3, workspaceId: 'A', tabs: ['a3'] },
    { windowId: 4, workspaceId: 'B', tabs: ['b1'] }
  ]
};

describe('tabIsHere', () => {
  it('main window shows tabs no window holds', () => {
    const main = { ...state, selfWindowId: 1 };
    expect(tabIsHere('a0', main, false)).toBe(true);
    expect(tabIsHere('a1', main, false)).toBe(false);
  });
  it('a popout shows only its own tabs', () => {
    expect(tabIsHere('a1', state, true)).toBe(true);
    expect(tabIsHere('a3', state, true)).toBe(false);
    expect(tabIsHere('a0', state, true)).toBe(false);
  });
  it('mounts nothing until placement is known; placement-unaware panes show everything', () => {
    expect(tabIsHere('a0', null, false)).toBe(false);
    expect(tabIsHere('a0', undefined, false)).toBe(true);
  });
});

describe('labels and counts', () => {
  it('counts popped-out tabs per workspace', () => {
    expect([...poppedOutCounts(state)]).toEqual([['A', 3], ['B', 1]]);
    expect(windowOfTabs(state).get('a3')).toBe(3);
  });
  it('formats the chip suffix and window title', () => {
    expect(inWindowLabel(0)).toBeNull();
    expect(inWindowLabel(2)).toBe('2 in a window');
    expect(popoutTitle('depthchart-web', 1)).toBe('depthchart-web · 1 tab');
    expect(popoutTitle('depthchart-web', 2)).toBe('depthchart-web · 2 tabs');
  });
});

describe('input', () => {
  it('Ctrl+Shift+N only', () => {
    const k = { ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, code: 'KeyN' };
    expect(isPopOutShortcut(k)).toBe(true);
    expect(isPopOutShortcut({ ...k, shiftKey: false })).toBe(false);
    expect(isPopOutShortcut({ ...k, altKey: true })).toBe(false);
  });
  it('a release no target accepted counts as outside', () => {
    expect(tabDroppedOutside({ dataTransfer: { dropEffect: 'none' } })).toBe(true);
    expect(tabDroppedOutside({ dataTransfer: { dropEffect: 'move' } })).toBe(false);
    expect(tabDroppedOutside({ dataTransfer: null })).toBe(false);
  });
  it('reads the popout workspace from the query', () => {
    expect(popoutWorkspaceFromSearch('?popout=01ABC')).toBe('01ABC');
    expect(popoutWorkspaceFromSearch('?popout=../x')).toBeNull();
    expect(popoutWorkspaceFromSearch('')).toBeNull();
  });
});
