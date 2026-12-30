// Links in one logical (wrap-joined) terminal line: http(s) URLs, and Claude
// Code's alt text for an image it couldn't draw. Claude Code draws images only
// over the kitty graphics protocol, which xterm.js lacks, so it prints
// `[image] <path> (<size>)`; clicking that opens the file in an image tab.

import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';

export interface TerminalLink {
  kind: 'url' | 'image';
  /** Index of the first character in the line. */
  start: number;
  /** Index of the last character (inclusive). */
  end: number;
  /** The URL, or the image's path. */
  text: string;
}

const URL_REGEX = /https?:\/\/[^\s'"`<>()\[\]{}]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
// The path runs (lazily) up to the last ` (<n><unit>)` before the next marker or the end of the line.
const IMAGE_REGEX = /\[image\] (\S.*?) \(\d+(?:\.\d+)? ?(?:[KMGT]i?B|kB|B)\)(?=\s|$)/g;

export function findTerminalLinks(line: string): TerminalLink[] {
  const links: TerminalLink[] = [];
  IMAGE_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMAGE_REGEX.exec(line)) !== null) {
    const path = m[1]!;
    const start = m.index;
    links.push({ kind: 'image', start, end: start + '[image] '.length + path.length - 1, text: path });
  }
  URL_REGEX.lastIndex = 0;
  while ((m = URL_REGEX.exec(line)) !== null) {
    const url = m[0].replace(TRAILING_PUNCTUATION, '');
    if (!url) continue;
    const start = m.index;
    if (links.some((l) => start >= l.start && start <= l.end)) continue;
    links.push({ kind: 'url', start, end: start + url.length - 1, text: url });
  }
  return links.sort((a, b) => a.start - b.start);
}

/** The terminal surface the provider reads: the active buffer and the width. */
export type LinkTerminal = { cols: number; buffer: { active: Pick<Terminal['buffer']['active'], 'length' | 'getLine'> } };

/**
 * An xterm link provider over logical lines: it joins a row with its soft-wrap
 * continuations, so a URL or `[image]` path that wraps is one link spanning
 * every row it covers. URLs open via `window.open`; image links call the
 * current `imageHandler()`, and are left unlinked when it returns undefined.
 */
export function multilineLinkProvider(term: LinkTerminal, imageHandler: () => ((path: string) => void) | undefined): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const buf = term.buffer.active;
      const cols = term.cols;

      let firstRow = bufferLineNumber;
      while (firstRow > 1 && buf.getLine(firstRow - 1)?.isWrapped) firstRow--;

      let lastRow = firstRow;
      while (lastRow < buf.length && buf.getLine(lastRow)?.isWrapped) lastRow++;

      let logical = '';
      for (let r = firstRow; r <= lastRow; r++) {
        logical += buf.getLine(r - 1)?.translateToString(false) ?? '';
      }

      const links: ILink[] = [];
      const onImage = imageHandler();
      for (const link of findTerminalLinks(logical)) {
        if (link.kind === 'image' && !onImage) continue;
        const startRow = firstRow + Math.floor(link.start / cols);
        const startCol = (link.start % cols) + 1;
        const endRow = firstRow + Math.floor(link.end / cols);
        const endCol = (link.end % cols) + 1;

        if (startRow > bufferLineNumber || endRow < bufferLineNumber) continue;

        links.push({
          range: { start: { x: startCol, y: startRow }, end: { x: endCol, y: endRow } },
          text: link.text,
          activate: () => {
            if (link.kind === 'image') onImage?.(link.text);
            else window.open(link.text, '_blank');
          }
        });
      }
      // e2e diagnostics: a test opts in by setting `window.__fleetLinkDebug = []`.
      const debug = (globalThis as { __fleetLinkDebug?: unknown[] }).__fleetLinkDebug;
      if (Array.isArray(debug) && debug.length < 50) debug.push({ row: bufferLineNumber, firstRow, lastRow, cols, logical: logical.trimEnd(), links: links.map((l) => l.range) });
      callback(links.length ? links : undefined);
    }
  };
}
