// Outstanding workspace user tokens, journaled in the vault so tokens issued
// by a run that quit or crashed can be revoked at the next start (D237). Holds
// the tokens themselves: never log or return an entry.

import { GITHUB_OUTSTANDING_KEY, GITHUB_OUTSTANDING_SCOPE } from '../vaultScopes.js';
import { GITHUB_ACCESS_LEVELS, type GithubAccessLevel } from '../../preload/githubTokenTypes.js';

export interface JournalEntry {
  token: string;
  /** The client ID it was minted with; revoking needs that ID's secret. */
  clientId: string;
  workspaceId: string;
  repo: string;
  login: string;
  level: GithubAccessLevel;
  issuedAt: number;
  expiresAt: number;
}

export interface JournalVault {
  isVaultAvailable(): Promise<boolean>;
  isDegraded(): Promise<boolean>;
  getSecret(scope: string, key: string): Promise<string | null>;
  setSecret(scope: string, key: string, value: string): Promise<void>;
  deleteSecret(scope: string, key: string): Promise<void>;
}

export interface TokenJournal {
  /** Whether entries can be written now. */
  available(): Promise<boolean>;
  /** `key` is the token's SHA-256. Throws when the entry can't be saved. */
  add(key: string, e: JournalEntry): Promise<void>;
  remove(keys: string[]): Promise<void>;
  list(): Promise<Array<[string, JournalEntry]>>;
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function valid(v: unknown): v is JournalEntry {
  const e = v as Partial<JournalEntry> | null;
  return (
    !!e && typeof e === 'object' && str(e.token) && str(e.clientId) && str(e.workspaceId) && str(e.repo) && typeof e.login === 'string' &&
    (GITHUB_ACCESS_LEVELS as readonly unknown[]).includes(e.level) && num(e.issuedAt) && num(e.expiresAt)
  );
}

export function createTokenJournal(vault: JournalVault): TokenJournal {
  // Every read-modify-write of the one record runs here, in call order.
  let chain: Promise<unknown> = Promise.resolve();
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  }

  async function available(): Promise<boolean> {
    return (await vault.isVaultAvailable()) && !(await vault.isDegraded());
  }

  async function read(): Promise<Record<string, JournalEntry>> {
    let raw: unknown;
    try {
      raw = JSON.parse((await vault.getSecret(GITHUB_OUTSTANDING_SCOPE, GITHUB_OUTSTANDING_KEY)) ?? '{}');
    } catch {
      return {};
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((x): x is [string, JournalEntry] => valid(x[1])));
  }

  async function write(all: Record<string, JournalEntry>): Promise<void> {
    if (Object.keys(all).length === 0) await vault.deleteSecret(GITHUB_OUTSTANDING_SCOPE, GITHUB_OUTSTANDING_KEY);
    else await vault.setSecret(GITHUB_OUTSTANDING_SCOPE, GITHUB_OUTSTANDING_KEY, JSON.stringify(all));
  }

  return {
    available,
    add: (key, e) =>
      locked(async () => {
        if (!(await available())) throw new Error("Secret storage isn't available.");
        await write({ ...(await read()), [key]: e });
      }),
    remove: (keys) =>
      locked(async () => {
        if (!(await vault.isVaultAvailable())) return;
        const all = await read();
        if (!keys.some((k) => Object.hasOwn(all, k))) return;
        for (const k of keys) delete all[k];
        await write(all);
      }),
    list: () =>
      locked(async () => {
        if (!(await vault.isVaultAvailable())) return [];
        return Object.entries(await read());
      })
  };
}
