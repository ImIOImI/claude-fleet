# Terminal image links — design

## Problem

Claude Code draws inline images only through the kitty graphics protocol. The
app's xterm.js terminal doesn't speak it, so Claude Code prints its alt text
instead: `[image] <path> (<size>)`, e.g.
`[image] ~/fleet/local-wsl/nicole-belt-masters.png (1.7MB)`. The user can't see
the image without leaving the app.

## Decision

Clicking an `[image]` line opens the image in an **image tab**: an in-app
browser tab (D229), popped out into its own window (D234). It works in
container **and** local workspaces.

## Pieces

1. **Link detection (renderer, pure).** `terminalLinks.ts` finds links in a
   logical (wrap-joined) terminal line: http(s) URLs (moved out of
   `TerminalSession.tsx`) and `[image] <path> (<n><unit>)`. The `[image]` link
   covers `[image] <path>`; its payload is the path. `TerminalSession` takes an
   `onImageLink(path)` prop.
2. **`images:open(workspaceId, path)` → `{ url }` (main).** Accepts only image
   extensions (png, jpg/jpeg, gif, webp, bmp, svg, ico, avif). It reads the
   file **through the workspace's backend**, so the path means what it meant to
   Claude:
   - container: `docker exec` in the workspace container, `~` = the container
     user's `$HOME`, relative paths from `/workspace`;
   - local native: the host fs, `~` = the host home, relative paths from the
     workspace root;
   - local wsl: `wsl.exe -d <distro>`, `~` = the distro user's `$HOME`;
   - mock mode: the host fs.

   The path reaches the shell as a positional argument and is never
   interpolated. Files are capped at 50 MB; a missing, unreadable or oversized
   file rejects with a user-facing message, which the renderer shows as a
   toast. On success main caches the bytes under a fresh random token, bound to
   the workspace (LRU, 128 MB total; an evicted entry is re-read on demand). It
   returns `http://fleet-image.invalid/<token>/<basename>`.
3. **Reserved image host (main, proxy).** The per-workspace loopback proxy
   answers `fleet-image.invalid` itself and never dials it. A GET or HEAD for a
   token of **that** workspace gets the bytes with the extension's
   `Content-Type`, `Cache-Control: no-store`,
   `Content-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'`
   (so an SVG can't run script) and `X-Content-Type-Options: nosniff`. An
   unknown or expired token gets a `404` ("image link expired — click it in the
   terminal again"); a CONNECT to the host gets a `403`. Chromium's built-in
   image document shows the image: centred, fit to the window, click to zoom.
4. **Local workspaces: image tabs only.** `browser:open` still refuses general
   browsing outside container workspaces. A local workspace may open a tab whose
   URL is on the image host, and its proxy refuses every other destination
   ("Only images open in a local workspace's browser tab"), so no request leaves
   the host. A container's image tab skips the broker `dial-host` check, which
   an image doesn't need.
5. **Open + pop out (renderer).** `TerminalPane.openImage(path)` calls
   `images:open`, adds a browser tab with the URL (label = the file name), and
   pops it out (`windows:popOut`). Where pop-out isn't available (a remote
   viewer), the tab opens in place. The tab's status line reads
   "image from <workspace>".

## Out of scope

Kitty graphics in the terminal, hover thumbnails, non-image files, and general
browsing in local workspaces.

## Testing

Vitest: `terminalLinks` (URL and image matches, wrapped lines, paths with
spaces, sizes), the image store (tokens, workspace binding, LRU), the proxy's
image-host responses (200/404/403, headers, no dial), the path and argument
building for each backend, and the open-gating rule. Only the affected test
files run locally; CI runs the full suite.
