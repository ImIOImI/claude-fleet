// Automation definitions (#407 Phase 3): parse YAML/JSON, validate into an
// AutomationDef, and validate run arguments against declared params. Pure.
// Features owned by later phases are rejected with a message naming the phase.
// Script steps (Phase 7) run in the automations workspace's container by
// default, in another container workspace, or (opt-in) on the host.
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { AutomationDef, ParamDef, ParamValue, ScriptShell, ScriptStepDef, StepDef, TriggerDef } from '../../preload/inboxTypes.js';
import { normalizeTag, normalizeTags } from '../inbox/inboxCore.js';
import { parseCron, isValidTimeZone, CronError } from './cron.js';

export type Validation<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const STEP_RE = /^[a-z][a-z0-9_-]{0,30}$/;
const PARAM_RE = /^[a-z_][a-z0-9_]{0,39}$/;
const TOOL_RE = /^[A-Za-z0-9_*:.()/ -]{1,120}$/;
const EVENTS = ['session.idle', 'todo.created', 'workspace.started'] as const;
const PLACEHOLDER_RE = /\{\{\s*([a-z]+)(?:\.([a-z0-9_-]+))?((?:\.[a-z0-9_]+)*)\s*\}\}/gi;
const SECRET_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RESERVED_ENV = /^(FLEET_|ARG_)|^(PATH|HOME|USER|SHELL|PWD|LANG|TERM|SystemRoot|WSLENV)$/;
const DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** The broker's ScriptRunMax. */
export const MAX_SCRIPT_BYTES = 65_536;
export const scriptBytes = (s: string): number => new TextEncoder().encode(s).length;

export const DEFAULT_RUN_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_STEP_TIMEOUT_MS = 10 * 60_000;

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "90s" | "10m" | "2h" | "1d" → ms, or null. */
export function parseDuration(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(v.trim());
  if (!m) return null;
  return Number(m[1]) * UNIT_MS[m[2]];
}

/** A run may set its next fire no sooner than this after it ends (#437). */
export const MIN_RESCHEDULE_FLOOR_MS = 5 * 60_000;
const MAX_RESCHEDULE_FLOOR_MS = 30 * 86_400_000;

function validateReschedule(raw: unknown, errors: string[]): AutomationDef['reschedule'] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push('reschedule: a mapping like { min: 30m }'); return undefined; }
  const min = (raw as Record<string, unknown>).min;
  const ms = parseDuration(min);
  if (ms === null || ms < MIN_RESCHEDULE_FLOOR_MS || ms > MAX_RESCHEDULE_FLOOR_MS) {
    errors.push('reschedule.min: the soonest a run may schedule the next one, between 5m and 30d, like "30m"');
    return undefined;
  }
  return { min: String(min).trim() };
}

export interface ResolveCtx {
  /** Resolve a workspace id or name to an id (null if unknown). */
  workspace(idOrName: string): string | null;
  /** Why an unresolved workspace can't be named here; replaces "unknown workspace". */
  refusal?(idOrName: string): string | null;
  /** Shells this computer offers for `runIn: host` steps (detected); undefined = don't check. */
  hostShells?: string[];
  /** Extra refusals for where this definition will run (fleet-host); runs only on an otherwise valid definition. */
  check?(def: AutomationDef): string[];
  /** A remote host's definition: script steps may use path / loadout+file (D185). */
  remote?: boolean;
}

const refusalOf = (ctx: ResolveCtx, v: unknown): string | null => (typeof v === 'string' ? ctx.refusal?.(v) ?? null : null);

export function parseDefinitionText(text: string): Validation<unknown> {
  try {
    const raw = text.trim().startsWith('{') ? JSON.parse(text) : parseYaml(text);
    return { ok: true, value: raw };
  } catch (e) {
    return { ok: false, errors: [`not valid YAML: ${(e as Error).message.split('\n')[0]}`] };
  }
}

export function definitionToYaml(def: AutomationDef): string {
  return stringifyYaml(def, { lineWidth: 0 });
}

function checkParamValue(p: ParamDef, v: unknown, where: string, errors: string[]): ParamValue | undefined {
  switch (p.type) {
    case 'string':
      if (typeof v === 'string') return v;
      break;
    case 'number':
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      break;
    case 'boolean':
      if (typeof v === 'boolean') return v;
      break;
    case 'enum':
      if (typeof v === 'string' && p.values?.includes(v)) return v;
      errors.push(`${where}: must be one of ${p.values?.join(', ')}`);
      return undefined;
  }
  errors.push(`${where}: must be a ${p.type}`);
  return undefined;
}

function validateParams(raw: unknown, errors: string[]): ParamDef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { errors.push('params: must be a list'); return []; }
  const out: ParamDef[] = [];
  raw.forEach((p, i) => {
    const w = `params[${i}]`;
    if (!p || typeof p !== 'object') { errors.push(`${w}: must be an object`); return; }
    const o = p as Record<string, unknown>;
    if (typeof o.name !== 'string' || !PARAM_RE.test(o.name)) { errors.push(`${w}.name: lowercase letters, digits, _ (max 40)`); return; }
    if (out.some((x) => x.name === o.name)) errors.push(`${w}.name: duplicate "${o.name}"`);
    if (!['string', 'number', 'boolean', 'enum'].includes(o.type as string)) { errors.push(`${w}.type: string, number, boolean or enum`); return; }
    const def: ParamDef = { name: o.name, type: o.type as ParamDef['type'] };
    if (o.type === 'enum') {
      if (!Array.isArray(o.values) || !o.values.length || !o.values.every((v) => typeof v === 'string')) { errors.push(`${w}.values: an enum needs a list of strings`); return; }
      def.values = o.values as string[];
    }
    if (o.required === true) def.required = true;
    if (typeof o.description === 'string') def.description = o.description.slice(0, 200);
    if (o.default !== undefined) {
      const v = checkParamValue(def, o.default, `${w}.default`, errors);
      if (v !== undefined) def.default = v;
    }
    out.push(def);
  });
  return out;
}

function validateTriggers(raw: unknown, params: ParamDef[], ctx: ResolveCtx, errors: string[]): TriggerDef[] {
  if (!Array.isArray(raw) || raw.length === 0) { errors.push('triggers: at least one trigger (schedule, manual or event)'); return []; }
  const out: TriggerDef[] = [];
  raw.forEach((t, i) => {
    const w = `triggers[${i}]`;
    if (!t || typeof t !== 'object') { errors.push(`${w}: must be an object`); return; }
    const o = t as Record<string, unknown>;
    if ('event' in o) {
      const ev = (o.event ?? {}) as Record<string, unknown>;
      if (!EVENTS.includes(ev.on as never)) { errors.push(`${w}.event.on: one of ${EVENTS.join(', ')}`); return; }
      const trig: { on: (typeof EVENTS)[number]; workspace?: string; tag?: string; debounce?: string } = { on: ev.on as (typeof EVENTS)[number] };
      if (ev.workspace !== undefined) {
        const id = typeof ev.workspace === 'string' ? ctx.workspace(ev.workspace) : null;
        if (!id) { errors.push(`${w}.event.workspace: ${refusalOf(ctx, ev.workspace) ?? `unknown workspace "${String(ev.workspace)}"`}`); return; }
        trig.workspace = id;
      }
      if (ev.tag !== undefined) {
        if (ev.on !== 'todo.created') { errors.push(`${w}.event.tag: only todo.created events have tags`); return; }
        const t = typeof ev.tag === 'string' ? normalizeTag(ev.tag) : null;
        if (!t) { errors.push(`${w}.event.tag: a tag like "ops"`); return; }
        trig.tag = t;
      }
      if (ev.debounce !== undefined) {
        const ms = parseDuration(ev.debounce);
        if (ms === null || ms > 3_600_000) { errors.push(`${w}.event.debounce: a duration up to 1h, like "2m"`); return; }
        trig.debounce = String(ev.debounce).trim();
      }
      out.push({ event: trig });
      return;
    }
    if ('schedule' in o) {
      const s = (o.schedule ?? {}) as Record<string, unknown>;
      if (typeof s.cron !== 'string') { errors.push(`${w}.schedule.cron: required, e.g. "*/30 8-18 * * 1-5"`); return; }
      try { parseCron(s.cron); } catch (e) { errors.push(`${w}.schedule.cron: ${(e as CronError).message}`); return; }
      if (s.tz !== undefined && (typeof s.tz !== 'string' || !isValidTimeZone(s.tz))) { errors.push(`${w}.schedule.tz: unknown time zone`); return; }
      const trig: TriggerDef = { schedule: { cron: s.cron.trim(), ...(typeof s.tz === 'string' ? { tz: s.tz } : {}) } };
      if (s.args !== undefined) {
        const r = validateArgs(params, s.args as Record<string, unknown>);
        if (!r.ok) r.errors.forEach((e) => errors.push(`${w}.schedule.args: ${e}`));
        else (trig as { schedule: { args?: Record<string, ParamValue> } }).schedule.args = r.value;
      } else {
        const missing = params.filter((p) => p.required && p.default === undefined).map((p) => p.name);
        if (missing.length) errors.push(`${w}.schedule.args: required param${missing.length > 1 ? 's' : ''} ${missing.join(', ')} need${missing.length > 1 ? '' : 's'} a value`);
      }
      out.push(trig);
      return;
    }
    if ('manual' in o) {
      const m = (o.manual ?? {}) as Record<string, unknown>;
      const allow: string[] = [];
      if (m.allowFrom !== undefined) {
        if (!Array.isArray(m.allowFrom)) errors.push(`${w}.manual.allowFrom: must be a list of workspaces`);
        else for (const a of m.allowFrom) {
          const id = typeof a === 'string' ? ctx.workspace(a) : null;
          if (!id) errors.push(`${w}.manual.allowFrom: ${refusalOf(ctx, a) ?? `unknown workspace "${String(a)}"`}`);
          else allow.push(id);
        }
      }
      out.push({ manual: allow.length ? { allowFrom: allow } : {} });
      return;
    }
    errors.push(`${w}: must be a schedule, manual or event trigger`);
  });
  return out;
}

export const SCRIPT_PATH_RE = /^\/opt(\/[A-Za-z0-9._-]+)+$/;
export const LOADOUT_REF_RE = /^[a-z0-9][a-z0-9-]{0,62}@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
export const LOADOUT_FILE_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const dotSegment = (p: string): boolean => p.split('/').some((x) => x === '.' || x === '..');

function validateScript(raw: unknown, w: string, ctx: ResolveCtx, errors: string[]): ScriptStepDef['script'] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { errors.push(`${w}.script: a mapping with run: <script>`); return null; }
  const o = raw as Record<string, unknown>;
  const forms = (['run', 'path', 'loadout'] as const).filter((k) => o[k] !== undefined);
  if (forms.length > 1) { errors.push(`${w}.script: only one of run, path and loadout`); return null; }
  if (forms.length === 0 && ctx.remote) { errors.push(`${w}.script: path: /opt/…, loadout: <id>@<version> with file:, or run: <script>`); return null; }
  if (o.file !== undefined && o.loadout === undefined) { errors.push(`${w}.script.file: only with loadout:`); return null; }
  let out: ScriptStepDef['script'];
  if (o.path !== undefined || o.loadout !== undefined) {
    const form = o.path !== undefined ? 'path' : 'loadout';
    if (!ctx.remote) { errors.push(`${w}.script.${form}: only in a remote host's config`); return null; }
    if (form === 'path') {
      if (typeof o.path !== 'string' || o.path.length > 200 || !SCRIPT_PATH_RE.test(o.path) || dotSegment(o.path)) { errors.push(`${w}.script.path: an absolute path under /opt/, like /opt/fleet-agent/bin/sync.sh`); return null; }
      out = { path: o.path };
    } else {
      if (typeof o.loadout !== 'string' || !LOADOUT_REF_RE.test(o.loadout)) { errors.push(`${w}.script.loadout: <id>@<version>, like git-sync@1.0.0`); return null; }
      if (typeof o.file !== 'string' || o.file.length > 200 || !LOADOUT_FILE_RE.test(o.file) || dotSegment(o.file)) { errors.push(`${w}.script.file: a path inside the loadout, like automations/git-sync/fleet-git-sync.sh`); return null; }
      out = { loadout: o.loadout, file: o.file };
    }
  } else {
    if (typeof o.run !== 'string' || !o.run.trim()) { errors.push(`${w}.script.run: the script text is required`); return null; }
    if (scriptBytes(o.run) > MAX_SCRIPT_BYTES) { errors.push(`${w}.script.run: longer than ${MAX_SCRIPT_BYTES} bytes`); return null; }
    out = { run: o.run };
  }
  if (o.runIn !== undefined && o.runIn !== 'automations') {
    if (o.runIn === 'host') out.runIn = 'host';
    else {
      const id = typeof o.runIn === 'string' ? ctx.workspace(o.runIn) : null;
      if (!id) { errors.push(`${w}.script.runIn: ${refusalOf(ctx, o.runIn) ?? `host, or a container workspace name (unknown "${String(o.runIn)}")`}`); return null; }
      out.runIn = id;
    }
  }
  // On a remote host ctx.check refuses runIn: host, so there is no shell to resolve.
  const hostShell = !(ctx.remote && out.runIn === 'host');
  if (hostShell && o.shell !== undefined) {
    if (out.runIn !== 'host') { errors.push(`${w}.script.shell: only for runIn: host (containers use bash)`); return null; }
    const sh = String(o.shell);
    if (!(['bash', 'sh', 'zsh', 'pwsh', 'powershell'].includes(sh) || (sh.startsWith('wsl:') && DISTRO_RE.test(sh.slice(4))))) {
      errors.push(`${w}.script.shell: bash, sh, zsh, pwsh, powershell or wsl:<distro>`);
      return null;
    }
    if (ctx.hostShells && !ctx.hostShells.includes(sh)) {
      errors.push(`${w}.script.shell: ${sh} isn't available on this computer (available: ${ctx.hostShells.join(', ')})`);
      return null;
    }
    out.shell = sh as ScriptShell;
  } else if (hostShell && out.runIn === 'host') {
    // One shell on this computer → use it; several → the step must pick.
    if (ctx.hostShells?.length === 1) out.shell = ctx.hostShells[0] as ScriptShell;
    else {
      errors.push(`${w}.script.shell: pick the shell to run this on${ctx.hostShells?.length ? `: ${ctx.hostShells.join(', ')}` : ' (bash, sh, zsh, pwsh, powershell or wsl:<distro>)'}`);
      return null;
    }
  }
  if (o.secrets !== undefined) {
    if (!Array.isArray(o.secrets) || o.secrets.length > 20 || !o.secrets.every((k) => typeof k === 'string' && SECRET_RE.test(k) && !RESERVED_ENV.test(k))) {
      errors.push(`${w}.script.secrets: a list of vault key names like WEBEX_TOKEN (not FLEET_*/ARG_* or PATH, HOME, …)`);
      return null;
    }
    if (o.secrets.length) out.secrets = [...new Set(o.secrets as string[])];
  }
  if (o.ensureRunning === true) {
    if (out.runIn === 'host') { errors.push(`${w}.script.ensureRunning: not for host steps`); return null; }
    out.ensureRunning = true;
  }
  if (o.timeout !== undefined) {
    const ms = parseDuration(o.timeout);
    if (ms === null || ms < 5_000 || ms > 2 * 3_600_000) { errors.push(`${w}.script.timeout: a duration between 5s and 2h, like "2m"`); return null; }
    out.timeout = String(o.timeout).trim();
  }
  return out;
}

function validateSteps(raw: unknown, params: ParamDef[], ctx: ResolveCtx, errors: string[]): StepDef[] {
  if (!Array.isArray(raw) || raw.length === 0) { errors.push('steps: at least one step'); return []; }
  if (raw.length > 10) errors.push('steps: at most 10 steps');
  const out: StepDef[] = [];
  raw.forEach((s, i) => {
    const w = `steps[${i}]`;
    if (!s || typeof s !== 'object') { errors.push(`${w}: must be an object`); return; }
    const o = s as Record<string, unknown>;
    if (typeof o.id !== 'string' || !STEP_RE.test(o.id)) { errors.push(`${w}.id: lowercase id like "triage"`); return; }
    if (out.some((x) => x.id === o.id)) errors.push(`${w}.id: duplicate "${o.id}"`);
    if ('script' in o) {
      const st = validateScript(o.script, w, ctx, errors);
      if (st) out.push({ id: o.id, script: st });
      return;
    }
    if (!('prompt' in o)) { errors.push(`${w}: must be a prompt or script step`); return; }
    const p = (o.prompt ?? {}) as Record<string, unknown>;
    if (p.workspace === '$self') { errors.push(`${w}.prompt.workspace: $self only works in automations shipped in a loadout (it means the workspace the loadout is installed into)`); return; }
    const ws = typeof p.workspace === 'string' ? ctx.workspace(p.workspace) : null;
    if (!ws) { errors.push(`${w}.prompt.workspace: ${refusalOf(ctx, p.workspace) ?? `unknown workspace "${String(p.workspace ?? '')}"`}`); return; }
    const mode = p.mode ?? 'live';
    if (mode !== 'live' && mode !== 'fresh') { errors.push(`${w}.prompt.mode: live or fresh`); return; }
    let allowedTools: string[] | undefined;
    if (p.allowedTools !== undefined) {
      if (mode !== 'fresh') { errors.push(`${w}.prompt.allowedTools: only for fresh sessions`); return; }
      if (!Array.isArray(p.allowedTools) || p.allowedTools.length > 30) {
        errors.push(`${w}.prompt.allowedTools: a list of tool names like "Bash(git log:*)" or "Read"`);
        return;
      }
      const bad = p.allowedTools.findIndex((t) => typeof t !== 'string' || !TOOL_RE.test(t));
      if (bad >= 0) {
        const t: unknown = p.allowedTools[bad];
        const shown = typeof t === 'string' ? JSON.stringify(t.slice(0, 120)) : 'a non-string';
        errors.push(`${w}.prompt.allowedTools[${bad}]: ${shown} is not a tool rule like "Bash(git log:*)" or "Read" (letters, digits, spaces and _*:.()/- only; for a name with [ or ], use a glob)`);
        return;
      }
      allowedTools = p.allowedTools as string[];
    }
    if (typeof p.message !== 'string' || !p.message.trim()) { errors.push(`${w}.prompt.message: required`); return; }
    if (p.message.length > 8000) errors.push(`${w}.prompt.message: longer than 8000 characters`);
    for (const m of p.message.matchAll(PLACEHOLDER_RE)) {
      const [whole, ns, key, rest] = m;
      if (ns === 'args' && !params.some((x) => x.name === key)) errors.push(`${w}.prompt.message: ${whole} names no declared param`);
      else if (ns === 'trigger' && !['kind', 'workspace', 'todo'].includes(key ?? '')) errors.push(`${w}.prompt.message: ${whole}: use {{trigger.kind}}, {{trigger.workspace}} or {{trigger.todo}}`);
      else if (ns === 'run' && key !== 'id') errors.push(`${w}.prompt.message: ${whole}: only {{run.id}} is available`);
      else if (ns === 'steps' && (rest !== '.stdout' || !out.some((x) => x.id === key && 'script' in x))) errors.push(`${w}.prompt.message: ${whole}: use {{steps.<id>.stdout}} naming an earlier script step`);
      else if (!['args', 'trigger', 'run', 'steps'].includes(ns)) errors.push(`${w}.prompt.message: unknown placeholder ${whole}`);
    }
    let timeout: string | undefined;
    if (p.timeout !== undefined) {
      const ms = parseDuration(p.timeout);
      if (ms === null || ms < 10_000 || ms > 2 * 3_600_000) errors.push(`${w}.prompt.timeout: a duration between 10s and 2h, like "10m"`);
      else timeout = String(p.timeout).trim();
    }
    out.push({
      id: o.id,
      prompt: {
        workspace: ws, mode, message: p.message,
        ...(allowedTools ? { allowedTools } : {}),
        ...(p.wait === true ? { wait: true } : {}),
        ...(p.ensureRunning === true ? { ensureRunning: true } : {}),
        ...(timeout ? { timeout } : {})
      }
    });
  });
  return out;
}

export function validateDefinition(raw: unknown, ctx: ResolveCtx): Validation<AutomationDef> {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, errors: ['the definition must be a YAML mapping'] };
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== 'string' || !NAME_RE.test(o.name)) errors.push('name: lowercase letters, digits and dashes, e.g. "webex-triage"');
  if (o.secrets !== undefined && !(Array.isArray(o.secrets) && o.secrets.length === 0)) errors.push('secrets: declare them on the script step that needs them (script.secrets)');
  if (o.concurrency !== undefined && o.concurrency !== 'skip' && o.concurrency !== 'queue') errors.push('concurrency: skip or queue');
  if (o.timeout !== undefined) {
    const ms = parseDuration(o.timeout);
    if (ms === null || ms < 60_000 || ms > 6 * 3_600_000) errors.push('timeout: a duration between 1m and 6h, like "30m"');
  }
  const params = validateParams(o.params, errors);
  const triggers = validateTriggers(o.triggers, params, ctx, errors);
  const steps = validateSteps(o.steps, params, ctx, errors);
  const reschedule = validateReschedule(o.reschedule, errors);
  if (errors.length) return { ok: false, errors };
  const def: AutomationDef = {
    name: o.name as string,
    ...(typeof o.description === 'string' && o.description.trim() ? { description: o.description.trim().slice(0, 300) } : {}),
    ...(Array.isArray(o.tags) ? { tags: normalizeTags(o.tags) } : {}),
    triggers,
    concurrency: o.concurrency === 'queue' ? 'queue' : 'skip',
    ...(typeof o.timeout === 'string' ? { timeout: o.timeout.trim() } : {}),
    ...(params.length ? { params } : {}),
    ...(reschedule ? { reschedule } : {}),
    steps
  };
  const refused = ctx.check?.(def) ?? [];
  return refused.length ? { ok: false, errors: refused } : { ok: true, value: def };
}

/** Validate run arguments: types, enums, required, unknown names; fills defaults.
 *  `coerce` turns form strings into numbers/booleans (the Run-now modal). */
export function validateArgs(params: ParamDef[] | undefined, raw: Record<string, unknown> | undefined, coerce = false): Validation<Record<string, ParamValue>> {
  const errors: string[] = [];
  const out: Record<string, ParamValue> = {};
  const ps = params ?? [];
  const given = raw && typeof raw === 'object' ? raw : {};
  for (const k of Object.keys(given)) if (!ps.some((p) => p.name === k)) errors.push(`${k}: no such param`);
  for (const p of ps) {
    let v = given[p.name];
    if (v === undefined || v === '') {
      if (p.default !== undefined) out[p.name] = p.default;
      else if (p.required) errors.push(`${p.name}: required`);
      continue;
    }
    if (coerce && typeof v === 'string') {
      if (p.type === 'number' && v.trim() !== '' && Number.isFinite(Number(v))) v = Number(v);
      if (p.type === 'boolean' && (v === 'true' || v === 'false')) v = v === 'true';
    }
    const ok = checkParamValue(p, v, p.name, errors);
    if (ok !== undefined) out[p.name] = ok;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

export const STARTER_YAML = `name: morning-error-check
description: Ask a workspace to check overnight errors and post todos for anything that needs me.
tags: [ops]
triggers:
  - schedule: { cron: "0 8 * * 1-5" }
  - manual: {}
params:
  - { name: since, type: string, default: "12h", description: How far back to look }
steps:
  - id: check
    prompt:
      workspace: REPLACE-WITH-WORKSPACE-NAME
      mode: live
      message: |
        Check the service logs from the last {{args.since}} for new errors.
        Post a todo (with a dedupe key per error) for anything that needs me.
`;

/** Workspaces an automation's steps act in: prompt targets and script `runIn` workspaces (not the host or the default automations workspace). */
export function stepWorkspaces(def: AutomationDef): string[] {
  return [...new Set(def.steps.flatMap((s) => ('prompt' in s ? [s.prompt.workspace] : s.script.runIn && s.script.runIn !== 'host' ? [s.script.runIn] : [])))];
}
