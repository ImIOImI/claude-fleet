// Links in one logical (wrap-joined) terminal line: http(s) URLs, and Claude
// Code's alt text for an image it couldn't draw. Claude Code draws images only
// over the kitty graphics protocol, which xterm.js lacks, so it prints
// `[image] <path> (<size>)`; clicking that opens the file in an image tab.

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
