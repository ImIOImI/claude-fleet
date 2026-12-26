#!/usr/bin/env node
// Launch the built app in mock mode and save PNG screenshots. Headless-safe:
// re-execs under `xvfb-run -a` when DISPLAY is unset.
//
// Usage:
//   npm run ui:shot -- --out <dir> [--script <file.mjs>] [--size 1440x900]
//
// --script default-exports `async (window, { app, shot }) => {}`; `window` is
// the Playwright Page, `shot(name)` saves <out>/<name>.png. Without --script,
// or when the script takes no shots, one full-window `app.png` is saved. Each
// visible embedded view (browser tab) is also saved as `<name>.view-N.png`.

import { _electron as electron } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'usage: npm run ui:shot -- --out <dir> [--script <file.mjs>] [--size WxH]';

export function parseArgs(argv) {
  const opts = { out: undefined, script: undefined, size: { width: 1440, height: 900 } };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === '') throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--out':
        opts.out = value();
        break;
      case '--script':
        opts.script = value();
        break;
      case '--size': {
        const v = value();
        const m = /^(\d+)x(\d+)$/.exec(v);
        if (!m || Number(m[1]) === 0 || Number(m[2]) === 0) throw new Error(`--size must be WxH, got ${v}`);
        opts.size = { width: Number(m[1]), height: Number(m[2]) };
        break;
      }
      default:
        throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  if (!opts.out) throw new Error('--out is required');
  return opts;
}

export function shotName(name) {
  const base = String(name).replace(/\.png$/i, '');
  if (!/^[\w.-]+$/.test(base)) throw new Error(`shot name must match [\\w.-]+, got ${name}`);
  return `${base}.png`;
}

function reexecUnderXvfb(opts) {
  const probe = spawnSync('xvfb-run', ['--help'], { stdio: 'ignore' });
  if (probe.error) {
    console.error('DISPLAY is unset and xvfb-run is not installed (needs the runner-dev image with Xvfb).');
    process.exit(1);
  }
  // Screen larger than the window so the WM-less root never clips it.
  const screen = `-screen 0 ${opts.size.width + 200}x${opts.size.height + 200}x24`;
  const r = spawnSync(
    'xvfb-run',
    ['-a', '-s', screen, process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit', env: { ...process.env, UI_SHOT_UNDER_XVFB: '1' } }
  );
  process.exit(r.status ?? 1);
}

async function run(opts) {
  if (!existsSync(path.join(REPO_ROOT, 'out', 'main', 'index.cjs'))) {
    throw new Error('out/main/index.cjs missing; run `npm run build` first');
  }
  const outDir = path.resolve(opts.out);
  mkdirSync(outDir, { recursive: true });
  const scratch = mkdtempSync(path.join(tmpdir(), 'ui-shot-'));
  const userDataDir = path.join(scratch, 'userData');
  const saved = [];
  try {
    await capture(opts, outDir, userDataDir, scratch, saved);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function launchApp(options) {
  // A failed launch also leaks unhandled rejections from Playwright internals,
  // which would kill the process before the awaited rejection is reported.
  const swallow = () => {};
  process.on('unhandledRejection', swallow);
  try {
    return await electron.launch(options);
  } finally {
    setImmediate(() => process.off('unhandledRejection', swallow));
  }
}

async function capture(opts, outDir, userDataDir, scratch, saved) {
  const app = await launchApp({
    args: [REPO_ROOT, `--user-data-dir=${userDataDir}`, '--no-sandbox'],
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CLAUDE_FLEET_MOCK: '1',
      CLAUDE_FLEET_ROOT: path.join(scratch, 'fleet'),
      CLAUDE_FLEET_DISABLE_HWA: '1',
      ELECTRON_DISABLE_SANDBOX: '1'
    }
  });
  try {
    const window = await app.firstWindow();
    await window.waitForLoadState('domcontentloaded');
    await window.getByText('MOCK MODE').waitFor({ state: 'visible', timeout: 30_000 });
    await app.evaluate(({ BrowserWindow }, { width, height }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(width, height);
    }, opts.size);
    await window.waitForFunction(
      ({ width, height }) => window.innerWidth === width && window.innerHeight === height,
      opts.size,
      { timeout: 5_000 }
    ).catch(() => console.error(`warning: window did not reach ${opts.size.width}x${opts.size.height}`));

    const shot = async (name) => {
      const file = path.join(outDir, shotName(name));
      await window.screenshot({ path: file });
      saved.push(file);
      console.log(file);
      // Embedded WebContentsViews (browser tabs) aren't in the page screenshot.
      const views = await app.evaluate(async ({ BrowserWindow }) => {
        // getAllWindows() is not creation order; pop-out windows carry ?popout=.
        const win = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('popout='));
        const out = [];
        for (const v of win?.contentView.children ?? []) {
          if (!v.webContents || !v.getVisible()) continue;
          out.push((await v.webContents.capturePage()).toPNG().toString('base64'));
        }
        return out;
      });
      views.forEach((b64, i) => {
        const viewFile = file.replace(/\.png$/, `.view-${i + 1}.png`);
        writeFileSync(viewFile, Buffer.from(b64, 'base64'));
        saved.push(viewFile);
        console.log(viewFile);
      });
      return file;
    };

    if (opts.script) {
      const mod = await import(pathToFileURL(path.resolve(opts.script)).href);
      if (typeof mod.default !== 'function') throw new Error(`${opts.script} must default-export a function`);
      await mod.default(window, { app, shot });
    }
    if (saved.length === 0) await shot('app');
  } finally {
    await app.close().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    process.exit(2);
  }
  if (!process.env.DISPLAY && !process.env.UI_SHOT_UNDER_XVFB) reexecUnderXvfb(opts);
  run(opts).catch((err) => {
    console.error(err?.stack ?? err);
    process.exit(1);
  });
}
