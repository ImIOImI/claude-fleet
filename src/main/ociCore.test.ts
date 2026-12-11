// Unit tests for the pure loadout-library-v2 OCI core: ref parsing, layer-path
// safety, index parsing, version compare, and catalog assembly. No electron,
// no network, no fs. Networked/electron-wired behaviors are tested in their
// own files: ociClient.test.ts, loadoutSources.test.ts, loadoutInstall.test.ts.

import { describe, expect, it } from 'vitest';
import {
  parseImageRef,
  loadoutRefFromSource,
  safeLayerPath,
  parseIndex,
  compareVersions,
  isUpdateAvailable,
  assembleCatalog,
  updatesByWorkspace,
  toggleFavorite,
  SUPPORTED_REGISTRY,
  RegistryAuthError,
  realmMayReceiveCredential,
  assertTokenShape,
  isTokenShaped,
  MAX_TOKEN_LENGTH
} from './ociCore.js';

describe('parseImageRef', () => {
  it('parses registry, repository and explicit tag', () => {
    expect(parseImageRef('ghcr.io/imioimi/claude-fleet-loadouts/spec-driven:1.0.0')).toEqual({
      registry: 'ghcr.io',
      repository: 'imioimi/claude-fleet-loadouts/spec-driven',
      tag: '1.0.0'
    });
  });
  it('defaults the tag to latest', () => {
    expect(parseImageRef('ghcr.io/owner/repo/name').tag).toBe('latest');
  });
  it('strips an oci:// scheme', () => {
    expect(parseImageRef('oci://ghcr.io/o/r').repository).toBe('o/r');
  });
  it('rejects a non-GHCR registry in v1', () => {
    expect(() => parseImageRef('docker.io/library/alpine')).toThrow(/unsupported registry/);
    expect(SUPPORTED_REGISTRY).toBe('ghcr.io');
  });
  it('rejects a bare name with no registry', () => {
    expect(() => parseImageRef('spec-driven')).toThrow(/invalid image reference/);
  });
});

describe('loadoutRefFromSource', () => {
  it('joins base + id + version', () => {
    expect(loadoutRefFromSource('ghcr.io/o/claude-fleet-loadouts', 'spec-driven', '1.2.0')).toBe(
      'ghcr.io/o/claude-fleet-loadouts/spec-driven:1.2.0'
    );
  });
  it('defaults to :latest and trims a trailing slash on the base', () => {
    expect(loadoutRefFromSource('ghcr.io/o/loadouts/', 'x')).toBe('ghcr.io/o/loadouts/x:latest');
  });
  it('rejects an id with path separators', () => {
    expect(() => loadoutRefFromSource('ghcr.io/o/l', '../evil')).toThrow(/invalid loadout id/);
  });
});

describe('safeLayerPath (security-critical)', () => {
  const dest = '/tmp/loadouts/spec-driven';
  it('resolves a normal relative title under the destination', () => {
    expect(safeLayerPath(dest, 'skills/foo/SKILL.md')).toBe('/tmp/loadouts/spec-driven/skills/foo/SKILL.md');
    expect(safeLayerPath(dest, 'loadout.md')).toBe('/tmp/loadouts/spec-driven/loadout.md');
  });
  it('rejects parent-traversal titles', () => {
    expect(() => safeLayerPath(dest, '../../etc/passwd')).toThrow(/unsafe layer path/);
    expect(() => safeLayerPath(dest, 'skills/../../escape')).toThrow(/unsafe layer path/);
  });
  it('rejects absolute titles', () => {
    expect(() => safeLayerPath(dest, '/etc/passwd')).toThrow(/unsafe layer path/);
  });
});

describe('parseIndex', () => {
  it('parses + normalizes a valid index (string or object)', () => {
    const json = JSON.stringify([
      { id: 'spec-driven', title: 'Spec Driven', description: 'd', tags: ['workflow'], version: '1.1.0' },
      { id: 'bare', version: '0.1.0' }
    ]);
    const out = parseIndex(json);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ id: 'spec-driven', title: 'Spec Driven', description: 'd', tags: ['workflow'], version: '1.1.0' });
    expect(out[1]).toEqual({ id: 'bare', title: 'bare', description: '', tags: [], version: '0.1.0' });
  });
  it('accepts a {loadouts:[...]} envelope', () => {
    expect(parseIndex({ loadouts: [{ id: 'x', version: '1.0.0' }] })).toHaveLength(1);
  });
  it('throws on a non-array / missing id / missing version', () => {
    expect(() => parseIndex('{}')).toThrow(/not an array/);
    expect(() => parseIndex([{ version: '1.0.0' }])).toThrow(/missing id/);
    expect(() => parseIndex([{ id: 'x' }])).toThrow(/missing version/);
  });
});

describe('compareVersions / isUpdateAvailable', () => {
  it('orders dotted numeric versions', () => {
    expect(compareVersions('1.2.0', '1.1.9')).toBe(1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.3.0', '1.0.0')).toBe(-1);
    expect(compareVersions('2.0', '2.0.0')).toBe(0);
  });
  it('ignores a prerelease suffix in v1', () => {
    expect(compareVersions('1.2.0-rc1', '1.2.0')).toBe(0);
  });
  it('flags an update only when remote is strictly newer', () => {
    expect(isUpdateAvailable('1.0.0', '1.1.0')).toBe(true);
    expect(isUpdateAvailable('1.1.0', '1.1.0')).toBe(false);
    expect(isUpdateAvailable('1.2.0', '1.1.0')).toBe(false);
    expect(isUpdateAvailable(undefined, '1.0.0')).toBe(false);
  });
});

describe('updatesByWorkspace', () => {
  const r = (id: string, version: string) => ({ id, title: id, description: '', tags: [], version });
  it('lists installed loadouts whose newest remote version (across sources) is newer, per workspace', () => {
    const remote = [
      { source: 'a', loadouts: [r('cpr', '2.4.0'), r('git-sync', '1.0.0')] },
      { source: 'b', loadouts: [r('cpr', '2.5.0')] }
    ];
    expect(
      updatesByWorkspace(
        [
          { id: 'work', installed: [{ id: 'cpr', version: '2.0.0' }, { id: 'git-sync', version: '1.0.0' }] },
          { id: 'current', installed: [{ id: 'cpr', version: '2.5.0' }] },
          { id: 'unversioned', installed: [{ id: 'cpr' }, { id: 'local-only', version: '0.1.0' }] }
        ],
        remote
      )
    ).toEqual({ work: ['cpr'] });
  });
});

describe('assembleCatalog', () => {
  const remote = [
    {
      source: 'ghcr.io/imioimi/claude-fleet-loadouts',
      loadouts: [
        { id: 'spec-driven', title: 'Spec Driven', description: 'r', tags: ['workflow'], version: '1.1.0' },
        { id: 'oci-loadout-repo', title: 'OCI repo', description: 'r', tags: ['ci'], version: '1.0.0' }
      ]
    }
  ];

  it('merges local + remote by id, deduped and sorted', () => {
    const cat = assembleCatalog({
      local: [{ id: 'spec-driven', title: 'Spec Driven', description: 'local', tags: ['workflow'], version: '1.0.0' }],
      remote
    });
    expect(cat.map((e) => e.id)).toEqual(['oci-loadout-repo', 'spec-driven']);
    const spec = cat.find((e) => e.id === 'spec-driven')!;
    expect(spec.present).toBe(true);
    expect(spec.sources).toEqual(['ghcr.io/imioimi/claude-fleet-loadouts']);
    expect(spec.remoteVersion).toBe('1.1.0');
  });

  it('flags updateAvailable when the remote version beats the installed/present one', () => {
    const cat = assembleCatalog({
      local: [{ id: 'spec-driven', title: 'S', description: '', tags: [], version: '1.0.0' }],
      remote,
      installed: [{ id: 'spec-driven', version: '1.0.0' }]
    });
    expect(cat.find((e) => e.id === 'spec-driven')!.updateAvailable).toBe(true);
    // remote-only entry, not installed → no false update
    expect(cat.find((e) => e.id === 'oci-loadout-repo')!.updateAvailable).toBe(false);
  });

  it('marks installed + favorited state', () => {
    const cat = assembleCatalog({
      local: [{ id: 'spec-driven', title: 'S', description: '', tags: [], version: '1.1.0' }],
      remote,
      installed: [{ id: 'spec-driven', version: '1.1.0' }],
      favorites: ['spec-driven']
    });
    const spec = cat.find((e) => e.id === 'spec-driven')!;
    expect(spec.installed).toBe(true);
    expect(spec.favorited).toBe(true);
    expect(spec.updateAvailable).toBe(false);
  });

  it('represents a remote-only loadout the user has not pulled yet', () => {
    const cat = assembleCatalog({ local: [], remote });
    const e = cat.find((x) => x.id === 'oci-loadout-repo')!;
    expect(e.present).toBe(false);
    expect(e.installed).toBe(false);
    expect(e.version).toBe('1.0.0');
  });
});

// ── Networked layer (ociClient.ts) — covered by src/main/ociClient.test.ts ───

describe('toggleFavorite', () => {
  it('adds an id (idempotent) and removes it, de-duplicating', () => {
    expect(toggleFavorite([], 'a', true)).toEqual(['a']);
    expect(toggleFavorite(['a'], 'a', true)).toEqual(['a']); // idempotent add
    expect(toggleFavorite(['a', 'b'], 'a', false)).toEqual(['b']);
    expect(toggleFavorite(['a'], 'z', false)).toEqual(['a']); // remove absent = no-op
  });

  it('preserves existing order and appends new ids', () => {
    expect(toggleFavorite(['b', 'a'], 'c', true)).toEqual(['b', 'a', 'c']);
  });
});

describe('realmMayReceiveCredential (#444)', () => {
  it('allows an https realm on the registry host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io/token')).toBe(true);
  });
  it('allows a known cross-host pairing', () => {
    expect(realmMayReceiveCredential('registry-1.docker.io', 'https://auth.docker.io/token')).toBe(true);
  });
  it('refuses a realm on a different host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://evil.example/token')).toBe(false);
  });
  it('refuses a lookalike host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io.evil.example/token')).toBe(false);
  });
  it('refuses plain http even on the registry host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'http://ghcr.io/token')).toBe(false);
  });
  it('refuses an unparseable realm', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'not a url')).toBe(false);
  });
});

describe('RegistryAuthError (#444)', () => {
  it('carries kind + status and a token-free message', () => {
    const a = new RegistryAuthError('needs-credential', 401);
    expect(a).toBeInstanceOf(Error);
    expect(a).toMatchObject({ name: 'RegistryAuthError', kind: 'needs-credential', status: 401 });
    expect(a.message).toBe('registry requires a credential (HTTP 401)');
    expect(new RegistryAuthError('credential-rejected', 403).message).toBe('credential rejected (HTTP 403)');
  });

  it('a malformed credential carries no HTTP status in its message (#444 final review M2)', () => {
    const a = new RegistryAuthError('malformed', 0);
    expect(a).toMatchObject({ name: 'RegistryAuthError', kind: 'malformed' });
    expect(a.message).toBe('credential is malformed');
    expect(a.message).not.toMatch(/HTTP/);
  });
});

// ── Security review follow-up (#444) ────────────────────────────────────────

describe('realmMayReceiveCredential — host-pin hardening (security review)', () => {
  it('refuses a non-default port on the registry host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io:8443/token')).toBe(false);
  });
  it('refuses userinfo smuggling the registry host as a username (actual host is after the @)', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io@evil.com/token')).toBe(false);
  });
  it('refuses a similarly-named but distinct host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://evilghcr.io/token')).toBe(false);
  });
  it('refuses a subdomain lookalike', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io.evil.com/token')).toBe(false);
  });
  it('refuses a trailing-dot FQDN', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io./token')).toBe(false);
  });
  it('refuses plain http on the registry host', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'http://ghcr.io/token')).toBe(false);
  });
  it('allows a case-insensitive host match', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://GHCR.IO/token')).toBe(true);
  });
  it('allows the default https port written out explicitly', () => {
    expect(realmMayReceiveCredential('ghcr.io', 'https://ghcr.io:443/token')).toBe(true);
  });
});

describe('assertTokenShape (security review)', () => {
  it('accepts an ordinary token', () => {
    expect(() => assertTokenShape('ghp_abcDEF123')).not.toThrow();
  });
  it('rejects a token containing a newline, naming no part of the token', () => {
    const bad = 'ghp_SECRET\nX-Injected: 1';
    let caught: unknown;
    try {
      assertTokenShape(bad);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RegistryAuthError);
    expect((caught as RegistryAuthError).kind).toBe('malformed'); // #444 final review M2: not a fake HTTP status
    expect((caught as Error).message).not.toContain('ghp_SECRET');
    expect((caught as Error).message).not.toContain(bad);
  });
  it('rejects a token containing a carriage return', () => {
    expect(() => assertTokenShape('ghp_good\rtail')).toThrow(RegistryAuthError);
  });
  it('rejects a token containing a NUL byte', () => {
    expect(() => assertTokenShape('ghp_good\u0000tail')).toThrow(RegistryAuthError);
  });
  it('rejects a token containing a character outside \\x21-\\x7e (space, unicode)', () => {
    expect(() => assertTokenShape('ghp good')).toThrow(RegistryAuthError);
    expect(() => assertTokenShape('ghp_tøken')).toThrow(RegistryAuthError);
  });
});


describe('isTokenShaped (#444 security review)', () => {
  it('accepts header-safe tokens up to the length cap', () => {
    expect(MAX_TOKEN_LENGTH).toBe(4096);
    expect(isTokenShaped('ghp_abcDEF123')).toBe(true);
    expect(isTokenShaped('x'.repeat(4096))).toBe(true);
  });
  it('rejects empty, oversize, non-string and non-header-safe tokens', () => {
    expect(isTokenShaped('')).toBe(false);
    expect(isTokenShaped('x'.repeat(4097))).toBe(false);
    expect(isTokenShaped('a b')).toBe(false);
    expect(isTokenShaped('a\nb')).toBe(false);
    expect(isTokenShaped(['ghp_x'] as unknown as string)).toBe(false);
  });
  it('assertTokenShape enforces the same cap', () => {
    expect(() => assertTokenShape('x'.repeat(4097))).toThrow(RegistryAuthError);
  });
});
