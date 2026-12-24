// The real-process CredIo shared by both fleet-host-cred entries: the host
// image's (credMain.ts, with `serve`) and the runner image's (credClientMain.ts).
import { execFileSync } from 'node:child_process';
import { execInherit, type CredIo } from './credCli.js';
import { redactSecrets } from './log.js';

export function processCredIo(): CredIo {
  return {
    env: process.env,
    stdin: async () => {
      if (process.stdin.isTTY) return '';
      let s = '';
      for await (const c of process.stdin) s += c;
      return s;
    },
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    stdoutIsTty: process.stdout.isTTY === true,
    exec: execInherit,
    cwdRemotes: () => {
      let text: string;
      try {
        text = execFileSync('git', ['config', '--get-regexp', '^remote\\..*\\.url$'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
      } catch {
        return [];
      }
      return text.split('\n').flatMap((l) => {
        const m = /^remote\.(.+)\.url (.+)$/.exec(l.trim());
        return m ? [{ name: m[1], url: m[2] }] : [];
      });
    }
  };
}

export function exitWith(p: Promise<number>): void {
  p.then(
    (code) => process.exit(code),
    (err: Error) => {
      process.stderr.write(`fleet-host-cred: ${redactSecrets(err.message)}\n`);
      process.exit(1);
    }
  );
}
