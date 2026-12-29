// The app banner shown while set_credential_lifetime shortens a workspace's
// credentials, so a failing git/gh/aws command later isn't a mystery.
import type { CredentialLifetimeOverrides } from '../../preload';

const PROVIDER_LABEL: Record<string, (s: string) => string> = {
  github: (s) => `GitHub tokens ${s}`,
  aws: (s) => `AWS expiry reported as ${s}`
};

const span = (seconds: number): string => (seconds < 60 ? `${seconds} s` : seconds % 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds / 60} min`);

export function shortCredentialRows(
  all: CredentialLifetimeOverrides[],
  workspaces: Array<{ id: string; name: string }>,
  now: number
): Array<{ workspaceId: string; text: string }> {
  return all
    .map((w) => ({ ...w, overrides: w.overrides.filter((o) => Date.parse(o.until) > now) }))
    .filter((w) => w.overrides.length)
    .map((w) => {
      const name = workspaces.find((x) => x.id === w.workspaceId)?.name ?? w.workspaceId;
      const ends = Math.min(...w.overrides.map((o) => Date.parse(o.until)));
      const what = w.overrides.map((o) => (PROVIDER_LABEL[o.provider] ?? ((s: string) => `${o.provider} ${s}`))(span(o.seconds))).join(' · ');
      return { workspaceId: w.workspaceId, ends, text: `Short credential lifetimes in ${name} (testing): ${what}. Ends in ${Math.max(1, Math.ceil((ends - now) / 60_000))} min.` };
    })
    .sort((a, b) => a.ends - b.ends)
    .map(({ workspaceId, text }) => ({ workspaceId, text }));
}
