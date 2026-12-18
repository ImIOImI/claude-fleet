import { describe, expect, it } from 'vitest';
import { createStaleHandleTracker } from './staleHandles.js';

describe('stale pty handle diagnostics (#681)', () => {
  it('reports an unknown handle once, with its workspace, end reason, and any reconnect since it was minted', () => {
    const t = createStaleHandleTracker();
    t.minted('h1', 'ws1');
    t.ended('h1', 'dropped');
    t.reconnected('ws1');
    expect(t.unknown('h1', 'resize')).toEqual({ ptyHandleId: 'h1', op: 'resize', workspaceId: 'ws1', known: true, endedWith: 'dropped', reconnectedSinceMint: true });
    expect(t.unknown('h1', 'resize')).toBeNull();
    expect(t.unknown('h1', 'input')).toBeNull();
  });

  it('a reconnect of another workspace, or one before the mint, does not count', () => {
    const t = createStaleHandleTracker();
    t.reconnected('ws1');
    t.minted('h1', 'ws1');
    t.reconnected('ws2');
    t.ended('h1', 'exited');
    expect(t.unknown('h1', 'input')).toMatchObject({ workspaceId: 'ws1', endedWith: 'exited', reconnectedSinceMint: false });
  });

  it('a handle this process never minted is reported once as unknown', () => {
    const t = createStaleHandleTracker();
    expect(t.unknown('ghost', 'resize')).toEqual({ ptyHandleId: 'ghost', op: 'resize', workspaceId: null, known: false, endedWith: null, reconnectedSinceMint: false });
    expect(t.unknown('ghost', 'resize')).toBeNull();
  });

  it('stays bounded', () => {
    const t = createStaleHandleTracker(3);
    for (const h of ['a', 'b', 'c', 'd']) t.minted(h, 'ws');
    expect(t.unknown('a', 'resize')).toMatchObject({ known: false });
    expect(t.unknown('d', 'resize')).toMatchObject({ known: true });
  });
});
