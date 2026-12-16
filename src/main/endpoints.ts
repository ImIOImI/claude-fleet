// Model-endpoint registry (#250): app-level list of Anthropic-format
// (/v1/messages) endpoints that workspaces with authMode 'endpoint' point
// claude-code at. Non-secret fields persist to <userData>/endpoints.json;
// the optional API key lives in the vault under scope `endpoint:<id>`.
// Fleet consumes endpoints; the most it does to a server is run the user's own
// start/stop commands (endpointServer.ts).

import { app } from 'electron';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { getSecret, setSecret, deleteAllForWorkspace, deleteSecret } from './vault.js';
import { ENDPOINT_VAULT_PREFIX } from './vaultScopes.js';
import { parseEndpointServer, type EndpointServer } from './endpointServer.js';

export interface ModelEndpoint {
  id: string;
  name: string;
  /** Anthropic-format base URL — claude-code appends /v1/messages itself. No trailing slash. */
  baseUrl: string;
  modelId: string;
  /** Backend for claude's haiku-class calls; defaults to modelId. */
  smallFastModelId?: string;
  /** Display metadata only — the SERVER owns the real allocation (spec §A). */
  contextLength?: number;
  /** True iff a key is stored in the vault (the key itself never lives here). */
  hasApiKey: boolean;
  notes?: string;
  /** Set when fleet may start and stop the server behind this endpoint. */
  server?: EndpointServer;
}

export const ENDPOINT_VAULT_KEY = 'ANTHROPIC_AUTH_TOKEN';
export function endpointVaultScope(id: string): string {
  return `${ENDPOINT_VAULT_PREFIX}${id}`;
}

export function parseEndpoints(raw: unknown): ModelEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelEndpoint[] = [];
  for (const v of raw) {
    if (!v || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    if (typeof o.id !== 'string' || !o.id) continue;
    if (typeof o.name !== 'string' || !o.name) continue;
    if (typeof o.baseUrl !== 'string' || !o.baseUrl) continue;
    if (typeof o.modelId !== 'string' || !o.modelId) continue;
    out.push({
      id: o.id,
      name: o.name,
      baseUrl: o.baseUrl,
      modelId: o.modelId,
      smallFastModelId: typeof o.smallFastModelId === 'string' && o.smallFastModelId ? o.smallFastModelId : undefined,
      contextLength:
        typeof o.contextLength === 'number' && Number.isFinite(o.contextLength) && o.contextLength > 0
          ? Math.round(o.contextLength)
          : undefined,
      hasApiKey: o.hasApiKey === true,
      notes: typeof o.notes === 'string' && o.notes ? o.notes : undefined,
      server: parseEndpointServer(o.server)
    });
  }
  return out;
}

/** Compile an endpoint into the env contract claude-code consumes (spec §B). */
export function compileEndpointEnv(ep: ModelEndpoint, apiKey: string | null): Record<string, string> {
  const baseUrl = ep.baseUrl.replace(/\/+$/, '');
  const model = ep.modelId;
  return {
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: apiKey ?? 'claude-fleet',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: ep.smallFastModelId ?? model,
    CF_SUMMARY_MODEL: model
  };
}

function badUrlMessage(baseUrl: string): string {
  return `${baseUrl} isn't a valid address. Check for a typo: the port goes after a colon, as in http://127.0.0.1:8099.`;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An endpoint on this computer, as a container reaches it: inside a container
 *  loopback is the container itself. Any other URL is returned unchanged. */
export function containerEndpointUrl(baseUrl: string): string {
  try {
    const u = new URL(baseUrl);
    if (!LOOPBACK.has(u.hostname)) return baseUrl;
    u.hostname = 'host.docker.internal';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return baseUrl;
  }
}

function endpointsPath(): string {
  return join(app.getPath('userData'), 'endpoints.json');
}

let cached: ModelEndpoint[] | null = null;

async function read(): Promise<ModelEndpoint[]> {
  if (cached) return cached;
  try {
    cached = parseEndpoints(JSON.parse(await readFile(endpointsPath(), 'utf8')));
  } catch {
    cached = [];
  }
  return cached;
}

async function write(next: ModelEndpoint[]): Promise<void> {
  cached = next;
  await writeFile(endpointsPath(), JSON.stringify(next, null, 2) + '\n', 'utf8');
}

export async function listEndpoints(): Promise<ModelEndpoint[]> {
  return [...(await read())];
}

export async function getEndpoint(id: string): Promise<ModelEndpoint | null> {
  return (await read()).find((e) => e.id === id) ?? null;
}

export async function saveEndpoint(
  input: Omit<ModelEndpoint, 'id' | 'hasApiKey'> & { id?: string }
): Promise<ModelEndpoint> {
  const name = input.name?.trim();
  const baseUrl = input.baseUrl?.trim().replace(/\/+$/, '');
  const modelId = input.modelId?.trim();
  if (!name) throw new Error('Endpoint name is required');
  if (!baseUrl || !/^https?:\/\//.test(baseUrl)) throw new Error('Base URL must start with http:// or https://');
  if (!URL.canParse(baseUrl)) throw new Error(badUrlMessage(baseUrl));
  if (!modelId) throw new Error('Model id is required');
  const all = await read();
  const existing = input.id ? all.find((e) => e.id === input.id) : undefined;
  const ep: ModelEndpoint = {
    id: existing?.id ?? input.id ?? randomUUID(),
    name,
    baseUrl,
    modelId,
    smallFastModelId: input.smallFastModelId?.trim() || undefined,
    contextLength: input.contextLength,
    hasApiKey: existing?.hasApiKey ?? false,
    notes: input.notes?.trim() || undefined,
    server: parseEndpointServer(input.server)
  };
  await write(existing ? all.map((e) => (e.id === ep.id ? ep : e)) : [...all, ep]);
  return ep;
}

export async function deleteEndpoint(id: string): Promise<void> {
  await write((await read()).filter((e) => e.id !== id));
  await deleteAllForWorkspace(endpointVaultScope(id));
}

export async function setEndpointApiKey(id: string, value: string | null): Promise<void> {
  const all = await read();
  const ep = all.find((e) => e.id === id);
  if (!ep) throw new Error(`Unknown endpoint: ${id}`);
  if (value) await setSecret(endpointVaultScope(id), ENDPOINT_VAULT_KEY, value);
  else await deleteSecret(endpointVaultScope(id), ENDPOINT_VAULT_KEY);
  await write(all.map((e) => (e.id === id ? { ...e, hasApiKey: !!value } : e)));
}

/**
 * The compiled backend env for a workspace, `{}` unless it references a
 * known endpoint. Resolved LIVE at container create / local spawn so key
 * rotation and URL edits apply on next start (spec §B).
 */
export async function endpointEnv(endpointId: string | undefined): Promise<Record<string, string>> {
  if (!endpointId) return {};
  const ep = await getEndpoint(endpointId);
  if (!ep) {
    console.warn(`[endpoints] workspace references unknown endpoint '${endpointId}' — starting without backend env`);
    return {};
  }
  const key = ep.hasApiKey ? await getSecret(endpointVaultScope(endpointId), ENDPOINT_VAULT_KEY) : null;
  return compileEndpointEnv(ep, key);
}

/** Test-only: drop the in-memory cache so a fresh read hits disk. */
export function _resetEndpointsCacheForTests(): void {
  cached = null;
}

/**
 * One cheap POST {baseUrl}/v1/messages with max_tokens:1 (spec §A). Success
 * ⇒ the endpoint speaks the Anthropic Messages API. Deliberately does NOT
 * touch /v1/messages/count_tokens — Ollama 404s it and claude-code copes.
 * 60s timeout: a local server whose model was unloaded while idle loads it
 * before answering. An unreachable host still fails fast (connect timeout).
 */
export async function probeEndpoint(
  baseUrl: string,
  modelId: string,
  apiKey: string | null
): Promise<{ ok: boolean; status?: number; message: string }> {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/messages`;
  if (!URL.canParse(url)) return { ok: false, message: badUrlMessage(baseUrl) };
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey ?? 'claude-fleet',
        authorization: `Bearer ${apiKey ?? 'claude-fleet'}`,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({ model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
      signal: AbortSignal.timeout(60_000)
    });
    if (res.ok) return { ok: true, status: res.status, message: 'Endpoint speaks the Anthropic Messages API.' };
    const body = (await res.text()).slice(0, 300);
    return {
      ok: false,
      status: res.status,
      message:
        `HTTP ${res.status} from ${url} — this endpoint does not appear to speak the Anthropic Messages API. ` +
        `If it is OpenAI-format only, front it with a gateway (e.g. LiteLLM) and register the gateway URL. ` +
        `See docs/local-models.md. Response: ${body}`
    };
  } catch (err) {
    const { name, message, cause } = err as Error & { cause?: { code?: string } };
    if (name === 'TimeoutError') {
      return { ok: false, message: `${baseUrl} accepted the request but didn't reply within 60 seconds. The model may still be loading.` };
    }
    return {
      ok: false,
      message: `Nothing is answering at ${baseUrl}. The model server isn't running, or the address is wrong. (${cause?.code ?? message})`
    };
  }
}
