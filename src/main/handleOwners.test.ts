import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createHandleOwners } from './handleOwners.js';

const owner = (id: number): EventEmitter & { id: number } => Object.assign(new EventEmitter(), { id });

describe('pty handle owners', () => {
  it('detaches every handle a window attached once that window is destroyed (pop-in)', () => {
    const gone: string[] = [];
    const owners = createHandleOwners((h) => gone.push(h));
    const popout = owner(2);
    const main = owner(1);
    owners.add(popout, 'h1');
    owners.add(popout, 'h2');
    owners.add(main, 'h3');
    popout.emit('destroyed');
    expect(gone.sort()).toEqual(['h1', 'h2']);
  });

  it('does not detach a handle the window already released', () => {
    const gone: string[] = [];
    const owners = createHandleOwners((h) => gone.push(h));
    const w = owner(2);
    owners.add(w, 'h1');
    owners.add(w, 'h2');
    owners.remove('h1');
    w.emit('destroyed');
    expect(gone).toEqual(['h2']);
  });

  it('subscribes once per window', () => {
    const owners = createHandleOwners(() => {});
    const w = owner(2);
    owners.add(w, 'h1');
    owners.add(w, 'h2');
    expect(w.listenerCount('destroyed')).toBe(1);
    w.emit('destroyed');
    expect(w.listenerCount('destroyed')).toBe(0);
  });
});
