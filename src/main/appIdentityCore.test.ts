import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { LEGACY_APP_NAME, legacyIdentity } from './appIdentityCore';

describe('legacyIdentity', () => {
  it('pins the name and data folder to claude-fleet whatever the display name', () => {
    expect(legacyIdentity({ appData: '/home/u/.config', hasUserDataSwitch: false })).toEqual({
      name: LEGACY_APP_NAME,
      userData: join('/home/u/.config', 'claude-fleet')
    });
  });

  it('leaves the data folder alone when --user-data-dir was passed (e2e, ui:shot)', () => {
    expect(legacyIdentity({ appData: '/home/u/.config', hasUserDataSwitch: true })).toEqual({
      name: LEGACY_APP_NAME,
      userData: null
    });
  });

  it('keeps the legacy name, the one existing installs store data under', () => {
    expect(LEGACY_APP_NAME).toBe('claude-fleet');
  });
});
