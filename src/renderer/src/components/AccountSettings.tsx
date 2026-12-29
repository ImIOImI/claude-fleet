// Settings › Account: GitHub device-flow sign-in and sign-out, then AWS. Each action
// applies at once (no batch Save). This panel only ever sees AccountStatus.
import { useEffect, useRef, useState } from 'react';
import type { AccountStatus, GithubClientIdSetting, GithubClientSecretStatus, GithubReadiness, GithubTokenLifetimeView, SignInStart } from '../../../preload';
import { GithubTokenLifetimeFields } from './GithubTokenLifetimeFields';
import { draftFromLifetime, lifetimeFromDraft, sameLifetime, type LifetimeDraft } from '../githubTokenLifetimeView';
import { GITHUB_CLIENT_ID_ENV } from '../../../preload/githubClientId';
import { resolveGithubTokenLifetime } from '../../../preload/githubTokenTypes';
import { AwsAccountSection } from './AwsAccountSection';
import { AwsRolesCatalog } from './AwsRolesCatalog';
import { accountAvatar, accountControls, clientIdDraftError, clientIdField, countdown, driveSignIn, loadAccount, packagesNote, parseIdentityError, ssoPrompt, type SignInRun } from '../accountView';
import { clientIdKindNotice, clientSecretDraftError, clientSecretLine } from '../githubAccessView';

interface ActiveRun extends SignInRun {
  wake: () => void;
}

export function AccountSettings({
  onStatus,
  onManageVault
}: { onStatus?: (s: AccountStatus) => void; onManageVault?: (key: string) => void } = {}) {
  const [status, setStatus] = useState<AccountStatus | null>(null);
  useEffect(() => {
    if (status) onStatus?.(status);
  }, [status, onStatus]);
  const [flow, setFlow] = useState<SignInStart | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [clientId, setClientId] = useState<GithubClientIdSetting | null>(null);
  const [clientIdDraft, setClientIdDraft] = useState('');
  const [clientIdBusy, setClientIdBusy] = useState(false);
  const [clientIdError, setClientIdError] = useState<string | null>(null);
  const [secret, setSecret] = useState<GithubClientSecretStatus | null>(null);
  const [secretDraft, setSecretDraft] = useState('');
  const [secretBusy, setSecretBusy] = useState(false);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<GithubReadiness | null>(null);
  const [lifetime, setLifetime] = useState<GithubTokenLifetimeView | null>(null);
  const [lifetimeDraft, setLifetimeDraft] = useState<LifetimeDraft>(() => draftFromLifetime(undefined));
  const [lifetimeBusy, setLifetimeBusy] = useState(false);
  const [lifetimeError, setLifetimeError] = useState<string | null>(null);
  const run = useRef<ActiveRun | null>(null);
  const mounted = useRef(true);

  async function loadLifetime(): Promise<void> {
    try {
      const v = await window.api.github.tokenLifetime();
      if (!mounted.current) return;
      setLifetime(v);
      setLifetimeDraft(draftFromLifetime(v.global));
    } catch {
      /* the fields stay empty; tokens still get the defaults */
    }
  }

  async function saveLifetime(clear: boolean): Promise<void> {
    const parsed = lifetimeFromDraft(lifetimeDraft);
    if (!clear && !parsed.ok) return;
    setLifetimeBusy(true);
    setLifetimeError(null);
    try {
      const v = await window.api.github.setTokenLifetime(clear || !parsed.ok ? null : parsed.value);
      setLifetime(v);
      setLifetimeDraft(draftFromLifetime(v.global));
    } catch (e) {
      setLifetimeError((e as Error).message);
    } finally {
      setLifetimeBusy(false);
    }
  }

  async function loadWorkspaceTokens(): Promise<void> {
    try {
      const [s, r] = await Promise.all([window.api.github.clientSecretStatus(), window.api.github.readiness()]);
      if (!mounted.current) return;
      setSecret(s);
      setReadiness(r);
    } catch (e) {
      if (mounted.current) setSecretError(parseIdentityError(e).message);
    }
  }

  async function saveSecret(clear: boolean): Promise<void> {
    setSecretBusy(true);
    setSecretError(null);
    try {
      const s = clear ? await window.api.github.clearClientSecret() : await window.api.github.setClientSecret(secretDraft);
      if (!mounted.current) return;
      setSecret(s);
      setSecretDraft('');
      setReadiness(await window.api.github.readiness());
    } catch (e) {
      if (mounted.current) setSecretError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setSecretBusy(false);
    }
  }

  function showClientId(s: GithubClientIdSetting): void {
    setClientId(s);
    setClientIdDraft(clientIdField(s).initial);
  }

  async function loadClientId(): Promise<void> {
    try {
      const s = await window.api.config.getGithubClientId();
      if (mounted.current) showClientId(s);
    } catch (e) {
      if (mounted.current) setClientIdError(parseIdentityError(e).message);
    }
  }

  async function saveClientId(value: string | null): Promise<void> {
    setClientIdBusy(true);
    setClientIdError(null);
    try {
      const s = await window.api.config.setGithubClientId(value);
      if (!mounted.current) return;
      showClientId(s);
      setStatus(await window.api.identity.status());
      void loadWorkspaceTokens();
    } catch (e) {
      if (mounted.current) setClientIdError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setClientIdBusy(false);
    }
  }

  async function load(): Promise<void> {
    setError(null);
    const err = await loadAccount(
      (opts) => window.api.identity.status(opts),
      (s) => mounted.current && setStatus(s)
    );
    if (err && mounted.current) setError(err);
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    void loadClientId();
    void loadWorkspaceTokens();
    void loadLifetime();
    const offGithub = window.api.github.onChanged((c) => {
      if (c.cause === 'readiness') void loadWorkspaceTokens();
    });
    return () => {
      mounted.current = false;
      offGithub();
      // Leaving the tab abandons a half-done sign-in.
      if (run.current) {
        stopRun();
        void window.api.identity.signInCancel();
      }
    };
  }, []);

  useEffect(() => {
    if (!flow) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [flow]);

  function stopRun(): void {
    const r = run.current;
    if (!r) return;
    r.cancelled = true;
    r.wake();
  }

  async function signIn(): Promise<void> {
    setError(null);
    setBusy(true);
    let f: SignInStart;
    try {
      f = await window.api.identity.signInStart();
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (!mounted.current) {
      void window.api.identity.signInCancel();
      return;
    }
    const r: ActiveRun = { cancelled: false, wake: () => {} };
    run.current = r;
    setFlow(f);
    setNow(Date.now());
    setSigningIn(true);
    const outcome = await driveSignIn(
      f,
      {
        now: () => Date.now(),
        poll: () => window.api.identity.signInPoll(),
        wait: (ms) =>
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, ms);
            r.wake = () => {
              clearTimeout(t);
              resolve();
            };
          })
      },
      r
    );
    if (run.current === r) run.current = null;
    if (!mounted.current) return;
    setSigningIn(false);
    setFlow(null);
    if (outcome.kind === 'done') {
      setStatus(outcome.status);
      setError(null);
    } else if (outcome.kind === 'error') {
      setError(outcome.message);
    }
  }

  async function cancel(): Promise<void> {
    stopRun();
    setFlow(null);
    try {
      await window.api.identity.signInCancel();
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    }
  }

  async function signOut(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await window.api.identity.signOut();
      const s = await window.api.identity.status();
      if (mounted.current) setStatus(s);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function copyCode(): Promise<void> {
    if (!flow) return;
    try {
      await window.api.clipboard.write(flow.userCode);
    } catch {
      return;
    }
    setCopied(true);
    setTimeout(() => mounted.current && setCopied(false), 1500);
  }

  if (!status) {
    return (
      <div className="new-tab account-tab" role="tabpanel">
        {error ? (
          <>
            <div className="form-hint error-text">{error}</div>
            <button type="button" className="btn" onClick={() => void load()}>
              Retry
            </button>
          </>
        ) : (
          <p className="setting-desc">Loading…</p>
        )}
      </div>
    );
  }

  const controls = accountControls({ busy, signingIn });
  const sso = status.signedIn ? ssoPrompt(status.sso) : null;
  const pkg = packagesNote(status.signedIn, status.packagesAccess);
  const who = status.identity;
  const avatar = who ? accountAvatar(who) : null;
  const field = clientId ? clientIdField(clientId) : null;
  const draftError = field && !field.readOnly ? clientIdDraftError(clientIdDraft) : null;
  const canSaveClientId =
    !!field && !field.readOnly && !clientIdBusy && draftError === null && clientIdDraft.trim() !== '' && clientIdDraft.trim() !== field.initial;
  const kindNotice = clientIdKindNotice(clientId?.value ?? null);
  const secretDraftError = clientSecretDraftError(secretDraft);
  const secretSaved = clientSecretLine(secret);
  const canSaveSecret = !!clientId?.value && !secretBusy && secretDraft.trim() !== '' && secretDraftError === null;
  const lifetimeDraftParsed = lifetimeFromDraft(lifetimeDraft);

  return (
    <div className="new-tab account-tab" role="tabpanel">
      <div className="settings-section">
        <div className="settings-section-header">GitHub</div>

        {field && (
          <div className="client-id-block">
            <div className="setting-title">GitHub sign-in</div>
            {field.note && <p className="setting-desc">{field.note}</p>}
            <label className="setting-desc client-id-label" htmlFor="setting-github-client-id">
              GitHub App client ID
            </label>
            <div className="input-with-button">
              <input
                id="setting-github-client-id"
                value={clientIdDraft}
                onChange={(e) => setClientIdDraft(e.target.value)}
                placeholder={field.placeholder}
                readOnly={field.readOnly}
                disabled={clientIdBusy}
                spellCheck={false}
                aria-invalid={draftError !== null}
              />
              {!field.readOnly && (
                <>
                  <button type="button" onClick={() => void saveClientId(clientIdDraft)} disabled={!canSaveClientId}>
                    Save
                  </button>
                  <button type="button" onClick={() => void saveClientId(null)} disabled={clientIdBusy || clientId?.source !== 'config'}>
                    Clear
                  </button>
                </>
              )}
            </div>
            {field.override && (
              <p className="setting-desc client-id-override">
                Set by <code>{GITHUB_CLIENT_ID_ENV}</code>; the environment variable takes precedence.
              </p>
            )}
            {!field.readOnly && status.signedIn && (
              <p className="setting-desc">A saved client ID applies the next time you sign in.</p>
            )}
            {draftError && <div className="form-hint error-text">{draftError}</div>}
          </div>
        )}
        {clientIdError && <div className="form-hint error-text">{clientIdError}</div>}
        {kindNotice && <p className="setting-desc account-notice gh-client-kind">{kindNotice}</p>}

        {clientId?.value && (
          <div className="client-secret-block">
            <label className="setting-desc client-id-label" htmlFor="setting-github-client-secret">
              Client secret
            </label>
            <div className="input-with-button">
              <input
                id="setting-github-client-secret"
                type="password"
                value={secretDraft}
                onChange={(e) => setSecretDraft(e.target.value)}
                placeholder={secret?.saved ? 'Paste a new secret to replace the saved one' : "The GitHub App's client secret"}
                disabled={secretBusy}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={secretDraftError !== null}
              />
              <button type="button" onClick={() => void saveSecret(false)} disabled={!canSaveSecret}>
                Save
              </button>
              <button type="button" onClick={() => void saveSecret(true)} disabled={secretBusy || !secret?.saved}>
                Clear
              </button>
            </div>
            {secretSaved && <p className="setting-desc gh-secret-saved">{secretSaved}</p>}
            <p className="setting-desc">
              Lets workspaces get per-operation tokens that act as you, limited to one repository. Kept in this computer's secret
              storage; never shown again and never sent to a workspace.
            </p>
            {secretDraftError && <div className="form-hint error-text">{secretDraftError}</div>}
            {secretError && <div className="form-hint error-text">{secretError}</div>}
            {readiness && (
              <p className={`setting-desc gh-workspace-readiness${readiness.ok ? '' : ' account-notice'}`}>
                {readiness.ok
                  ? `Workspace git and gh act as @${readiness.login}. GitHub's audit log shows their actions as you, via the GitHub App.`
                  : `Workspaces: ${readiness.message}`}
              </p>
            )}
            {readiness?.permissionWarnings?.map((w) => (
              <p key={w.account} className="setting-desc account-notice gh-permission-warning">
                {w.message}
              </p>
            ))}
            {lifetime && (
              <div className="gh-lifetime-block">
                <span className="setting-desc client-id-label">Workspace token lifetime</span>
                <GithubTokenLifetimeFields
                  idPrefix="setting-github-lifetime"
                  draft={lifetimeDraft}
                  onDraft={setLifetimeDraft}
                  inherited={resolveGithubTokenLifetime(undefined, undefined)}
                  inheritedLabel="default"
                  disabled={lifetimeBusy}
                />
                <div className="input-with-button">
                  <button
                    type="button"
                    onClick={() => void saveLifetime(false)}
                    disabled={lifetimeBusy || !lifetimeDraftParsed.ok || (lifetimeDraftParsed.ok && sameLifetime(lifetimeDraftParsed.value, lifetime.global))}
                  >
                    Save
                  </button>
                  <button type="button" onClick={() => void saveLifetime(true)} disabled={lifetimeBusy || sameLifetime(lifetime.global, {})}>
                    Reset
                  </button>
                </div>
                <p className="setting-desc">
                  A token is revoked this long after it's issued, even if its git or gh command is still running. An agent that
                  expects a longer operation can ask for more with <code>CLAUDE_FLEET_GH_TOKEN_MINUTES</code>; up to the second
                  value is granted at once, longer asks you. A workspace can override both under Edit workspace → GitHub access.
                </p>
                {!lifetimeDraftParsed.ok && <div className="form-hint error-text">{lifetimeDraftParsed.error}</div>}
                {lifetimeError && <div className="form-hint error-text">{lifetimeError}</div>}
              </div>
            )}
          </div>
        )}

        {status.signedIn && who && (
          <div className="account-card">
            {avatar && <img className="account-avatar" src={avatar} alt="" width={40} height={40} referrerPolicy="no-referrer" />}
            <div className="account-who">
              <div className="account-name">{who.displayName}</div>
              <div className="account-login">@{who.login}</div>
            </div>
            {status.source === 'pat' ? (
              <button type="button" className="btn" onClick={() => onManageVault?.('GITHUB_TOKEN')} disabled={!onManageVault}>
                Manage in Vault
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => void signOut()} disabled={controls.signOutDisabled}>
                Sign out
              </button>
            )}
          </div>
        )}
        {status.signedIn && status.source === 'pat' && (
          <p className="setting-desc">Signed in with a personal access token (Vault).</p>
        )}
        {status.signedIn && who && who.teams.length > 0 && <p className="setting-desc">Teams: {who.teams.join(', ')}</p>}

        {status.configured && !status.signedIn && !flow && (
          <>
            <button type="button" className="btn primary" onClick={() => void signIn()} disabled={controls.signInDisabled}>
              Sign in with GitHub
            </button>
            <p className="setting-desc">
              Uses claude-fleet's own GitHub app (separate from the gh CLI). It asks for read:org (your teams) and
              read:packages (private ghcr.io loadouts).
            </p>
          </>
        )}
        {!status.signedIn && !flow && onManageVault && (
          <button type="button" className="btn" onClick={() => onManageVault('GITHUB_TOKEN')}>
            Use a personal access token instead
          </button>
        )}

        {flow && (
          <div className="device-flow">
            <p className="setting-desc">Enter this code on GitHub:</p>
            <div className="device-code" aria-label="Device code">
              {flow.userCode}
            </div>
            <div className="device-actions">
              <button type="button" className="btn" onClick={() => void copyCode()}>
                {copied ? 'Copied' : 'Copy'}
              </button>
              <a className="btn primary" href={flow.verificationUri} target="_blank" rel="noreferrer">
                Open github.com/login/device
              </a>
              <button type="button" className="btn" onClick={() => void cancel()} disabled={controls.cancelDisabled}>
                Cancel
              </button>
            </div>
            <p className="setting-desc">Waiting for GitHub. The code expires in {countdown(flow.expiresAt, now)}.</p>
          </div>
        )}

        {sso && (
          <p className="setting-desc account-sso">
            {sso.text}
            {sso.url && (
              <>
                {' '}
                <a href={sso.url} target="_blank" rel="noreferrer">
                  Authorise on GitHub
                </a>
              </>
            )}
          </p>
        )}
        {pkg && <p className="setting-desc">{pkg}</p>}
        {!status.persisted && (
          <p className="setting-desc">Secret storage isn't available on this system, so your sign-in lasts until the app quits.</p>
        )}
        {status.notice && <p className="setting-desc account-notice">{status.notice}</p>}
        {status.signedIn && status.source !== 'pat' && (
          <p className="setting-desc">
            Sign out removes the token from this computer and revokes workspace tokens issued from it. To revoke the sign-in
            on GitHub too, use GitHub Settings → Applications.
          </p>
        )}
        {error && <div className="form-hint error-text">{error}</div>}
      </div>
      <AwsAccountSection />
      <AwsRolesCatalog />
    </div>
  );
}
