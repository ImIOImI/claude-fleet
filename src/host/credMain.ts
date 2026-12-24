// Bundle entry for fleet-host-cred.mjs. git runs it per credential lookup, so
// `serve`'s dependencies (config, and through it the store's AWS SDK) load lazily.
import { runCredCli } from './credCli.js';
import { exitWith, processCredIo } from './credProcess.js';
import { createLogger } from './log.js';

async function main(argv: string[]): Promise<number> {
  if (argv[0] === 'serve') {
    const { serveCred } = await import('./credServe.js');
    await serveCred({ env: process.env, log: createLogger(), proc: process });
    return new Promise<number>(() => undefined);
  }
  return runCredCli(argv, processCredIo());
}

exitWith(main(process.argv.slice(2)));
