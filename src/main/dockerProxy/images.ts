// Image ids a workspace built or pulled through its Docker proxy (D222):
// `<userData>/state/<id>/docker/images.json`, outside every container mount.

import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { writeFileAtomic } from '../atomicWrite.js';

export type ImageSource = 'build' | 'pull';
export interface OwnedImage {
  id: string;
  source: ImageSource;
}

const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

export class ImageStore {
  private cache: OwnedImage[] | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly file: string) {}

  async list(): Promise<OwnedImage[]> {
    if (this.cache) return this.cache;
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8')) as { images?: unknown };
      const images = Array.isArray(parsed.images) ? parsed.images : [];
      this.cache = images.filter(
        (i): i is OwnedImage => typeof i?.id === 'string' && IMAGE_ID.test(i.id) && (i.source === 'build' || i.source === 'pull')
      );
    } catch {
      this.cache = [];
    }
    return this.cache;
  }

  async has(id: string): Promise<boolean> {
    return (await this.list()).some((i) => i.id === id);
  }

  /** A build wins over a pull of the same id: it decides delete-time cleanup. */
  add(id: string, source: ImageSource): Promise<void> {
    if (!IMAGE_ID.test(id)) return Promise.resolve();
    return this.serial(async () => {
      const cur = await this.list();
      const prev = cur.find((i) => i.id === id);
      if (prev && (prev.source === 'build' || source === 'pull')) return;
      await this.write([...cur.filter((i) => i.id !== id), { id, source }]);
    });
  }

  remove(id: string): Promise<void> {
    return this.serial(async () => {
      const cur = await this.list();
      if (cur.some((i) => i.id === id)) await this.write(cur.filter((i) => i.id !== id));
    });
  }

  private async write(images: OwnedImage[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify({ images }));
    this.cache = images;
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

/** `sha256:` image ids announced in a build's JSON progress stream (`aux.ID`). */
export function builtImageIds(chunk: string): string[] {
  return [...chunk.matchAll(/"aux"\s*:\s*\{[^}]*"ID"\s*:\s*"(sha256:[0-9a-f]{64})"/g)].map((m) => m[1]);
}
