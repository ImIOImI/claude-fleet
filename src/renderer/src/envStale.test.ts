import { describe, expect, it } from 'vitest';
import { clearOnVaultChange, consumeRestart, credsRecreateCopy, dismissEnv, recreateBanner, requestRestart, startAction, startPromptNote, startPromptReason, undismissEnv } from './envStale';

describe('startAction', () => {
  it('prompts only for a stopped container whose env is stale', () => {
    expect(startAction({ kind: 'container', state: 'stopped', envStale: true })).toBe('prompt');
    expect(startAction({ kind: 'container', state: 'stopped', envStale: false })).toBe('start');
    expect(startAction({ kind: 'container', state: 'stopped' })).toBe('start');
    expect(startAction({ kind: 'container', state: 'paused', envStale: true })).toBe('start');
    expect(startAction({ kind: 'container', state: 'deleted', envStale: true })).toBe('start');
    expect(startAction({ kind: 'local', state: 'stopped', envStale: true })).toBe('start');
    expect(startAction({ kind: 'remote', state: 'stopped', envStale: true })).toBe('start');
  });
});

describe('recreateBanner', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, envStale: true };

  it('an edit pending recreate wins over a stale env', () => {
    expect(recreateBanner(c, new Set(['a']), none)).toBe('edit');
    expect(recreateBanner({ ...c, envStale: false }, new Set(['a']), none)).toBe('edit');
  });

  it('a stale running/paused container gets the recreate banner, a stale local the restart banner', () => {
    expect(recreateBanner(c, none, none)).toBe('env-container');
    expect(recreateBanner({ ...c, state: 'paused' }, none, none)).toBe('env-container');
    expect(recreateBanner({ ...c, kind: 'local' }, none, none)).toBe('env-local');
  });

  it('a paused local gets no env banner (its sessions cannot respawn while frozen)', () => {
    expect(recreateBanner({ ...c, kind: 'local', state: 'paused' }, none, none)).toBeNull();
  });

  it('nothing when fresh, dismissed, remote or cold', () => {
    expect(recreateBanner({ ...c, envStale: false }, none, none)).toBeNull();
    expect(recreateBanner(c, none, new Set(['a']))).toBeNull();
    expect(recreateBanner({ ...c, kind: 'remote' }, none, none)).toBeNull();
    expect(recreateBanner({ ...c, state: 'stopped' }, none, none)).toBeNull();
  });
});

describe('AWS_CONFIG_FILE missing', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, awsEnvMissing: true };

  it('prompts a stopped container to recreate, with the AWS reason unless the env is also stale', () => {
    expect(startAction({ ...c, state: 'stopped' })).toBe('prompt');
    expect(startPromptReason({ awsEnvMissing: true })).toBe('creds');
    expect(startPromptReason({ awsEnvMissing: true, envStale: true })).toBe('env');
  });

  it('a live container gets the AWS recreate banner; a stale env or an edit wins; dismiss hides it', () => {
    expect(recreateBanner(c, none, none)).toBe('creds-container');
    expect(recreateBanner({ ...c, state: 'paused' }, none, none)).toBe('creds-container');
    expect(recreateBanner({ ...c, envStale: true }, none, none)).toBe('env-container');
    expect(recreateBanner(c, new Set(['a']), none)).toBe('edit');
    expect(recreateBanner(c, none, new Set(['a']))).toBeNull();
    expect(recreateBanner({ ...c, state: 'stopped' }, none, none)).toBeNull();
  });
});

describe('env banner dismissals', () => {
  it('dismiss adds the workspace; a vault change clears every dismissal', () => {
    const once = dismissEnv(new Set(), 'a');
    expect([...once]).toEqual(['a']);
    expect(dismissEnv(once, 'a')).toBe(once);
    expect(clearOnVaultChange(once).size).toBe(0);
    const empty = new Set<string>();
    expect(clearOnVaultChange(empty)).toBe(empty);
  });
});

describe('GitHub env missing', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, githubEnvMissing: true };

  it('prompts a stopped container and shows the creds banner on a live one', () => {
    expect(startAction({ ...c, state: 'stopped' })).toBe('prompt');
    expect(startPromptReason(c)).toBe('creds');
    expect(recreateBanner(c, none, none)).toBe('creds-container');
    expect(recreateBanner({ ...c, envStale: true }, none, none)).toBe('env-container');
    expect(recreateBanner({ ...c, kind: 'local' }, none, none)).toBeNull();
  });

  it('names what the recreate turns on; one recreate covers both', () => {
    expect(credsRecreateCopy({ awsEnvMissing: true }).title).toBe('Recreate to use AWS roles');
    expect(credsRecreateCopy({ githubEnvMissing: true}).title).toBe('Recreate to use GitHub access');
    expect(credsRecreateCopy({ awsEnvMissing: true, githubEnvMissing: true}).title).toBe(
      'Recreate to use AWS roles and GitHub access'
    );
    expect(credsRecreateCopy({ awsEnvMissing: true }).note).toBe('This container was created before AWS roles.');
    expect(startPromptNote({ githubEnvMissing: true})).toBe('This container was created before GitHub access. It works after a recreate.');
    expect(startPromptNote({ awsEnvMissing: true })).toBe('This container was created before AWS roles. They work after a recreate.');
    expect(startPromptNote({ envStale: true, githubEnvMissing: true })).toBe('Env changed since this container was created.');
  });

  it('a container without the git/gh wiring asks to use GitHub access, whether or not it has rules', () => {
    expect(credsRecreateCopy({ githubEnvMissing: true }).title).toBe('Recreate to use GitHub access');
    expect(startPromptNote({ githubEnvMissing: true })).toBe('This container was created before GitHub access. It works after a recreate.');
    expect(credsRecreateCopy({ awsEnvMissing: true, githubEnvMissing: true }).title).toBe('Recreate to use AWS roles and GitHub access');
  });

  it('an access change brings back a dismissed banner for that workspace only', () => {
    const dismissed = new Set(['a', 'b']);
    const next = undismissEnv(dismissed, 'a');
    expect([...next]).toEqual(['b']);
    expect(recreateBanner(c, none, next)).toBe('creds-container');
    expect(undismissEnv(next, 'a')).toBe(next);
  });
});

describe('restart-sessions requests', () => {
  it('are per workspace, increase per request, and clear on consume', () => {
    const a1 = requestRestart({}, 'a');
    const both = requestRestart(a1, 'b');
    const a2 = requestRestart(both, 'a');
    expect(a2.a).toBeGreaterThan(a1.a);
    expect(a2.b).toBeDefined();
    const consumed = consumeRestart(a2, 'a');
    expect(consumed).toEqual({ b: a2.b });
    expect(consumeRestart(consumed, 'a')).toBe(consumed);
  });
});

describe('shared default bridge', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, sharedNetwork: true };

  it('offers a recreate, never forces one', () => {
    expect(recreateBanner(c, none, none)).toBe('creds-container');
    expect(recreateBanner(c, none, new Set(['a']))).toBeNull();
    expect(startAction({ ...c, state: 'stopped' })).toBe('prompt');
    expect(startPromptReason(c)).toBe('creds');
    expect(recreateBanner({ ...c, kind: 'local' }, none, none)).toBeNull();
  });

  it('has its own wording alone and appends to the creds wording otherwise', () => {
    expect(credsRecreateCopy(c).title).toBe('Recreate to leave the shared network');
    expect(startPromptNote(c)).toContain('A recreate gives it its own network.');
    const both = credsRecreateCopy({ ...c, awsEnvMissing: true });
    expect(both.title).toBe('Recreate to use AWS roles');
    expect(both.note).toMatch(/AWS roles\. It also moves the container off Docker's shared network\.$/);
    expect(credsRecreateCopy({ awsEnvMissing: true }).note).toBe('This container was created before AWS roles.');
  });
});

describe('broker without a token', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, brokerTokenMissing: true };
  const note = "This workspace's terminal connection has no password. Other containers on its network could control its sessions.";

  it('offers a recreate, never forces one', () => {
    expect(recreateBanner(c, none, none)).toBe('creds-container');
    expect(recreateBanner(c, none, new Set(['a']))).toBeNull();
    expect(startAction({ ...c, state: 'stopped' })).toBe('prompt');
    expect(startPromptReason(c)).toBe('creds');
    expect(recreateBanner({ ...c, kind: 'local' }, none, none)).toBeNull();
  });

  it('leads the wording, alone or with other reasons', () => {
    expect(credsRecreateCopy(c)).toEqual({ title: 'Recreate to secure the terminal connection', note, start: `${note} Recreate to secure it.` });
    expect(startPromptNote(c)).toBe(`${note} Recreate to secure it.`);
    const shared = credsRecreateCopy({ ...c, sharedNetwork: true });
    expect(shared.title).toBe('Recreate to secure the terminal connection');
    expect(shared.note).toBe(`${note} This container is on Docker's shared network, where other workspaces can reach its ports.`);
    expect(credsRecreateCopy({ ...c, awsEnvMissing: true }).start).toBe(`${note} This container was created before AWS roles. They work after a recreate.`);
  });
});

describe('not behind the network gateway', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, gatewayMissing: true };

  it('prompts a stopped container and bannered a live one', () => {
    expect(startAction({ ...c, state: 'stopped' })).toBe('prompt');
    expect(startPromptReason({ gatewayMissing: true })).toBe('creds');
    expect(recreateBanner(c, none, none)).toBe('creds-container');
    expect(startAction({ ...c, kind: 'local', state: 'stopped' })).toBe('start');
  });

  it('leads the wording and covers the shared-network case', () => {
    const copy = credsRecreateCopy({ gatewayMissing: true, sharedNetwork: true });
    expect(copy.title).toBe('Recreate to move behind the network gateway');
    expect(copy.note).toBe('Recreate to move this workspace behind the network gateway. Until then it can reach your computer and local network.');
    expect(startPromptNote({ gatewayMissing: true })).toBe(copy.start);
  });

  it('appends AWS/GitHub reasons', () => {
    const copy = credsRecreateCopy({ gatewayMissing: true, awsEnvMissing: true });
    expect(copy.title).toBe('Recreate to move behind the network gateway');
    expect(copy.note).toContain('This container was created before AWS roles.');
  });

  it('leads a missing broker token', () => {
    expect(credsRecreateCopy({ gatewayMissing: true, brokerTokenMissing: true }).title).toBe('Recreate to move behind the network gateway');
  });
});

describe('not on the encrypted link (linkMissing, D287)', () => {
  const none = new Set<string>();
  const c = { id: 'a', kind: 'container' as const, state: 'running' as const, linkMissing: true };

  it('banners a live container and prompts a stopped one', () => {
    expect(recreateBanner(c, none, none)).toBe('creds-container');
    expect(startAction({ ...c, state: 'stopped' })).toBe('prompt');
  });

  it('has its own wording, after the gateway reason and before the broker token', () => {
    expect(credsRecreateCopy({ linkMissing: true })).toEqual({
      title: 'Recreate to encrypt the link to the gateway',
      note: 'Recreate to move this workspace onto an encrypted link to the gateway.',
      start: 'Recreate to move this workspace onto an encrypted link to the gateway.'
    });
    expect(credsRecreateCopy({ gatewayMissing: true, linkMissing: true }).title).toBe('Recreate to move behind the network gateway');
    const both = credsRecreateCopy({ linkMissing: true, brokerTokenMissing: true });
    expect(both.title).toBe('Recreate to encrypt the link to the gateway');
    expect(both.note).toContain('no password');
  });
});
