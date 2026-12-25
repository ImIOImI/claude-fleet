import { describe, expect, it } from 'vitest';
import { parseArgs, shotName } from './ui-shot.mjs';

describe('parseArgs', () => {
  it('defaults size to 1440x900', () => {
    expect(parseArgs(['--out', '/tmp/s'])).toEqual({
      out: '/tmp/s',
      script: undefined,
      size: { width: 1440, height: 900 }
    });
  });

  it('accepts space and = forms', () => {
    expect(parseArgs(['--out=/o', '--script', 'a.mjs', '--size=800x600'])).toEqual({
      out: '/o',
      script: 'a.mjs',
      size: { width: 800, height: 600 }
    });
  });

  it('requires --out', () => {
    expect(() => parseArgs(['--size', '800x600'])).toThrow('--out is required');
  });

  it('rejects malformed sizes', () => {
    for (const s of ['800', '800x', 'x600', '0x600', '800X600', '-1x2']) {
      expect(() => parseArgs(['--out', 'o', '--size', s])).toThrow('--size must be WxH');
    }
  });

  it('rejects a flag missing its value', () => {
    expect(() => parseArgs(['--out'])).toThrow('--out needs a value');
    expect(() => parseArgs(['--out='])).toThrow('--out needs a value');
  });

  it('rejects unknown arguments', () => {
    expect(() => parseArgs(['--out', 'o', 'stray'])).toThrow('unknown argument: stray');
  });
});

describe('shotName', () => {
  it('appends .png once', () => {
    expect(shotName('modal')).toBe('modal.png');
    expect(shotName('modal.png')).toBe('modal.png');
  });

  it('rejects path separators', () => {
    expect(() => shotName('../x')).toThrow();
    expect(() => shotName('a/b')).toThrow();
  });
});
