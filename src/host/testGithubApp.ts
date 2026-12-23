// Fake GitHub App API for tests (not shipped): verifies the App JWT, mints fake
// installation tokens and records every request.
import { createServer, type Server } from 'node:http';
import { createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';

export interface FakeGithubApp {
  url: string;
  privatePem: string;
  publicKey: KeyObject;
  requests: { method: string; path: string; body: unknown; jwt: Record<string, unknown> }[];
  /** Repos the installation can reach. */
  repos: Set<string>;
  delayMs: number;
  ttlMs: number;
  /** Answer with every installation repo, whatever was asked. */
  widen: boolean;
  /** Permissions to answer with instead of the requested ones (plus metadata: read). */
  grantPermissions: Record<string, string> | null;
  /** The next token POST fails with this status and headers. */
  rateLimitOnce: { status: number; headers: Record<string, string> } | null;
  /** Peak concurrent token POSTs. */
  maxConcurrent: number;
  /** Tokens minted and not revoked. */
  live: Set<string>;
  /** Tokens revoked through DELETE /installation/token. */
  revoked: string[];
  /** Further installations, listed by GET /app/installations after the main one; each mints its own repos. */
  more: { id: number; account: string; repos: string[] }[];
  close(): Promise<void>;
}

function verifyJwt(auth: string, key: KeyObject): Record<string, unknown> | null {
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth);
  if (!m) return null;
  if (!createVerify('RSA-SHA256').update(`${m[1]}.${m[2]}`).verify(key, Buffer.from(m[3], 'base64url'))) return null;
  if (JSON.parse(Buffer.from(m[1], 'base64url').toString()).alg !== 'RS256') return null;
  return JSON.parse(Buffer.from(m[2], 'base64url').toString());
}

export async function startFakeGithubApp(o: { appId: string; installationId: string; account: string; repos: string[] }): Promise<FakeGithubApp> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fake = {
    privatePem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    publicKey,
    requests: [] as FakeGithubApp['requests'],
    repos: new Set(o.repos),
    delayMs: 0,
    ttlMs: 60 * 60_000,
    widen: false,
    grantPermissions: null,
    rateLimitOnce: null,
    maxConcurrent: 0,
    live: new Set<string>(),
    revoked: [] as string[],
    more: [] as FakeGithubApp['more']
  } as FakeGithubApp;
  let n = 0;
  let active = 0;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const auth = String(req.headers.authorization ?? '');
      const body = raw ? JSON.parse(raw) : undefined;
      const bearer = /^token (\S+)$/.exec(auth)?.[1];
      if (bearer !== undefined) {
        fake.requests.push({ method: req.method!, path: req.url!, body, jwt: {} });
        if (!fake.live.has(bearer)) return send(401, { message: 'Bad credentials' });
        if (req.method === 'DELETE' && req.url === '/installation/token') {
          fake.live.delete(bearer);
          fake.revoked.push(bearer);
          res.writeHead(204);
          return res.end();
        }
        if (req.method === 'GET' && req.url === '/installation/repositories') return send(200, { total_count: 0, repositories: [] });
        return send(404, { message: 'Not Found' });
      }
      const jwt = verifyJwt(auth, publicKey);
      fake.requests.push({ method: req.method!, path: req.url!, body, jwt: jwt ?? {} });
      if (!jwt || jwt.iss !== o.appId) return send(401, { message: 'A JSON web token could not be decoded' });
      if (req.method === 'GET' && req.url === `/app/installations/${o.installationId}`) {
        return send(200, { id: Number(o.installationId), account: { login: o.account } });
      }
      if (req.method === 'GET' && req.url?.startsWith('/app/installations?')) {
        const page = Number(new URL(req.url, 'http://x').searchParams.get('page') ?? '1');
        const all = [{ id: Number(o.installationId), account: { login: o.account } }, ...fake.more.map((m) => ({ id: m.id, account: { login: m.account } }))];
        return send(200, page === 1 ? all : []);
      }
      const tokenPost = req.method === 'POST' ? /^\/app\/installations\/(\d+)\/access_tokens$/.exec(req.url ?? '') : null;
      const extra = tokenPost && tokenPost[1] !== o.installationId ? fake.more.find((m) => String(m.id) === tokenPost[1]) : undefined;
      if (tokenPost && (tokenPost[1] === o.installationId || extra)) {
        const repos = extra ? new Set(extra.repos) : fake.repos;
        const account = extra ? extra.account : o.account;
        const want: string[] = body?.repositories ?? [];
        if (want.some((r) => !repos.has(r))) {
          return send(422, { message: 'There is at least one repository that does not exist or is not accessible to the parent installation.' });
        }
        if (fake.rateLimitOnce) {
          const { status, headers } = fake.rateLimitOnce;
          fake.rateLimitOnce = null;
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          return res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
        }
        active++;
        fake.maxConcurrent = Math.max(fake.maxConcurrent, active);
        if (fake.delayMs) await new Promise((r) => setTimeout(r, fake.delayMs));
        active--;
        n++;
        const token = `ghs_fake${String(n).padStart(4, '0')}${'x'.repeat(28)}`;
        fake.live.add(token);
        return send(201, {
          token,
          expires_at: new Date(Date.now() + fake.ttlMs).toISOString(),
          permissions: { ...(fake.grantPermissions ?? body?.permissions ?? { contents: 'write' }), metadata: 'read' },
          repositories: (want.length && !fake.widen ? want : [...repos]).map((name) => ({ name, full_name: `${account}/${name}` }))
        });
      }
      send(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}
