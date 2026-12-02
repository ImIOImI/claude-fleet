// Loadout script steps on a remote host: fetched and verified by the host itself, never read from /workspace (SPEC §7 Loadout scripts, D179).
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { MAX_SCRIPT_BYTES } from '../main/automations/definition.js';
import { loadoutVersionOf } from '../main/loadoutCore.js';
import { defaultBranch, downloadTarball, resolveTag, type GithubSource } from './loadoutFetch.js';
import type { TokenMinter } from './appToken.js';
import { parseApiBase, parseRepo, pinTag, type RepoRef } from './loadoutPins.js';
import { TAR_LIMITS, tarEntries, type TarEntry } from './loadoutTar.js';

export interface LoadoutScriptRef { loadout: string; file: string }
export interface LoadoutScript { commit: string; text: string; label: string }
export interface LoadoutScripts { get(ref: LoadoutScriptRef): Promise<LoadoutScript> }
export interface LoadoutScriptOptions {
  /** The loadouts repo and API base (FLEET_LOADOUTS_REPO / FLEET_LOADOUTS_API); throws on a bad value. */
  settings(): { api: string; repo: RepoRef };
  /** A read-only installation token for exactly that repo; its errors never contain a token. */
  token(owner: string, repo: string): Promise<string>;
  timeoutMs?: number;
}

const gunzipAsync = promisify(gunzip);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The loadouts repo from fleet-host's own env, as the pinned-loadout sync reads it. */
export function loadoutScriptSettings(env: Record<string, string | undefined>): { api: string; repo: RepoRef } {
  return { api: parseApiBase(env.FLEET_LOADOUTS_API), repo: parseRepo(env.FLEET_LOADOUTS_REPO) };
}

/** The host's own App token for the loadouts repo, minted in-process and always read-only (D168). */
export function loadoutScriptToken(minter: () => TokenMinter | null): LoadoutScriptOptions['token'] {
  return async (owner, repo) => {
    const m = minter();
    if (!m) throw new Error('the host has no GitHub App');
    return (await m.mint({ owner, repositories: [repo], permissions: { contents: 'read' } })).token;
  };
}

export function loadoutScripts(o: LoadoutScriptOptions): LoadoutScripts {
  const cache = new Map<string, LoadoutScript>();
  const inflight = new Map<string, Promise<LoadoutScript>>();

  async function fetchOne(ref: LoadoutScriptRef, cfg: { api: string; repo: RepoRef }): Promise<LoadoutScript> {
    const at = ref.loadout.indexOf('@');
    const id = ref.loadout.slice(0, at);
    const version = ref.loadout.slice(at + 1);
    const fail = (stage: string, msg: string): Error => new Error(`${ref.loadout}: ${stage}: ${msg}`);
    let token: string;
    try { token = await o.token(cfg.repo.owner, cfg.repo.repo); } catch (e) { throw fail('token', errText(e)); }
    const src: GithubSource = { api: cfg.api, owner: cfg.repo.owner, repo: cfg.repo.repo, token };
    const signal = AbortSignal.timeout(o.timeoutMs ?? 60_000);
    let commit: string;
    let tgz: Buffer;
    try {
      commit = await resolveTag(src, pinTag({ id, version }), await defaultBranch(src, signal), signal);
      tgz = await downloadTarball(src, commit, signal);
    } catch (e) {
      // FetchError messages already start with their stage.
      throw new Error(`${ref.loadout}: ${errText(e)}`);
    }
    let md: TarEntry | undefined;
    let body: TarEntry | undefined;
    try {
      for (const e of tarEntries(await gunzipAsync(tgz, { maxOutputLength: TAR_LIMITS.tar }))) {
        const rel = e.path.slice(e.path.indexOf('/') + 1);
        if (rel === `loadouts/${id}/loadout.md`) md = e;
        else if (rel === `loadouts/${id}/${ref.file}`) body = e;
      }
    } catch (e) {
      throw fail('download', errText(e));
    }
    if (!md || md.type !== '0') throw fail('verify', 'loadout.md is missing');
    let v: string | undefined;
    try { v = loadoutVersionOf(md.data.toString('utf8')); } catch { throw fail('verify', 'loadout.md frontmatter is not valid YAML'); }
    if (v !== version) throw fail('verify', `loadout.md version is ${v ?? 'unset'}, not ${version}`);
    if (!body) throw fail('verify', `${ref.file} is not in the loadout`);
    if (body.type !== '0') throw fail('verify', `${ref.file} is not a regular file`);
    if (body.data.length > MAX_SCRIPT_BYTES) throw fail('verify', `${ref.file} is over ${MAX_SCRIPT_BYTES} bytes`);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(body.data); } catch { throw fail('verify', `${ref.file} is not UTF-8 text`); }
    if (text.includes('\0')) throw fail('verify', `${ref.file} is not UTF-8 text`);
    return { commit, text, label: `${ref.loadout} ${commit.slice(0, 12)} ${ref.file}` };
  }

  return {
    get(ref) {
      let cfg: { api: string; repo: RepoRef };
      try { cfg = o.settings(); } catch (e) { return Promise.reject(new Error(`${ref.loadout}: config: ${errText(e)}`)); }
      const key = `${cfg.repo.owner}/${cfg.repo.repo}|${ref.loadout}|${ref.file}`;
      const hit = cache.get(key);
      if (hit) return Promise.resolve(hit);
      let p = inflight.get(key);
      if (!p) {
        p = fetchOne(ref, cfg)
          .then((r) => { cache.set(key, r); return r; })
          .finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      return p;
    }
  };
}
