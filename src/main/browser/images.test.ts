import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IMAGE_HOST } from '../../preload/browserTypes.js';
import { CONTAINER_READ_SCRIPT, ImageStore, imageMimeOf, localImagePath } from './images.js';

const wsl = { mode: 'wsl' as const, distro: 'Ubuntu', shell: '/bin/bash', home: '/home/troy', claudePath: '/usr/bin/claude' };

function body(res: Buffer): { status: number; head: string; body: Buffer } {
  const end = res.indexOf('\r\n\r\n');
  const head = res.subarray(0, end).toString('latin1');
  return { status: Number(head.split(' ')[1]), head, body: res.subarray(end + 4) };
}

describe('imageMimeOf', () => {
  it('maps image extensions, case-insensitively', () => {
    expect(imageMimeOf('/a/b.PNG')).toBe('image/png');
    expect(imageMimeOf('x.jpeg')).toBe('image/jpeg');
    expect(imageMimeOf('x.svg')).toBe('image/svg+xml');
  });
  it('rejects everything else', () => {
    expect(imageMimeOf('/etc/passwd')).toBeNull();
    expect(imageMimeOf('notes.png.txt')).toBeNull();
  });
});

describe('localImagePath', () => {
  it('wsl: ~ is the distro home, reached over \\\\wsl.localhost', () => {
    expect(localImagePath('~/fleet/local-wsl/a.png', wsl, 'C:\\Users\\t\\fleet\\local-wsl', 'C:\\Users\\t')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\troy\\fleet\\local-wsl\\a.png'
    );
  });
  it('wsl: /mnt/<d>/ paths go straight to the drive', () => {
    expect(localImagePath('/mnt/c/Users/t/a.png', wsl, '/home/troy/ws', 'C:\\Users\\t')).toBe('C:\\Users\\t\\a.png');
  });
  it('wsl: relative paths start at the in-distro workspace root', () => {
    expect(localImagePath('shots/a.png', wsl, 'C:\\Users\\t\\fleet\\ws', 'C:\\Users\\t')).toBe('C:\\Users\\t\\fleet\\ws\\shots\\a.png');
    expect(localImagePath('../a.png', wsl, '\\\\wsl.localhost\\Ubuntu\\home\\troy\\ws', 'x')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\troy\\a.png');
  });
  it.runIf(process.platform !== 'win32')('native: ~ is the host home; relative paths start at the root', () => {
    expect(localImagePath('~/fleet/a.png', { mode: 'native' }, '/r', '/home/me')).toBe('/home/me/fleet/a.png');
    expect(localImagePath('b/a.png', undefined, '/r/ws', '/home/me')).toBe('/r/ws/b/a.png');
    expect(localImagePath('/abs/a.png', undefined, '/r/ws', '/home/me')).toBe('/abs/a.png');
  });
});

describe('ImageStore', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

  it('reads at open and serves the bytes under a workspace-bound token', async () => {
    const read = vi.fn(async () => png);
    const store = new ImageStore(read);
    const url = await store.open('ws1', '~/shots/a b.png');
    expect(read).toHaveBeenCalledWith('ws1', '~/shots/a b.png');
    const u = new URL(url);
    expect(u.hostname).toBe(IMAGE_HOST);
    expect(u.pathname).toMatch(/^\/[0-9a-f]{32}\/a%20b\.png$/);

    const ok = body(await store.respond('ws1', 'GET', u.pathname));
    expect(ok.status).toBe(200);
    expect(ok.head).toContain('Content-Type: image/png');
    expect(ok.head).toContain("Content-Security-Policy: default-src 'none'");
    expect(ok.body.equals(png)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);

    const head = body(await store.respond('ws1', 'HEAD', u.pathname));
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
  });

  it("refuses another workspace's token, unknown tokens and non-GET", async () => {
    const store = new ImageStore(async () => png);
    const { pathname } = new URL(await store.open('ws1', '/a.png'));
    expect(body(await store.respond('ws2', 'GET', pathname)).status).toBe(404);
    expect(body(await store.respond('ws1', 'GET', `/${'0'.repeat(32)}/a.png`)).status).toBe(404);
    expect(body(await store.respond('ws1', 'GET', '/')).status).toBe(404);
    expect(body(await store.respond('ws1', 'POST', pathname)).status).toBe(405);
  });

  it('rejects non-image paths before reading', async () => {
    const read = vi.fn(async () => png);
    await expect(new ImageStore(read).open('ws1', '/etc/passwd')).rejects.toThrow('Not an image file');
    expect(read).not.toHaveBeenCalled();
  });

  it('evicts the oldest bytes past the cache cap and re-reads them on demand', async () => {
    const read = vi.fn(async (_ws: string, p: string) => Buffer.alloc(10, p.charCodeAt(1)));
    const store = new ImageStore(read, 15);
    const a = new URL(await store.open('ws', '/a.png')).pathname;
    await store.open('ws', '/b.png');
    expect(read).toHaveBeenCalledTimes(2);
    const again = body(await store.respond('ws', 'GET', a));
    expect(again.status).toBe(200);
    expect(again.body.equals(Buffer.alloc(10, 'a'.charCodeAt(0)))).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe.runIf(process.platform !== 'win32')('CONTAINER_READ_SCRIPT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'img-'));
  writeFileSync(join(dir, 'a b.png'), 'PNGDATA');
  const run = (p: string, max = 100): { code: number; out: string } => {
    try {
      return { code: 0, out: execFileSync('sh', ['-c', CONTAINER_READ_SCRIPT, 'sh', p, String(max)], { env: { HOME: dir, PATH: process.env.PATH }, cwd: dir }).toString() };
    } catch (e) {
      return { code: (e as { status: number }).status, out: '' };
    }
  };
  it('reads ~, absolute and relative paths with spaces', () => {
    expect(run('~/a b.png')).toEqual({ code: 0, out: 'PNGDATA' });
    expect(run(join(dir, 'a b.png'))).toEqual({ code: 0, out: 'PNGDATA' });
    expect(run('a b.png')).toEqual({ code: 0, out: 'PNGDATA' });
  });
  it('exits 3 when missing, 5 when over the cap; never runs the path', () => {
    expect(run('~/nope.png').code).toBe(3);
    expect(run('~/a b.png', 3).code).toBe(5);
    expect(run('$(touch pwned).png').code).toBe(3);
  });
});
