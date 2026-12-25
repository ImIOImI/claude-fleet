import { describe, expect, it } from 'vitest';
import { containerPortOf, isNewBrowserShortcut, newBrowserTabId, tabForUrl, viewBounds } from './browserTabs';
import { BROWSER_TAB_ID_RE } from '../../preload/browserTypes';

const key = (o: Partial<KeyboardEvent>) => ({ ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, code: '', ...o });
const r = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

describe('browser tabs', () => {
  it('Ctrl+Shift+B only', () => {
    expect(isNewBrowserShortcut(key({ ctrlKey: true, shiftKey: true, code: 'KeyB' }))).toBe(true);
    expect(isNewBrowserShortcut(key({ ctrlKey: true, code: 'KeyB' }))).toBe(false);
    expect(isNewBrowserShortcut(key({ ctrlKey: true, shiftKey: true, metaKey: true, code: 'KeyB' }))).toBe(false);
  });

  it('mints ids main accepts', () => {
    expect(BROWSER_TAB_ID_RE.test(newBrowserTabId())).toBe(true);
  });

  it('finds a same-origin browser tab only', () => {
    const tabs = [
      { id: 'a', url: 'http://localhost:3000/x' },
      { id: 'b', kind: 'browser', url: 'http://localhost:5173/' },
      { id: 'c', kind: 'browser', url: 'http://localhost:3000/y' }
    ];
    expect(tabForUrl(tabs, 'http://localhost:3000/')?.id).toBe('c');
    expect(tabForUrl(tabs, 'http://localhost:9000/')).toBeUndefined();
  });

  it('hides under an overlapping overlay and stops above toasts', () => {
    const page = r(0, 100, 800, 600);
    expect(viewBounds(page, [], [])).toEqual({ x: 0, y: 100, width: 800, height: 500 });
    expect(viewBounds(page, [r(300, 50, 500, 200)], [])).toBeNull();
    expect(viewBounds(page, [r(900, 0, 1000, 50)], [])).toEqual({ x: 0, y: 100, width: 800, height: 500 });
    expect(viewBounds(page, [], [r(200, 540, 600, 580)])).toEqual({ x: 0, y: 100, width: 800, height: 432 });
    expect(viewBounds(r(0, 0, 0, 0), [], [])).toBeNull();
  });

  it('maps loopback URLs to container ports', () => {
    expect(containerPortOf('http://localhost:3000/x')).toBe(3000);
    expect(containerPortOf('http://127.0.0.1/')).toBe(80);
    expect(containerPortOf('http://app:3000/')).toBeNull();
    expect(containerPortOf('https://localhost:3000/')).toBeNull();
  });
});
