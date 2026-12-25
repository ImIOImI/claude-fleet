// CLAUDE_FLEET_MOCK=1: browser tabs reach this in-process page instead of a
// container, so the tab UI can be iterated without Docker.

import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

function page(host: string, path: string): string {
  const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html><head><meta charset="utf-8"><title>Mock app · ${esc(host)}</title>
<style>body{font:14px system-ui,sans-serif;margin:0;background:#f6f7f4;color:#1d2320}
nav{background:#12382b;color:#e6efe9;padding:10px 18px;display:flex;gap:18px}main{padding:18px}
a{color:#12382b}code{background:#e6e9e5;padding:1px 4px;border-radius:3px}</style></head>
<body><nav><b>Mock workspace app</b><a style="color:#e6efe9" href="/roster">Roster</a><a style="color:#e6efe9" href="/grades">Grades</a></nav>
<main><h1 id="mock-heading">Mock workspace app</h1><p>Served for <code>${esc(host)}${esc(path)}</code> by claude-fleet mock mode.</p>
<p><a href="/next">Next page</a> · <a href="/popup" target="_blank">Open in new tab</a></p></main></body></html>`;
}

export class MockSite {
  private readonly server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(req.headers.host ?? 'localhost', req.url ?? '/'));
  });
  private listening: Promise<number> | null = null;

  private port(): Promise<number> {
    this.listening ??= new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        const a = this.server.address();
        if (a && typeof a === 'object') resolve(a.port);
        else reject(new Error('mock site: no address'));
      });
    });
    return this.listening;
  }

  /** Any host:port lands on the mock page. */
  async dial(): Promise<Duplex> {
    const port = await this.port();
    return new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
  }

  close(): void {
    this.server.close();
  }
}
