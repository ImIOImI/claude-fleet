// Start/stop/status for a model server the user runs on this machine (or in a
// WSL distro). Fleet only runs the commands the user configured on the
// endpoint; installing, tuning and idle-unloading the model are the server's job.
// Pure: no electron imports, all IO injected.

export interface EndpointServer {
  /** Shell commands. `{idleSeconds}` in `start` becomes the idle limit (-1 = never unload). */
  start: string;
  stop: string;
  /** Windows only: run the commands inside this WSL distro. */
  wslDistro?: string;
  /** Minutes without a request before the server should unload the model. Absent = never. */
  idleMinutes?: number;
}

export type EndpointServerState = 'stopped' | 'starting' | 'awake' | 'asleep' | 'stopping';

export interface EndpointServerStatus {
  state: EndpointServerState;
  modelId: string;
  idleMinutes?: number;
}

/** Strict parse of the persisted/IPC value; undefined unless both commands are set. */
export function parseEndpointServer(raw: unknown): EndpointServer | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const start = str(o.start);
  const stop = str(o.stop);
  if (!start || !stop) return undefined;
  const idle = o.idleMinutes;
  return {
    start,
    stop,
    ...(str(o.wslDistro) ? { wslDistro: str(o.wslDistro) } : {}),
    ...(typeof idle === 'number' && Number.isFinite(idle) && idle > 0 ? { idleMinutes: idle } : {})
  };
}

/** argv that runs one configured command. A login `sh` so ~/.local/bin is on PATH. */
export function serverCommand(
  server: EndpointServer,
  action: 'start' | 'stop',
  platform: NodeJS.Platform
): { file: string; args: string[] } {
  const idle = server.idleMinutes ? Math.max(1, Math.round(server.idleMinutes * 60)) : -1;
  const command = server[action].replaceAll('{idleSeconds}', String(idle));
  if (platform !== 'win32') return { file: 'sh', args: ['-lc', command] };
  return server.wslDistro
    ? { file: 'wsl.exe', args: ['-d', server.wslDistro, '--exec', 'sh', '-lc', command] }
    : { file: 'cmd.exe', args: ['/d', '/s', '/c', command] };
}

/**
 * Read the server's state without waking it: llama.cpp exempts /health and
 * /props from its idle timer. Any other server that answers counts as awake.
 */
export async function probeServerState(baseUrl: string, doFetch: typeof fetch = fetch): Promise<'stopped' | 'starting' | 'awake' | 'asleep'> {
  const base = baseUrl.replace(/\/+$/, '');
  const get = (path: string): Promise<Response> => doFetch(base + path, { signal: AbortSignal.timeout(4000) });
  try {
    const health = await get('/health');
    if (health.status === 503) return 'starting';
    if (!health.ok) return 'awake';
  } catch {
    return 'stopped';
  }
  try {
    const props = (await (await get('/props')).json()) as { is_sleeping?: unknown } | null;
    return props?.is_sleeping === true ? 'asleep' : 'awake';
  } catch {
    return 'awake';
  }
}

export interface ControllerDeps {
  platform: NodeJS.Platform;
  exec: (file: string, args: string[]) => Promise<unknown>;
  probe: (baseUrl: string) => Promise<'stopped' | 'starting' | 'awake' | 'asleep'>;
}
interface Target {
  id: string;
  baseUrl: string;
  modelId: string;
  server?: EndpointServer;
}

/** Last useful line of a failed command's output, for the error the user sees. */
function failureText(e: unknown): string {
  const { stderr, stdout, message } = (e ?? {}) as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const text = [stderr, stdout, message].map((v) => String(v ?? '').trim()).find(Boolean) ?? 'unknown error';
  return text.slice(-400);
}

export class EndpointServerController {
  private busy = new Map<string, 'starting' | 'stopping'>();
  constructor(private deps: ControllerDeps) {}

  /** null when the endpoint has no server commands. */
  async status(ep: Target | null): Promise<EndpointServerStatus | null> {
    if (!ep?.server) return null;
    const state = this.busy.get(ep.id) ?? (await this.deps.probe(ep.baseUrl));
    return { state, modelId: ep.modelId, idleMinutes: ep.server.idleMinutes };
  }

  /** Runs the command to completion. A second call while one runs is ignored. */
  async run(ep: Target | null, action: 'start' | 'stop'): Promise<void> {
    if (!ep?.server) throw new Error('This endpoint has no start/stop commands.');
    if (this.busy.has(ep.id)) return;
    this.busy.set(ep.id, action === 'start' ? 'starting' : 'stopping');
    try {
      const { file, args } = serverCommand(ep.server, action, this.deps.platform);
      await this.deps.exec(file, args);
    } catch (e) {
      throw new Error(`Could not ${action} ${ep.modelId}: ${failureText(e)}`);
    } finally {
      this.busy.delete(ep.id);
    }
  }
}
