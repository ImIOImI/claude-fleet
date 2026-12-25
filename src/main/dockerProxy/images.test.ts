import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ImageStore, builtImageIds } from './images';

const A = `sha256:${'a'.repeat(64)}`;
const B = `sha256:${'b'.repeat(64)}`;
const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), 'imgs-'));
  dirs.push(d);
  return join(d, 'docker', 'images.json');
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('ImageStore', () => {
  it('records ids, lets a build win over a pull, and persists', async () => {
    const file = fresh();
    const s = new ImageStore(file);
    await Promise.all([s.add(A, 'pull'), s.add(B, 'build'), s.add(A, 'build'), s.add(A, 'pull'), s.add('not-an-id', 'build')]);
    expect(await new ImageStore(file).list()).toEqual([{ id: B, source: 'build' }, { id: A, source: 'build' }]);
    await s.remove(B);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ images: [{ id: A, source: 'build' }] });
    expect(await s.has(A)).toBe(true);
    expect(await s.has(B)).toBe(false);
  });

  it('treats a missing or malformed file as empty and drops bad entries', async () => {
    expect(await new ImageStore(fresh()).list()).toEqual([]);
    const file = fresh();
    const s0 = new ImageStore(file);
    await s0.add(A, 'pull');
    writeFileSync(file, JSON.stringify({ images: [{ id: A, source: 'pull' }, { id: 'x', source: 'build' }, { id: B, source: 'stolen' }] }));
    expect(await new ImageStore(file).list()).toEqual([{ id: A, source: 'pull' }]);
  });
});

describe('builtImageIds', () => {
  it('finds classic and BuildKit aux ids', () => {
    expect(builtImageIds(`{"stream":"x"}\n{"aux":{"ID":"${A}"}}\n{"id":"moby.image.id","aux":{"ID":"${B}"}}`)).toEqual([A, B]);
    expect(builtImageIds('{"stream":"sha256:abc"}')).toEqual([]);
  });
});
