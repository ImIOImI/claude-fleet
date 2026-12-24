import { describe, expect, it } from 'vitest';
import { isNewShellShortcut } from './shellTabs';

const key = (o: Partial<KeyboardEvent>) => ({ ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, code: '', ...o });

describe('isNewShellShortcut', () => {
  it('matches Ctrl+Shift+` only', () => {
    expect(isNewShellShortcut(key({ ctrlKey: true, shiftKey: true, code: 'Backquote' }))).toBe(true);
    expect(isNewShellShortcut(key({ ctrlKey: true, code: 'Backquote' }))).toBe(false);
    expect(isNewShellShortcut(key({ ctrlKey: true, shiftKey: true, altKey: true, code: 'Backquote' }))).toBe(false);
    expect(isNewShellShortcut(key({ ctrlKey: true, shiftKey: true, code: 'KeyT' }))).toBe(false);
  });
});
