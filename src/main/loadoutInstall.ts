// Pull-if-needed install (loadout-library-v2 Phase 2). There is no standalone
// "download" state: installing a loadout downloads its artifact first if it is
// absent (or a different version than what's recorded), then runs the existing
// installLoadout. A collision with a LOCALLY-AUTHORED loadout (present on disk
// but with no download provenance) is confirm-before-overwrite, never silent.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { loadoutDir } from './paths.js';
import { installLoadout } from './loadouts.js';
import type { ScriptResult } from './loadoutCore.js';
import { download, provenanceFor } from './loadoutSources.js';

async function presentLocally(id: string): Promise<boolean> {
  try {
    await stat(join(loadoutDir(id), 'loadout.md'));
    return true;
  } catch {
    return false;
  }
}

export async function ensureAndInstall(
  workspaceId: string,
  id: string,
  opts: { source?: string; version?: string; force?: boolean; automations?: string[]; allowHost?: boolean; adopt?: string[] } = {}
): Promise<
  { status: 'installed'; conflicts: string[]; scripts: ScriptResult[] } | { status: 'needs-confirm'; reason: string }
> {
  const present = await presentLocally(id);
  const prov = await provenanceFor(id);

  if (present && !prov && opts.source && !opts.force) {
    // On disk but never downloaded by us ⇒ locally authored. Don't clobber.
    return { status: 'needs-confirm', reason: `"${id}" already exists as a local loadout` };
  }

  // A forced reinstall without a source re-pulls from where it was downloaded.
  const source = opts.source ?? (opts.force ? prov?.source : undefined);
  // Download when: absent, forced, OR a remote install of a different version than recorded.
  const needsPull =
    !!source && (!present || opts.force || (prov?.version !== undefined && opts.version !== undefined && prov.version !== opts.version));
  if (needsPull && source) {
    await download(source, id, opts.version);
  } else if (!present) {
    throw new Error(`"${id}" isn't in the local library yet; install it from one of its sources`);
  }

  const r = await installLoadout(workspaceId, id, { automations: opts.automations, allowHost: opts.allowHost, adopt: opts.adopt });
  return { status: 'installed', conflicts: r.installed.conflicts ?? [], scripts: r.scripts };
}
