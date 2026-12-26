import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// electron-builder packs only `dependencies` and their `dependencies`; a package
// npm installed solely to satisfy a peer dependency is left out of app.asar.
describe('packaged dependencies', () => {
  it('has no runtime package reachable only as a peer dependency', () => {
    const lock = JSON.parse(readFileSync(join(process.cwd(), 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { peer?: boolean; dev?: boolean }>;
    };
    const peerOnly = Object.entries(lock.packages)
      .filter(([path, p]) => path !== '' && p.peer === true && p.dev !== true)
      .map(([path]) => path.replace(/^.*node_modules\//, ''));
    expect(peerOnly, 'add these to package.json "dependencies"').toEqual([]);
  });
});
