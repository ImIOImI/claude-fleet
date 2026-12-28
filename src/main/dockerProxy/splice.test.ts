import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { isNamedPipe, splice } from './server';

/** A socket stand-in: what is written to it is recorded (each write completing after `delayMs`). */
function end(delayMs = 0) {
  const written: Buffer[] = [];
  let finished = false;
  const d = new Duplex({
    read() {},
    write(c: Buffer, _e, cb) {
      written.push(c);
      setTimeout(cb, delayMs);
    },
    final(cb) {
      finished = true;
      cb();
    }
  });
  d.on('error', () => undefined);
  return { d, written, finished: () => finished, text: () => Buffer.concat(written).toString() };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('splice', () => {
  it('forwards the client end as a shutdown and keeps relaying until the daemon ends', async () => {
    const client = end();
    const up = end();
    splice(client.d, up.d, 'shutdown');
    client.d.push('in');
    client.d.push(null);
    await tick();
    expect(up.text()).toBe('in');
    expect(up.finished()).toBe(true);
    expect(up.d.destroyed).toBe(false);
    up.d.push('out');
    up.d.push(null);
    await tick();
    expect(client.text()).toBe('out');
    expect(client.finished()).toBe(true);
  });

  it('lets the client flush after the daemon closes', async () => {
    const client = end(30);
    const up = end();
    splice(client.d, up.d, 'shutdown');
    client.d.push(null);
    up.d.push('a');
    up.d.push('b');
    up.d.push(null);
    await new Promise((r) => up.d.once('close', r));
    expect(client.d.destroyed).toBe(false);
    await new Promise((r) => client.d.once('finish', r));
    expect(client.text()).toBe('ab');
  });

  it('sends a named-pipe half-close as a zero-length message, never a shutdown', async () => {
    const client = end();
    const up = end();
    splice(client.d, up.d, 'message');
    client.d.push('in');
    client.d.push(null);
    await tick();
    expect(up.written.map((b) => b.length)).toEqual([2, 0]);
    expect(up.finished()).toBe(false);
    up.d.push('out');
    up.d.push(null);
    await tick();
    expect(client.text()).toBe('out');
  });

  it('destroys both when either side errors or aborts', async () => {
    for (const fail of ['up-error', 'client-error', 'up-abort', 'client-abort'] as const) {
      const client = end();
      const up = end();
      splice(client.d, up.d, 'shutdown');
      if (fail === 'up-error') up.d.destroy(new Error('x'));
      if (fail === 'client-error') client.d.destroy(new Error('x'));
      if (fail === 'up-abort') up.d.destroy();
      if (fail === 'client-abort') client.d.destroy();
      await tick();
      expect([client.d.destroyed, up.d.destroyed], fail).toEqual([true, true]);
    }
  });

  it('recognizes the Docker Desktop named pipes', () => {
    expect(isNamedPipe('\\\\.\\pipe\\docker_engine')).toBe(true);
    expect(isNamedPipe('/var/run/docker.sock')).toBe(false);
  });
});
