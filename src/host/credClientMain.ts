// Bundle entry for the runner image's fleet-host-cred.mjs (vite.cred.config.ts):
// the git credential helper and gh shim only, talking to the desktop's credential
// server (D212). No `serve`; the host image installs the full bundle over it.
import { runCredCli } from './credCli.js';
import { exitWith, processCredIo } from './credProcess.js';

exitWith(runCredCli(process.argv.slice(2), processCredIo()));
