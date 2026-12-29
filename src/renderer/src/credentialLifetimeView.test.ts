import { describe, expect, it } from 'vitest';
import { shortCredentialRows } from './credentialLifetimeView';

const NOW = Date.parse('2026-12-29T12:00:00Z');
const at = (min: number) => new Date(NOW + min * 60_000).toISOString();

describe('short credential lifetime banner', () => {
  it('one row per workspace, naming it and what each provider tests, soonest end first', () => {
    const rows = shortCredentialRows(
      [
        { workspaceId: 'W1', overrides: [{ provider: 'github', seconds: 30, until: at(14), serverExpiry: true, note: '' }, { provider: 'aws', seconds: 60, until: at(30), serverExpiry: false, note: '' }] },
        { workspaceId: 'GONE', overrides: [{ provider: 'github', seconds: 10, until: at(5), serverExpiry: true, note: '' }] }
      ],
      [{ id: 'W1', name: 'infra' }],
      NOW
    );
    expect(rows).toEqual([
      { workspaceId: 'GONE', text: 'Short credential lifetimes in GONE (testing): GitHub tokens 10 s. Ends in 5 min.' },
      { workspaceId: 'W1', text: 'Short credential lifetimes in infra (testing): GitHub tokens 30 s · AWS expiry reported as 1 min. Ends in 14 min.' }
    ]);
  });

  it('drops what has lapsed', () => {
    expect(shortCredentialRows([{ workspaceId: 'W1', overrides: [{ provider: 'github', seconds: 30, until: at(-1), serverExpiry: true, note: '' }] }], [], NOW)).toEqual([]);
  });
});
