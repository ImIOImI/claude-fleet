// The hint under the workspace form's "Use my GitHub sign-in for git and gh"
// checkbox (D210, D211). Pure, so it's unit-testable without React.
import type { WorkspaceTokenState } from '../../../preload/identityTypes';

export interface GithubSignInHint {
  text: string;
  /** Offer a link to Settings → Account. */
  account: boolean;
}

export function githubSignInHint(o: {
  state: WorkspaceTokenState | null;
  login: string | null;
  /** The workspace's resolved env keys (Vault lines). */
  envKeys: readonly string[];
  checked: boolean;
  /** Edit mode, and the saved manifest didn't have it on. */
  newlyOn: boolean;
}): GithubSignInHint {
  const overriding = ['GH_TOKEN', 'GITHUB_TOKEN'].filter((k) => o.envKeys.includes(k));
  if (overriding.length) return { text: `Overridden: this workspace sets ${overriding.join(' and ')}.`, account: false };
  if (o.state === 'signed-out') return { text: 'Sign in with GitHub in Settings → Account first.', account: true };
  if (o.state === 'not-github-app') return { text: "Your sign-in can't mint workspace tokens (it isn't a GitHub App sign-in).", account: true };
  const who = o.state === 'available' && o.login ? `Signed in as @${o.login}: ` : '';
  const base = `${who}git and gh get 8-hour tokens, never stored in the workspace.`;
  return { text: o.checked && o.newlyOn ? `${base} A container created before this feature needs one recreate.` : base, account: false };
}
