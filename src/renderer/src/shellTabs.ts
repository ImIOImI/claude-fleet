export const SHELL_TAB_NAME = 'bash · /workspace';

/** Ctrl+Shift+` opens a shell tab (D233). */
export function isNewShellShortcut(e: Pick<KeyboardEvent, 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'code'>): boolean {
  return e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.code === 'Backquote';
}
