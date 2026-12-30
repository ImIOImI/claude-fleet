// Image tabs: a terminal `[image] <path> (<size>)` click (Claude Code's alt
// text, since xterm.js can't draw kitty graphics) opens the file in a browser
// tab. `images:open` reads it through the workspace's backend and registers it
// under a random token; the workspace's browser proxy answers the reserved
// IMAGE_HOST from this store and never dials it.

import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { IMAGE_HOST } from '../../preload/browserTypes.js';
import type { WorkspaceLauncher } from '../localLauncher.js';
import { linuxPathToUnc, wslInDistroPath } from '../localLauncher.js';

export const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 512;

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif'
};

/** The image MIME type for a path's extension, or null for anything else. */
export function imageMimeOf(path: string): string | null {
  return MIME[posix.extname(path).toLowerCase()] ?? null;
}

/**
 * Where a local workspace's `path` (as Claude printed it) lives on the host.
 * Native: `~` is the host home, relative paths start at the workspace root.
 * WSL: `~` is the distro's `$HOME`; the Linux path is reached over
 * `\\wsl.localhost` (or the drive, for `/mnt/<d>/…`).
 */
export function localImagePath(path: string, launcher: WorkspaceLauncher | undefined, workspaceRoot: string, hostHome: string): string {
  if (launcher?.mode === 'wsl') {
    let p = expandHome(path, launcher.home, posix);
    if (!posix.isAbsolute(p)) p = posix.join(wslInDistroPath(workspaceRoot), p);
    p = posix.normalize(p);
    const drive = /^\/mnt\/([a-z])(\/.*)?$/.exec(p);
    if (drive) return win32.join(`${drive[1]!.toUpperCase()}:\\`, ...(drive[2] ?? '').split('/').filter(Boolean));
    return linuxPathToUnc(launcher.distro, p);
  }
  const lib = process.platform === 'win32' ? win32 : posix;
  const p = expandHome(path, hostHome, lib);
  return lib.normalize(lib.isAbsolute(p) ? p : lib.join(workspaceRoot, p));
}

function expandHome(path: string, home: string, lib: typeof posix | typeof win32): string {
  if (path === '~') return home;
  if (path.startsWith('~/') || path.startsWith('~\\')) return lib.join(home, path.slice(2));
  return path;
}

/**
 * Reads a file inside a container: `$1` is the path (never interpolated), `$2`
 * the byte cap. `~` is the container user's `$HOME`; relative paths start at
 * the exec's working directory. Exit 3/4/5 = missing / unreadable / too large.
 */
export const CONTAINER_READ_SCRIPT = [
  'p=$1',
  'case $p in "~") p=$HOME ;; "~/"*) p=$HOME/${p#"~/"} ;; esac',
  '[ -f "$p" ] || exit 3',
  '[ -r "$p" ] || exit 4',
  'n=$(wc -c < "$p") || exit 4',
  '[ "$n" -le "$2" ] || exit 5',
  'exec cat -- "$p"'
].join('\n');

export function containerReadError(path: string, exitCode: number, stderr: string): Error {
  if (exitCode === 3) return new Error(`No such image file: ${path}`);
  if (exitCode === 4) return new Error(`Can't read ${path}`);
  if (exitCode === 5) return new Error(`${path} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  return new Error(`Couldn't read ${path}${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
}

/** Reads a host file (local workspaces) under the image cap; `shown` is the path as Claude printed it. */
export async function readHostImage(hostPath: string, shown: string): Promise<Buffer> {
  const st = await stat(hostPath).catch(() => null);
  if (!st?.isFile()) throw new Error(`No such image file: ${shown}`);
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`${shown} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
  return readFile(hostPath).catch(() => {
    throw new Error(`Can't read ${shown}`);
  });
}

export type ImageReader = (workspaceId: string, path: string) => Promise<Buffer>;

interface Entry {
  workspaceId: string;
  path: string;
  name: string;
  mime: string;
  bytes: Buffer | null;
}

const TOKEN_PATH_RE = /^\/([0-9a-f]{32})\/[^/]+$/;

export class ImageStore {
  /** Insertion order = recency (re-inserted on use). */
  private readonly entries = new Map<string, Entry>();
  private cached = 0;

  constructor(private readonly read: ImageReader, private readonly maxCacheBytes = MAX_CACHE_BYTES) {}

  /** Reads `path` now (so a bad path fails at the click) and returns its image-tab URL. */
  async open(workspaceId: string, path: string): Promise<string> {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new Error('bad image path');
    const mime = imageMimeOf(path);
    if (!mime) throw new Error(`Not an image file: ${path}`);
    const bytes = await this.read(workspaceId, path);
    if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`${path} is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    const token = randomBytes(16).toString('hex');
    const name = path.split(/[\\/]/).pop() || 'image';
    this.entries.set(token, { workspaceId, path, name, mime, bytes: null });
    this.keep(token, bytes);
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    return `http://${IMAGE_HOST}/${token}/${encodeURIComponent(name)}`;
  }

  private keep(token: string, bytes: Buffer): void {
    const e = this.entries.get(token);
    if (!e) return;
    if (e.bytes) this.cached -= e.bytes.length;
    this.entries.delete(token);
    e.bytes = bytes;
    this.entries.set(token, e);
    this.cached += bytes.length;
    for (const [, old] of this.entries) {
      if (this.cached <= this.maxCacheBytes) break;
      if (old === e || !old.bytes) continue;
      this.cached -= old.bytes.length;
      old.bytes = null;
    }
  }

  /** The full HTTP response for a proxied request to IMAGE_HOST from `workspaceId`'s browser. */
  async respond(workspaceId: string, method: string, pathname: string): Promise<Buffer> {
    if (method !== 'GET' && method !== 'HEAD') return httpResponse(405, 'text/plain; charset=utf-8', Buffer.from('method not allowed\n'));
    const token = TOKEN_PATH_RE.exec(pathname)?.[1];
    const e = token ? this.entries.get(token) : undefined;
    if (!token || !e || e.workspaceId !== workspaceId) {
      return httpResponse(404, 'text/plain; charset=utf-8', Buffer.from('This image link has expired. Click the [image] line in the terminal again.\n'));
    }
    let bytes = e.bytes;
    if (!bytes) {
      try {
        bytes = await this.read(e.workspaceId, e.path);
      } catch (err) {
        return httpResponse(502, 'text/plain; charset=utf-8', Buffer.from(`${err instanceof Error ? err.message : String(err)}\n`));
      }
      this.keep(token, bytes);
    }
    return httpResponse(200, e.mime, bytes, method === 'HEAD');
  }
}

const REASONS: Record<number, string> = { 200: 'OK', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 502: 'Bad Gateway' };

export function httpResponse(status: number, contentType: string, body: Buffer, headOnly = false): Buffer {
  const head = [
    `HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}`,
    `Content-Type: ${contentType}`,
    `Content-Length: ${body.length}`,
    'Cache-Control: no-store',
    // An SVG is a document: no script, no fetches, its own inline styles only.
    "Content-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    'X-Content-Type-Options: nosniff',
    'Connection: close'
  ].join('\r\n');
  return Buffer.concat([Buffer.from(`${head}\r\n\r\n`, 'latin1'), headOnly ? Buffer.alloc(0) : body]);
}
