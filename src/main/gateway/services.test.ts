import { describe, expect, it } from 'vitest';
import {
  Debouncer,
  aliasesDiffer,
  containerNames,
  deriveServices,
  exposedTcpPorts,
  gatewayAliases,
  isReservedAlias,
  type OwnedContainerInfo,
  type Timers
} from './services';

const BACK = 'back-01KW';

function c(name: string, ports: string[], ip: string | null, opts: { aliases?: string[]; running?: boolean; id?: string } = {}): OwnedContainerInfo {
  const id = opts.id ?? `${name.replace(/[^a-f0-9]/g, '')}abcdef0123456789`;
  return {
    Id: id,
    Name: `/${name}`,
    State: { Running: opts.running ?? true },
    Config: { ExposedPorts: Object.fromEntries(ports.map((p) => [p, {}])) },
    NetworkSettings: {
      Networks: {
        p_default: { IPAddress: '172.29.9.4', Aliases: [...(opts.aliases ?? []), id.slice(0, 12)] },
        ...(ip ? { [BACK]: { IPAddress: ip, Aliases: null } } : {})
      }
    }
  };
}

describe('service derivation', () => {
  it('names a container by its name and every single-label alias, minus short ids and reserved names', () => {
    const x = c('p-app-1', [], null, { aliases: ['app', 'App', 'cf-gateway', 'p-app-1'] });
    x.NetworkSettings!.Networks!.p_default.DNSNames = ['p-app-1', 'app', 'web', 'pypi.org', x.Id.slice(0, 12)];
    expect(containerNames(x)).toEqual(['app', 'p-app-1', 'web']);
  });

  it('takes exposed TCP ports only', () => {
    expect(exposedTcpPorts(c('a', ['3000/tcp', '53/udp', '8080', 'bad/tcp'], null))).toEqual([3000, 8080]);
  });

  it('forwards each exposed port to the container IP on back-<id>, under all its names', () => {
    const r = deriveServices(
      [c('p-db-1', ['5432/tcp'], '172.29.4.6', { aliases: ['db'] }), c('p-app-1', ['3000/tcp'], '172.29.4.5', { aliases: ['app'] })],
      BACK,
      [3128]
    );
    expect(r.services).toEqual([
      { port: 3000, target: '172.29.4.5:3000', names: ['app', 'p-app-1'] },
      { port: 5432, target: '172.29.4.6:5432', names: ['db', 'p-db-1'] }
    ]);
    expect(r.aliases).toEqual(['app', 'db', 'p-app-1', 'p-db-1']);
    expect(r.dropped).toEqual([]);
  });

  it('skips stopped containers, containers off back-<id> and containers without ports', () => {
    const r = deriveServices(
      [c('a', ['80/tcp'], '172.29.4.5', { running: false }), c('b', ['80/tcp'], null), c('quiet', [], '172.29.4.7')],
      BACK,
      []
    );
    expect(r).toEqual({ services: [], aliases: [], dropped: [] });
  });

  it('keeps one service per port (first by name) and never forwards reserved ports', () => {
    const r = deriveServices(
      [c('web', ['3000/tcp', '9000/tcp'], '172.29.4.6'), c('api', ['3000/tcp'], '172.29.4.5'), c('squid', ['3128/tcp'], '172.29.4.7')],
      BACK,
      [3128]
    );
    expect(r.services.map((s) => `${s.port}->${s.target}`)).toEqual(['3000->172.29.4.5:3000', '9000->172.29.4.6:9000']);
    expect(r.aliases).toEqual(['api', 'web']);
    expect(r.dropped).toEqual(['squid:3128 uses a port the gateway reserves', 'web:3000 conflicts with api:3000; one service per port']);
  });

  it('reserves cf-* and the gateway alias', () => {
    expect(isReservedAlias('cf-gateway')).toBe(true);
    expect(isReservedAlias('CF-01KW')).toBe(true);
    expect(isReservedAlias('app')).toBe(false);
  });
});

describe('alias sets', () => {
  it('always leads with cf-gateway, deduplicated and sorted', () => {
    expect(gatewayAliases(['db', 'App', 'cf-gateway', 'app'])).toEqual(['cf-gateway', 'app', 'db']);
  });

  it('ignores order, case and the short-id alias Docker adds', () => {
    const gw = '0123456789abcdef0123';
    expect(aliasesDiffer(['app', 'cf-gateway', '0123456789ab'], ['cf-gateway', 'APP'], gw)).toBe(false);
    expect(aliasesDiffer(['cf-gateway'], ['cf-gateway', 'app'], gw)).toBe(true);
    expect(aliasesDiffer(['cf-gateway', 'app', 'db'], ['cf-gateway', 'app'], gw)).toBe(true);
    expect(aliasesDiffer(null, ['cf-gateway'], gw)).toBe(true);
  });
});

function fakeTimers() {
  let now = 0;
  const pending: { at: number; fn: () => void; id: number }[] = [];
  let seq = 0;
  const t: Timers = {
    setTimeout: (fn, ms) => {
      const id = ++seq;
      pending.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout: (h) => {
      const i = pending.findIndex((p) => p.id === h);
      if (i >= 0) pending.splice(i, 1);
    }
  };
  const advance = async (ms: number) => {
    now += ms;
    for (;;) {
      pending.sort((a, b) => a.at - b.at);
      const next = pending[0];
      if (!next || next.at > now) break;
      pending.shift();
      next.fn();
      await Promise.resolve();
    }
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { t, advance };
}

describe('Debouncer', () => {
  it('runs once per key after the quiet period', async () => {
    const { t, advance } = fakeTimers();
    const runs: string[] = [];
    const d = new Debouncer(async (k) => {
      runs.push(k);
    }, 500, t);
    d.schedule('a');
    await advance(300);
    d.schedule('a');
    d.schedule('b');
    await advance(300);
    expect(runs).toEqual([]);
    await advance(200);
    expect(runs.sort()).toEqual(['a', 'b']);
  });

  it('runs again after a run in flight when scheduled meanwhile', async () => {
    const { t, advance } = fakeTimers();
    let release: () => void = () => {};
    let runs = 0;
    const d = new Debouncer(
      () => {
        runs++;
        return new Promise<void>((r) => (release = r));
      },
      100,
      t
    );
    d.schedule('a');
    await advance(100);
    expect(runs).toBe(1);
    d.schedule('a');
    await advance(100);
    expect(runs).toBe(1);
    release();
    await advance(0);
    expect(runs).toBe(2);
    release();
    await d.idle('a');
  });

  it('a failing run does not stop later ones', async () => {
    const { t, advance } = fakeTimers();
    let runs = 0;
    const d = new Debouncer(async () => {
      runs++;
      throw new Error('boom');
    }, 10, t);
    d.schedule('a');
    await advance(10);
    d.schedule('a');
    await advance(10);
    expect(runs).toBe(2);
  });
});
