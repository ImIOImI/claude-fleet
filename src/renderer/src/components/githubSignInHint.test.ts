import { describe, expect, it } from 'vitest';
import { githubSignInHint } from './githubSignInHint';

const base = { state: 'available' as const, login: 'octo', envKeys: [], checked: true, newlyOn: false };

describe('githubSignInHint', () => {
  it('names the account when tokens are available', () => {
    expect(githubSignInHint(base)).toEqual({ text: 'Signed in as @octo: git and gh get 8-hour tokens, never stored in the workspace.', account: false });
  });

  it('asks for one recreate when newly ticked on a saved workspace', () => {
    expect(githubSignInHint({ ...base, newlyOn: true }).text).toMatch(/needs one recreate\.$/);
    expect(githubSignInHint({ ...base, newlyOn: true, checked: false }).text).not.toMatch(/recreate/);
  });

  it('links to Account when signed out or not a GitHub App sign-in', () => {
    expect(githubSignInHint({ ...base, state: 'signed-out' })).toEqual({ text: 'Sign in with GitHub in Settings → Account first.', account: true });
    expect(githubSignInHint({ ...base, state: 'not-github-app' }).account).toBe(true);
  });

  it('says when a Vault token overrides it (D211), before anything else', () => {
    expect(githubSignInHint({ ...base, state: 'signed-out', envKeys: ['GITHUB_TOKEN', 'X'] })).toEqual({ text: 'Overridden: this workspace sets GITHUB_TOKEN.', account: false });
    expect(githubSignInHint({ ...base, envKeys: ['GH_TOKEN', 'GITHUB_TOKEN'] }).text).toBe('Overridden: this workspace sets GH_TOKEN and GITHUB_TOKEN.');
  });

  it('has no login line while the state is unknown', () => {
    expect(githubSignInHint({ ...base, state: null }).text).toBe('git and gh get 8-hour tokens, never stored in the workspace.');
  });
});
