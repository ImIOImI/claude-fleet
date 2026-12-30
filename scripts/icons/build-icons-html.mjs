// Generates scripts/icons/icons.html: every app / tray / taskbar-overlay image
// as an SVG element with a stable id. scripts/icons/render-icons.mjs exports
// each to a transparent PNG. Design: the "Cascade" mark (three overlapping
// terminal windows, the front one with a prompt) in teal on a dark teal tile,
// chosen 2026-12-30 to replace the starship.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const TILE = '#0f2224', EDGE = '#215a5e', TEAL = '#45cfc4';
const RED = 'oklch(66% 0.18 28)', VIOLET = 'oklch(68% 0.17 300)', RING = 'oklch(14% 0.006 80)';

/** Cascade on a 64-unit grid. At small sizes the windows get heavier, the
 *  prompt chevron thicker, and the underscore is dropped so it doesn't blur. */
const cascade = (small) => small ? `
    <rect x="23" y="10" width="31" height="22" rx="5" fill="${TEAL}" opacity=".5"/>
    <rect x="16" y="18" width="31" height="23" rx="5" fill="${TEAL}" opacity=".75"/>
    <rect x="9" y="27" width="34" height="27" rx="5.5" fill="${TEAL}"/>
    <path d="M15.5 34L23 40.5L15.5 47" fill="none" stroke="${TILE}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>` : `
    <rect x="22" y="11" width="31" height="24" rx="5" fill="${TEAL}" opacity=".45"/>
    <rect x="16" y="19" width="31" height="24" rx="5" fill="${TEAL}" opacity=".7"/>
    <rect x="10" y="27" width="33" height="26" rx="5" fill="${TEAL}"/>
    <path d="M16 35L22 40L16 45" fill="none" stroke="${TILE}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="25" y="43" width="11" height="3.2" rx="1.6" fill="${TILE}"/>`;


/** The app tile: full detail above 24px, the simplified mark at or below. */
function tile(size, dot = null) {
  const small = size <= 24;
  const d = dot ? `<circle cx="51" cy="51" r="${small ? 12 : 10}" fill="${dot === 'urgent' ? RED : VIOLET}" stroke="${TILE}" stroke-width="${small ? 4 : 3}"/>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}">
    <rect x=".5" y=".5" width="63" height="63" rx="14.5" fill="${TILE}" stroke="${EDGE}"/>${cascade(small)}${d}</svg>`;
}

/** Windows taskbar overlay (16px): a dot, or a count badge. */
function overlay(kind, label) {
  const fill = kind === 'urgent' ? RED : VIOLET;
  if (!label) return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="6.5" fill="${fill}" stroke="${RING}" stroke-width="1.5"/></svg>`;
  const fs = label.length > 1 ? 8 : 10;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><circle cx="8" cy="8" r="7.25" fill="${fill}" stroke="${RING}" stroke-width="1.5"/>
    <text x="8" y="8.6" text-anchor="middle" dominant-baseline="middle" font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="${fs}" fill="#fff">${label}</text></svg>`;
}

const items = [
  ['app-1024', tile(1024)],
  ['window-256', tile(256)],
  ...['none', 'urgent', 'wait'].flatMap((k) => [
    [`tray-${k}-16`, tile(16, k === 'none' ? null : k)],
    [`tray-${k}-32`, tile(32, k === 'none' ? null : k)]
  ]),
  ...['urgent', 'wait'].flatMap((k) => [
    [`overlay-${k}`, overlay(k, '')],
    ...['2', '3', '4', '5', '6', '7', '8', '9', '9+'].map((n) => [`overlay-${k}-${n === '9+' ? '9plus' : n}`, overlay(k, n)])
  ])
];

const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:transparent}.i{display:inline-block;margin:4px}svg{display:block}</style>
${items.map(([id, svg]) => `<div class="i" id="${id}">${svg}</div>`).join('\n')}`;
writeFileSync(path.join(here, 'icons.html'), html);
writeFileSync(path.join(here, 'icons.json'), JSON.stringify(items.map(([id]) => id)));
console.log(`wrote ${items.length} icons to scripts/icons/icons.html`);
