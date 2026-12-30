// Side-effect module: index.ts imports it first so the name and userData are
// pinned before any other module reads app.getPath('userData').
import { app } from 'electron';
import { legacyIdentity } from './appIdentityCore.js';

const id = legacyIdentity({ appData: app.getPath('appData'), hasUserDataSwitch: app.commandLine.hasSwitch('user-data-dir') });
app.setName(id.name);
if (id.userData) app.setPath('userData', id.userData);
