import { describe, expect, it, vi } from 'vitest';
import type { ILink } from '@xterm/xterm';
import { findTerminalLinks, multilineLinkProvider, type LinkTerminal } from './terminalLinks';

/**
 * A fake xterm buffer: `rows` are the cells; `wrapped[i]` marks row i as a soft-wrap continuation.
 * `lineWidth` > cols models lines left wider by a shrink with reflow off (#330).
 */
function fakeTerm(cols: number, rows: string[], wrapped: boolean[], lineWidth = cols): LinkTerminal {
  return {
    cols,
    buffer: {
      active: {
        length: rows.length,
        getLine: (i: number) => {
          if (i < 0 || i >= rows.length) return undefined;
          const cells = rows[i]!.padEnd(lineWidth, ' ');
          return {
            isWrapped: wrapped[i],
            translateToString: (trimRight = false, start = 0, end = cells.length) => {
              const s = cells.slice(start, end);
              return trimRight ? s.trimEnd() : s;
            }
          } as never;
        }
      }
    }
  };
}

function linksAt(term: LinkTerminal, row: number, onImage?: (p: string) => void): ILink[] {
  let out: ILink[] = [];
  multilineLinkProvider(term, () => onImage).provideLinks(row, (l) => (out = l ?? []));
  return out;
}

describe('multilineLinkProvider', () => {
  // The Windows CI case: 54 columns, the [image] line soft-wraps onto a second row.
  const rows = ['> ', '[image] C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\fleet-img', '-jHOiZc\\pixel.png (1KB)', '> '];
  const wrapped = [false, false, true, false];
  const path = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\fleet-img-jHOiZc\\pixel.png';

  it('a wrapped [image] line is one link over both rows, from either row', () => {
    const onImage = vi.fn();
    const term = fakeTerm(54, rows, wrapped);
    for (const row of [2, 3]) {
      const [link] = linksAt(term, row, onImage);
      expect(link?.range, `row ${row}`).toEqual({ start: { x: 1, y: 2 }, end: { x: 17, y: 3 } });
      expect(link?.text).toBe(path);
    }
    linksAt(term, 2, onImage)[0]!.activate({} as MouseEvent, path);
    expect(onImage).toHaveBeenCalledWith(path);
  });

  it('joins only the visible cells when lines are wider than the terminal (shrunk, no reflow)', () => {
    const onImage = vi.fn();
    const term = fakeTerm(54, rows, wrapped, 80);
    const [link] = linksAt(term, 2, onImage);
    expect(link?.text).toBe(path);
    expect(link?.range).toEqual({ start: { x: 1, y: 2 }, end: { x: 17, y: 3 } });
    const url = fakeTerm(20, ['see https://example.', 'com/a/b done'], [false, true], 80);
    expect(linksAt(url, 1)[0]?.text).toBe('https://example.com/a/b');
  });

  it('leaves [image] unlinked without a handler, and rows outside the line alone', () => {
    const term = fakeTerm(54, rows, wrapped);
    expect(linksAt(term, 2)).toEqual([]);
    expect(linksAt(term, 1, vi.fn())).toEqual([]);
    expect(linksAt(term, 4, vi.fn())).toEqual([]);
  });
});

describe('findTerminalLinks', () => {
  it('finds http(s) URLs without trailing punctuation', () => {
    expect(findTerminalLinks('see https://example.com/a?b=1, then')).toEqual([
      { kind: 'url', start: 4, end: 28, text: 'https://example.com/a?b=1' }
    ]);
  });

  it("finds Claude Code's [image] alt line; the link covers the marker and the path", () => {
    const line = '› [image] ~/fleet/local-wsl/nicole-belt-masters.png (1.7MB)';
    const [link] = findTerminalLinks(line);
    expect(link).toEqual({ kind: 'image', start: 2, end: 50, text: '~/fleet/local-wsl/nicole-belt-masters.png' });
    expect(line.slice(link!.start, link!.end + 1)).toBe('[image] ~/fleet/local-wsl/nicole-belt-masters.png');
  });

  it('keeps spaces and parentheses inside the path', () => {
    const [link] = findTerminalLinks('[image] /workspace/shots/my shot (2).png (512KB)');
    expect(link?.text).toBe('/workspace/shots/my shot (2).png');
  });

  it('accepts byte, KB, MB and GB sizes', () => {
    for (const size of ['812B', '4KB', '1.7MB', '2 GB', '3.2kB'])
      expect(findTerminalLinks(`[image] /tmp/a.png (${size})`)[0]?.text, size).toBe('/tmp/a.png');
  });

  it('finds several links on one line, in order', () => {
    const links = findTerminalLinks('[image] /a.png (1KB)  [image] /b.jpg (2KB) http://x.test');
    expect(links.map((l) => [l.kind, l.text])).toEqual([
      ['image', '/a.png'],
      ['image', '/b.jpg'],
      ['url', 'http://x.test']
    ]);
  });

  it('ignores [image] without a size', () => {
    expect(findTerminalLinks('[image] /a.png')).toEqual([]);
    expect(findTerminalLinks('an [image] tag')).toEqual([]);
  });
});
