// Shared fixtures + helpers for the playwright e2e suite. Underscore-
// prefixed so playwright's default testMatch (`**/*.@(spec|test).…`)
// doesn't pick this up as a test file.
//
// Pattern: each spec file imports `launch`, `mockMainIpc`, etc. from
// here. We mock at the IPC-handler level via `app.evaluate` (which
// runs in main, where ipcMain is mutable) — `contextBridge.exposeIn`
// `MainWorld` makes the api object effectively immutable from the
// renderer, so renderer-side mocking doesn't work.

import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// Keep the e2e suite's fleet folders out of the real ~/fleet. This module is
// imported by every spec, so the assignment runs in each Playwright worker
// before any app launch; config.ts reads CLAUDE_FLEET_ROOT ahead of the
// ~/fleet default, and the launch envs all spread `process.env`, so the
// startup migration + workspace creates land in a throwaway temp dir.
// `??=` lets an explicit shell value still win.
process.env.CLAUDE_FLEET_ROOT ??= path.join(tmpdir(), 'claude-fleet-test-root');

/**
 * Scope locators to the currently-visible TerminalPane. Every live
 * workspace's pane is always-mounted (see App.tsx's
 * `workspaces.map(... <TerminalPane visible={...} />)`); only the one
 * matching `selectedId` has `aria-hidden="false"`. Without this scope
 * a selector like `.terminal-host` matches every mounted pane and
 * trips Playwright's strict-mode locator check.
 */
export function activePane(window: Page) {
  return window.locator('.terminal-pane:not([aria-hidden="true"])');
}

export interface LogEntry {
  ts: string;
  source: 'main' | 'renderer';
  type: string;
  message: string;
  extra?: Record<string, unknown>;
}

/**
 * Poll the main-process error.log (read directly from the test
 * process's filesystem, since `app.evaluate` runs in a context
 * without `require`) until at least one entry matches the
 * predicate, or timeout. Used to assert main-process side-effects
 * (like the cols/rows the broker was asked to spawn claude with)
 * that aren't reachable via the renderer's DOM.
 */
export async function waitForLogEntry(
  userDataDir: string,
  match: (e: LogEntry) => boolean,
  timeoutMs = 5_000
): Promise<LogEntry> {
  const logPath = path.join(userDataDir, 'error.log');
  const deadline = Date.now() + timeoutMs;
  let lastEntries: LogEntry[] = [];
  for (;;) {
    let entries: LogEntry[] = [];
    try {
      const content = readFileSync(logPath, 'utf8');
      entries = content
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as LogEntry);
    } catch {
      // File may not exist yet — keep polling.
    }
    lastEntries = entries;
    const found = entries.find(match);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(
        `waitForLogEntry timed out after ${timeoutMs}ms. Last ${lastEntries.length} entries: ${JSON.stringify(lastEntries)}`
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * Read every entry currently in the main-process error.log. Returns []
 * if the file doesn't exist yet. Use for negative/counting assertions
 * (e.g. "no new pty-attach fired while paused") that waitForLogEntry,
 * which only waits for presence, can't express.
 */
export function readLogEntries(userDataDir: string): LogEntry[] {
  const logPath = path.join(userDataDir, 'error.log');
  try {
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as LogEntry);
  } catch {
    return [];
  }
}

export async function launch(
  envOverrides: Record<string, string> = {}
): Promise<{ app: ElectronApplication; window: Page; userDataDir: string }> {
  // Isolate userData per launch so persisted state (sessions.json,
  // workspace manifests, image library) from one test can't leak into
  // another. The OS keeps temp dirs around — we don't bother cleaning,
  // they're small and OS-managed.
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'claude-fleet-test-'));
  const app = await electron.launch({
    args: [REPO_ROOT, `--user-data-dir=${userDataDir}`],
    cwd: REPO_ROOT,
    env: { ...process.env, ...envOverrides } as Record<string, string>
  });
  const window = await app.firstWindow();
  await window.waitForLoadState('domcontentloaded');
  return { app, window, userDataDir };
}

export interface MockOpts {
  isDirectoryReturns?: boolean;
  // Workspaces returned from workspace:list. Defaults to []. Renderer
  // identity is the ULID `id`; tests can pass an arbitrary string (the
  // mock doesn't enforce ULID shape since it never resolves a real
  // state-dir). `authMode`/`env`/`labels` default to safe values so
  // legacy tests don't have to spell them out.
  workspaceList?: Array<{
    id?: string;
    name: string;
    description?: string;
    labels?: string[];
    containerId?: string;
    state: 'running' | 'stopped' | 'deleted';
    status?: string;
    workspaceRoot?: string;
    workspaceSubdir?: string;
    kind?: 'container' | 'local';
    image?: string;
    resources?: { cpus?: number; memoryMb?: number };
    authMode?: 'oauth' | 'apikey' | 'endpoint';
    /** authMode 'endpoint' only — references a registry entry by id. */
    endpointId?: string;
    env?: { plain: Record<string, string>; secretKeys: string[] };
    mirror?: { default: 'on' | 'off'; cleanup: 'delete' | 'preserve' };
    control?: { canControl?: Array<{ id: string; verbs: Array<'read' | 'post' | 'pause'> }> };
    accessibility?: { reachable: boolean; acceptFrom?: string[]; roleHint?: string };
    createdAt?: number;
    lastUsedAt?: number;
  }>;
  /** Endpoint registry entries returned from endpoints:list. Defaults to []. */
  endpoints?: Array<{ id: string; name: string; modelId: string; baseUrl: string }>;
  // Images returned from images:list. Defaults to [].
  imageLibrary?: Array<{
    ref: string;
    digest?: string;
    labels: Record<string, string>;
    firstUsedAt?: number;
    lastUsedAt?: number;
    useCount?: number;
  }>;
  // Per-workspace observability summaries returned from
  // observability:summaryForWorkspace, keyed by workspace name. Missing
  // entries → null (matches the real handler's "no events yet" return).
  // Use unknown for the value so tests can pass partial shapes without
  // re-declaring the full WorkspaceObservabilitySummary type here.
  observabilitySummaries?: Record<string, Record<string, unknown> | null>;
  // When true, `observability:summaryForBrokerSession` returns a
  // summary whose `title` and `sessionId` encode the broker session id
  // — lets tests assert per-tab routing by watching the title change
  // across tab switches. When false (default), the endpoint returns
  // null, matching the real server-side behavior after the bug-A fix.
  observabilityPerTabSummaries?: boolean;
  // Fleet root returned from config:get (sharedDir is `${fleetRoot}/shared`).
  // Defaults to /tmp/fleet.
  fleetRoot?: string;
  // Loadout catalog entries returned from loadouts:catalog. Defaults to [].
  loadoutCatalog?: Array<{
    id: string;
    title: string;
    description: string;
    tags: string[];
    version: string;
    present: boolean;
    installed: boolean;
    updateAvailable: boolean;
    favorited: boolean;
    sources: string[];
    remoteVersion?: string;
  }>;
  // Source list returned from loadouts:listSources. Defaults to [].
  loadoutSources?: string[];
  // Private sources (#444): base → the only token loadouts:addSource accepts.
  // Without a token addSource rejects `needs-credential: <base>`; with the wrong
  // one, `credential-rejected: <base> (HTTP 401)`.
  privateLoadoutSources?: Record<string, string>;
  // Bases where an automatic (env) credential is already bad: the first
  // addSource(base) — no cred, nothing the user typed — rejects
  // `credential-rejected` rather than `needs-credential`, as if main already
  // tried a FLEET_LOADOUT_TOKEN* and the registry refused it. Any submitted
  // credential (from the token form) succeeds (#444 final review M3).
  envRejectedLoadoutSources?: string[];
  // Fields merged over a signed-out AccountStatus for identity:status.
  // identity:signInStart returns a fixed code and identity:signInPoll stays
  // pending; identity:signOut resets to signed out. No GitHub traffic.
  identityStatus?: Record<string, unknown>;
}

export async function mockMainIpc(app: ElectronApplication, opts: MockOpts = {}): Promise<void> {
  await app.evaluate(({ ipcMain }, opts) => {
    const g = globalThis as unknown as { __calls: Record<string, unknown[]> };
    g.__calls = {
      ensureImage: [],
      create: [],
      list: [],
      start: [],
      stop: [],
      pause: [],
      remove: [],
      writeManifest: [],
      getManifest: [],
      isDirectory: [],
      mkdirp: [],
      openPath: [],
      setFleetRoot: [],
      vaultApplyWorkspaceEdits: [],
      vaultCopyWorkspace: [],
      vaultDeleteAllForWorkspace: [],
      setFavorite: [],
      addSource: [],
      removeSource: [],
      refreshSource: [],
      setSourceCredential: [],
      identityStatus: [],
      identitySignInStart: [],
      identitySignInCancel: [],
      identitySignOut: []
    };

    const channels = [
      'workspace:ensureImage',
      'workspace:create',
      'workspace:list',
      'workspace:start',
      'workspace:stop',
      'workspace:pause',
      'workspace:remove',
      'workspace:ping',
      'workspace:writeManifest',
      'workspace:getManifest',
      'images:list',
      'images:remove',
      'fs:isDirectory',
      'fs:mkdirp',
      'fs:openPath',
      'config:get',
      'config:setFleetRoot',
      'usage:rollingSpend',
      'vault:available',
      'vault:list',
      'vault:reveal',
      'vault:applyWorkspaceEdits',
      'vault:copyWorkspace',
      'vault:deleteAllForWorkspace',
      'observability:summaryForWorkspace',
      'observability:summaryForBrokerSession',
      'observability:getCost',
      'observability:getCostForWorkspace',
      'loadouts:catalog',
      'loadouts:sourceErrors',
      'loadouts:updates',
      'loadouts:fileStatus',
      'loadouts:fileDiff',
      'loadouts:setFavorite',
      'loadouts:listSources',
      'loadouts:addSource',
      'loadouts:removeSource',
      'loadouts:refreshSource',
      'loadouts:setSourceCredential',
      'endpoints:list',
      'endpoints:serverStatus',
      'identity:status',
      'identity:signInStart',
      'identity:signInPoll',
      'identity:signInCancel',
      'identity:signOut'
    ];
    for (const ch of channels) {
      try {
        ipcMain.removeHandler(ch);
      } catch {
        /* ignore */
      }
    }

    const now = Date.now();
    const list = (opts.workspaceList ?? []).map((w) => ({
      // Pre-fill the new identity + manifest fields so callers don't
      // have to spell them out. Defaulting `id` to `name` keeps the old
      // tests' name-based workspace references working without
      // declaring an explicit ULID.
      id: w.id ?? w.name,
      labels: w.labels ?? [],
      authMode: w.authMode ?? 'oauth',
      env: w.env ?? { plain: {}, secretKeys: [] },
      workspaceSubdir: '',
      // Durable-mirror settings (#93). The renderer reads `w.mirror.default`
      // unconditionally (App.tsx → TerminalPane), so a mock workspace without
      // this field crashes the render. Default to the factory values.
      mirror: w.mirror ?? { default: 'on', cleanup: 'delete' },
      createdAt: now,
      lastUsedAt: now,
      ...w
    }));

    ipcMain.handle('workspace:ping', () => true);
    ipcMain.handle('workspace:list', () => {
      g.__calls.list.push(true);
      return list;
    });
    ipcMain.handle('workspace:ensureImage', async (_e, _channelId: string, image?: string) => {
      g.__calls.ensureImage.push(image ?? null);
    });
    ipcMain.handle('workspace:create', async (_e, spec: Record<string, unknown>) => {
      g.__calls.create.push(spec);
      return {
        id: spec.id,
        name: spec.name,
        description: spec.description,
        labels: spec.labels ?? [],
        color: spec.color,
        containerId: 'fake-id',
        state: 'running',
        status: 'running',
        workspaceRoot: spec.workspaceRoot,
        workspaceSubdir: spec.workspaceSubdir ?? '',
        kind: spec.kind ?? 'container',
        image: spec.image,
        authMode: spec.authMode ?? 'oauth',
        env: spec.env ?? { plain: {}, secretKeys: [] },
        resources: spec.resources,
        createdAt: Date.now(),
        lastUsedAt: Date.now()
      };
    });
    // Identity moved from name → id. Mock accepts either: tests that
    // pre-set an id pass it directly; legacy tests that just pass a
    // name still find the matching workspace via the `id ?? name`
    // default applied above.
    ipcMain.handle('workspace:start', async (_e, id: string) => {
      g.__calls.start.push(id);
      const found = list.find((w) => w.id === id || w.name === id);
      if (!found) return null;
      return { ...found, state: 'running', containerId: found.containerId ?? `restarted-${found.id}` };
    });
    // Resume flow (Saved-tab Edit form) calls writeManifest before start.
    // No persistence — just record the call shape for assertions.
    ipcMain.handle('workspace:writeManifest', async (_e, spec: Record<string, unknown>) => {
      g.__calls.writeManifest.push(spec);
    });
    // Recreate flow (restart-to-apply banner) reads the saved manifest before
    // rebuilding the container. Return the most recent writeManifest'd spec for
    // the id (so edits like a new image are reflected), else the list entry.
    ipcMain.handle('workspace:getManifest', async (_e, id: string) => {
      g.__calls.getManifest.push(id);
      const written = [...g.__calls.writeManifest]
        .reverse()
        .find((s) => (s as { id?: string }).id === id);
      if (written) return written;
      return list.find((w) => w.id === id || w.name === id) ?? null;
    });
    ipcMain.handle('workspace:stop', async (_e, containerId: string) => {
      g.__calls.stop.push(containerId);
    });
    ipcMain.handle('workspace:pause', async (_e, containerId: string) => {
      g.__calls.pause.push(containerId);
    });
    ipcMain.handle(
      'workspace:remove',
      async (_e, containerId: string, removeOpts: { deleteState?: boolean } | undefined) => {
        g.__calls.remove.push({ containerId, ...(removeOpts ?? {}) });
      }
    );
    // Vault mocks — record but no persistence. Tests assert against the
    // call list to verify Delete and staged env-edit flows.
    ipcMain.handle('vault:available', () => true);
    ipcMain.handle('vault:list', () => []);
    ipcMain.handle('vault:reveal', (_e, _key: string, _id: string | null) => null);
    ipcMain.handle('vault:applyWorkspaceEdits', async (_e, id: string, edits: unknown[]) => {
      g.__calls.vaultApplyWorkspaceEdits.push({ id, edits });
    });
    ipcMain.handle('vault:copyWorkspace', async (_e, from: string, to: string) => {
      g.__calls.vaultCopyWorkspace.push({ from, to });
    });
    ipcMain.handle(
      'vault:deleteAllForWorkspace',
      async (_e, id: string) => {
        g.__calls.vaultDeleteAllForWorkspace.push(id);
      }
    );
    const signedOut = {
      configured: true,
      persisted: true,
      signedIn: false,
      identity: null,
      scopes: [],
      packagesAccess: false,
      sso: null,
      notice: null
    };
    let account: Record<string, unknown> = { ...signedOut, ...(opts.identityStatus ?? {}) };
    ipcMain.handle('identity:status', (_e, o: { refresh?: boolean }) => {
      g.__calls.identityStatus.push(o);
      return account;
    });
    ipcMain.handle('identity:signInStart', () => {
      g.__calls.identitySignInStart.push(true);
      return { userCode: 'E2E0-0000', verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 900_000, intervalMs: 5000 };
    });
    ipcMain.handle('identity:signInPoll', () => ({ state: 'pending', intervalMs: 5000 }));
    ipcMain.handle('identity:signInCancel', () => {
      g.__calls.identitySignInCancel.push(true);
    });
    ipcMain.handle('identity:signOut', () => {
      g.__calls.identitySignOut.push(true);
      account = { ...signedOut };
    });
    ipcMain.handle('fs:isDirectory', async (_e, p: string) => {
      g.__calls.isDirectory.push(p);
      return opts.isDirectoryReturns ?? true;
    });
    ipcMain.handle('fs:mkdirp', async (_e, p: string) => {
      g.__calls.mkdirp.push(p);
    });
    ipcMain.handle('fs:openPath', async (_e, p: string) => {
      g.__calls.openPath.push(p);
      return '';
    });

    const fleetRoot = opts.fleetRoot ?? '/tmp/fleet';
    const usagePresets = { pro: 19_000_000, max5: 95_000_000, max20: 380_000_000 };
    ipcMain.handle('config:get', () => ({
      fleetRoot,
      sharedDir: `${fleetRoot}/shared`,
      disableHardwareAcceleration: false,
      // Keep the mock's shape in step with the real config:get. A field the
      // mock omits is a field the settings modal is never exercised against —
      // which is how a missing `capturePty` slipped through as a Save-time
      // crash that broke an unrelated fleet-root test.
      terminalRenderer: 'dom',
      capturePty: '',
      autoReloadLoadouts: true,
      usageBudget: {
        preset: 'pro',
        customTokens: usagePresets.pro,
        allowanceTokens: usagePresets.pro,
        windowHours: 5,
        presets: usagePresets
      }
    }));
    ipcMain.handle('config:setFleetRoot', (_e, p: string) => {
      g.__calls.setFleetRoot.push(p);
      return { fleetRoot: p, sharedDir: `${p}/shared` };
    });
    ipcMain.handle('usage:rollingSpend', () => ({ spentTokens: 0, windowHours: 5 }));

    const imageLib = (opts.imageLibrary ?? []).map((img) => ({
      firstUsedAt: now,
      lastUsedAt: now,
      useCount: 1,
      ...img
    }));
    ipcMain.handle('images:list', () => imageLib);
    ipcMain.handle('images:remove', (_e, ref: string) => {
      const idx = imageLib.findIndex((img) => img.ref === ref);
      if (idx >= 0) imageLib.splice(idx, 1);
    });

    const summaries = opts.observabilitySummaries ?? {};
    ipcMain.handle(
      'observability:summaryForWorkspace',
      (_e, workspaceId: string) => summaries[workspaceId] ?? null
    );
    // Per-tab variant. Default matches the real server-side behavior:
    // null when no mapping is known. Tests that need to assert per-tab
    // routing pass observabilityPerTabSummaries=true.
    ipcMain.handle(
      'observability:summaryForBrokerSession',
      (_e, _workspaceId: string, brokerSessionId: string) => {
        if (opts.observabilityPerTabSummaries) {
          const tag = brokerSessionId.slice(0, 8);
          return {
            sessionId: `claude-${tag}`,
            title: `Tab-${tag}`,
            model: 'claude-opus-4-7',
            startedAt: Date.now(),
            lastActiveAt: Date.now(),
            eventCount: 1,
            inputTokens: 100,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            usd: 0.001,
            lastTurnContextTokens: 100,
            contextWindowTokens: 200_000,
            topTools: [],
            recentToolCalls: [],
            costSeries: [0.002, 0.004, 0.006],
            tokenSeries: [1200, 3400, 5600]
          };
        }
        return null;
      }
    );
    // Loadout catalog + favorites mocks. Return the caller's catalog (defaults
    // to []) and record setFavorite calls for assertion.
    const catalog = opts.loadoutCatalog ?? [];
    ipcMain.handle('loadouts:catalog', () => catalog);
    ipcMain.handle('loadouts:sourceErrors', () => []);
    ipcMain.handle('loadouts:updates', () => ({}));
    ipcMain.handle('loadouts:fileStatus', () => []);
    ipcMain.handle('loadouts:fileDiff', () => ({ current: null, incoming: null }));
    ipcMain.handle('loadouts:setFavorite', (_e, id: string, on: boolean) => {
      g.__calls.setFavorite.push({ id, on });
      return undefined;
    });

    // Loadout sources mocks (Phase 2). Return the caller's sources list and record
    // add/remove/refresh calls so tests can assert source management flows.
    const sourcesState: Array<{ base: string; hasCredential: boolean; username?: string }> = (
      opts.loadoutSources ?? []
    ).map((base) => ({ base, hasCredential: false }));
    const privateSources: Record<string, string> = { ...(opts.privateLoadoutSources ?? {}) };
    const envRejectedSources = new Set(opts.envRejectedLoadoutSources ?? []);
    ipcMain.handle('loadouts:listSources', () => sourcesState.map((s) => ({ ...s })));
    ipcMain.handle('loadouts:addSource', (_e, base: string, cred?: { token: string; username?: string }) => {
      g.__calls.addSource.push({ base, withToken: !!cred });
      const want = privateSources[base];
      if (want !== undefined) {
        if (!cred) throw new Error(`needs-credential: ${base}`);
        if (cred.token !== want) throw new Error(`credential-rejected: ${base} (HTTP 401)`);
      } else if (envRejectedSources.has(base) && !cred) {
        // Simulates main already trying (and failing with) an automatic env
        // token, as opposed to needs-credential (no credential was ever sent).
        throw new Error(`credential-rejected: ${base} (HTTP 403)`);
      }
      if (!sourcesState.some((s) => s.base === base)) {
        sourcesState.push(
          cred?.username ? { base, hasCredential: !!cred, username: cred.username } : { base, hasCredential: !!cred }
        );
      }
      return [];
    });
    ipcMain.handle('loadouts:removeSource', (_e, base: string) => {
      g.__calls.removeSource.push(base);
      const idx = sourcesState.findIndex((s) => s.base === base);
      if (idx >= 0) sourcesState.splice(idx, 1);
      return undefined;
    });
    ipcMain.handle(
      'loadouts:setSourceCredential',
      (_e, base: string, cred: { token: string; username?: string } | null) => {
        g.__calls.setSourceCredential.push({ base, cleared: cred === null });
        const s = sourcesState.find((x) => x.base === base);
        if (s) {
          s.hasCredential = cred !== null;
          if (cred?.username) s.username = cred.username;
          else delete s.username;
        }
        return [];
      }
    );
    ipcMain.handle('loadouts:refreshSource', (_e, base: string) => {
      g.__calls.refreshSource.push(base);
      return undefined;
    });

    // Endpoint registry mock (#256). Returns the caller's endpoints list
    // (defaults to []) so workspace-form tests can exercise endpoint selection.
    ipcMain.handle('endpoints:list', () => opts.endpoints ?? []);
    ipcMain.handle('endpoints:serverStatus', () => null);

    // Cost endpoints used by the sessions table and detail views;
    // return zeroed data for tests that don't care.
    const zeroCost = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      usd: 0
    };
    ipcMain.handle('observability:getCost', () => zeroCost);
    ipcMain.handle('observability:getCostForWorkspace', () => zeroCost);
  }, opts);
}

export async function getCalls(app: ElectronApplication): Promise<Record<string, unknown[]>> {
  return app.evaluate(
    () => (globalThis as unknown as { __calls: Record<string, unknown[]> }).__calls
  );
}

/**
 * Open the Close workspace modal for a chip via its hamburger menu.
 * The old main-pane "Close…" header button was removed once the chip
 * menu took over the action.
 */
export async function openCloseModalFor(window: Page, chipText: string): Promise<void> {
  const group = window.locator('.ws-chip-group', { hasText: chipText });
  await group.locator('.ws-chip-menu-trigger').click();
  await window.locator('.ws-chip-menu').getByRole('menuitem', { name: 'Close…' }).click();
}

/**
 * Minimal newline-delimited JSON-RPC client over a socket.
 * Used by MCP e2e tests. Shared here to avoid per-spec copies and so
 * connectMcp can return a pre-wired instance.
 */
export class RpcClient {
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, (msg: { result?: unknown; error?: unknown }) => void>();
  constructor(private sock: Socket) {
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          this.pending.get(msg.id)!(msg);
          this.pending.delete(msg.id);
        }
      }
    });
  }
  call(method: string, params?: unknown): Promise<{ result?: unknown; error?: unknown }> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  close(): void {
    this.sock.destroy();
  }
}

/**
 * Connect to a workspace's MCP server with retry until the deadline.
 * POSIX: Unix socket at <userDataDir>/mcp/<id>/mcp.sock.
 * Windows: loopback TCP at 127.0.0.1:CLAUDE_FLEET_MCP_TCP_PORT (default 7071);
 *   reads the per-workspace token from <userDataDir>/mcp/<id>/token and sends
 *   it as the first line, matching the in-container bridge protocol.
 */
export async function connectMcp(
  workspaceId: string,
  userDataDir: string,
  deadlineMs = 8_000
): Promise<RpcClient> {
  const start = Date.now();
  for (;;) {
    try {
      let sock: Socket;
      if (process.platform === 'win32') {
        const tokenPath = path.join(userDataDir, 'mcp', workspaceId, 'token');
        const token = readFileSync(tokenPath, 'utf8').trim();
        const port = Number(process.env.CLAUDE_FLEET_MCP_TCP_PORT) || 7071;
        sock = await new Promise<Socket>((resolve, reject) => {
          const s = connect(port, '127.0.0.1');
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
        sock.write(token + '\n');
      } else {
        const sockPath = path.join(userDataDir, 'mcp', workspaceId, 'mcp.sock');
        sock = await new Promise<Socket>((resolve, reject) => {
          const s = connect(sockPath);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
      }
      return new RpcClient(sock);
    } catch (err) {
      if (Date.now() - start > deadlineMs) throw err;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/**
 * Invoke a test-only ipcMain handler from playwright. Only the
 * `__test:*` channels registered in `src/main/ipc.ts` (gated by
 * `CLAUDE_FLEET_E2E=1`) are reachable — contextIsolation hides
 * `ipcRenderer` from the renderer page, so we go through ipcMain's
 * internal handler map directly.
 */
export async function callTestIpc<T>(
  app: ElectronApplication,
  channel: string,
  args: unknown[]
): Promise<T> {
  return app.evaluate(
    async ({ ipcMain }, [ch, a]) => {
      const internal = (ipcMain as unknown as {
        _invokeHandlers: Map<string, (...args: unknown[]) => unknown>;
      })._invokeHandlers;
      const handler = internal.get(ch as string);
      if (!handler) throw new Error(`${ch as string} not registered`);
      return (await handler({ sender: null }, ...(a as unknown[]))) as T;
    },
    [channel, args] as const
  );
}
