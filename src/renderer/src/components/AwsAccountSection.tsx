// Settings › Account › AWS: IAM Identity Center sign-in, sign-out and the
// sign-in settings. Sees only AwsStatus / AwsSettingsView.
import { useEffect, useRef, useState } from 'react';
import type { AwsSettingsView, AwsSignInSettings, AwsSignInStart, AwsStatus } from '../../../preload';
import { accountControls, countdown, driveSignIn, parseIdentityError, type SignInRun } from '../accountView';
import { EMPTY_AWS_DRAFT, canSaveDraft, draftSignsOut, sessionLine, signInPage, trimDraft } from '../awsAccountView';

interface ActiveRun extends SignInRun {
  wake: () => void;
}

const FIELDS: Array<{ key: keyof AwsSignInSettings; label: string; placeholder: string }> = [
  { key: 'startUrl', label: 'Start URL', placeholder: 'https://d-0000000000.awsapps.com/start' },
  { key: 'ssoRegion', label: 'SSO region', placeholder: 'us-east-1' },
  { key: 'baseAccountId', label: 'Base account', placeholder: '111122223333' },
  { key: 'basePermissionSet', label: 'Base permission set', placeholder: 'FleetWorkspaceBase' }
];

function signInFields(s: AwsSettingsView): AwsSignInSettings {
  return { startUrl: s.startUrl, ssoRegion: s.ssoRegion, baseAccountId: s.baseAccountId, basePermissionSet: s.basePermissionSet };
}

export function AwsAccountSection() {
  const [status, setStatus] = useState<AwsStatus | null>(null);
  const [saved, setSaved] = useState<AwsSignInSettings>(EMPTY_AWS_DRAFT);
  const [draft, setDraft] = useState<AwsSignInSettings>(EMPTY_AWS_DRAFT);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [flow, setFlow] = useState<AwsSignInStart | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const run = useRef<ActiveRun | null>(null);
  const mounted = useRef(true);

  async function loadStatus(refresh: boolean): Promise<void> {
    try {
      const s = await window.api.aws.status({ refresh });
      if (mounted.current) setStatus(s);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    }
  }

  async function loadSettings(): Promise<void> {
    try {
      const s = signInFields(await window.api.aws.getSettings());
      if (!mounted.current) return;
      setSaved(s);
      setDraft(s);
      if (Object.values(s).some((v) => v === '')) setSettingsOpen(true);
    } catch (e) {
      if (mounted.current) setSettingsError(parseIdentityError(e).message);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void loadStatus(false).then(() => loadStatus(true));
    void loadSettings();
    const off = window.api.aws.onChanged(() => void loadStatus(false));
    return () => {
      mounted.current = false;
      off();
      // Leaving the tab abandons a half-done sign-in.
      if (run.current) {
        stopRun();
        void window.api.aws.signInCancel();
      }
    };
  }, []);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), flow ? 1000 : 60_000);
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
    let f: AwsSignInStart;
    try {
      f = await window.api.aws.signInStart();
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
      return;
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (!mounted.current) {
      void window.api.aws.signInCancel();
      return;
    }
    const r: ActiveRun = { cancelled: false, wake: () => {} };
    run.current = r;
    setFlow(f);
    setNow(Date.now());
    setSigningIn(true);
    const outcome = await driveSignIn<AwsStatus>(
      f,
      {
        now: () => Date.now(),
        poll: () => window.api.aws.signInPoll(),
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
      await window.api.aws.signInCancel();
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    }
  }

  async function signOut(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await window.api.aws.signOut();
      await loadStatus(false);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function saveSettings(): Promise<void> {
    setSaving(true);
    setSettingsError(null);
    try {
      const s = signInFields(await window.api.aws.putSettings(trimDraft(draft)));
      if (!mounted.current) return;
      setSaved(s);
      setDraft(s);
      await loadStatus(false);
    } catch (e) {
      if (mounted.current) setSettingsError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setSaving(false);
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

  const controls = accountControls({ busy, signingIn });
  const canSave = !saving && !signingIn && canSaveDraft(draft, saved);
  const signsOut = !!status?.signedIn && draftSignsOut(draft, saved);

  return (
    <div className="settings-section aws-account">
      <div className="settings-section-header">AWS</div>

      {status?.signedIn && (
        <div className="account-card">
          <div className="account-avatar aws-avatar" aria-hidden="true">
            AWS
          </div>
          <div className="account-who">
            <div className="account-name">
              <span className="account-dot" aria-hidden="true" />
              {status.username ?? 'Signed in'}
            </div>
            <div className="account-login">IAM Identity Center · you signed in with Microsoft</div>
            <div className="account-meta">
              base: {saved.basePermissionSet} @ {saved.baseAccountId} · {sessionLine(status.sessionExpiresAt, now)}
            </div>
          </div>
          <button type="button" className="btn" onClick={() => void signOut()} disabled={controls.signOutDisabled}>
            Sign out
          </button>
        </div>
      )}

      {status && !status.signedIn && !flow && (
        <>
          <button type="button" className="btn primary" onClick={() => void signIn()} disabled={!status.configured || controls.signInDisabled}>
            Sign in to AWS
          </button>
          <p className="setting-desc">
            {status.configured
              ? 'Signs claude-fleet in to AWS IAM Identity Center, which sends you to Microsoft. Container workspaces get credentials only for the roles you assign them.'
              : 'Fill in the sign-in settings below to sign in to AWS IAM Identity Center.'}
          </p>
        </>
      )}

      {flow && (
        <div className="device-flow">
          <p className="setting-desc">Enter this code on the AWS sign-in page. It redirects to Microsoft.</p>
          <div className="device-code" aria-label="Device code">
            {flow.userCode}
          </div>
          <div className="device-actions">
            <button type="button" className="btn" onClick={() => void copyCode()}>
              {copied ? 'Copied' : 'Copy'}
            </button>
            <a className="btn primary" href={signInPage(flow)} target="_blank" rel="noreferrer">
              Open sign-in page
            </a>
            <button type="button" className="btn" onClick={() => void cancel()} disabled={controls.cancelDisabled}>
              Cancel
            </button>
          </div>
          <p className="setting-desc">Waiting for AWS. The code expires in {countdown(flow.expiresAt, now)}.</p>
        </div>
      )}

      {status && !status.persisted && (
        <p className="setting-desc">Secret storage isn't available on this system, so your AWS sign-in lasts until the app quits.</p>
      )}
      {status?.notice && <p className="setting-desc account-notice">{status.notice}</p>}
      {error && <div className="form-hint error-text">{error}</div>}

      <details className="form-disclosure aws-signin-settings" open={settingsOpen} onToggle={(e) => setSettingsOpen(e.currentTarget.open)}>
        <summary>Sign-in settings</summary>
        <div className="aws-settings-grid">
          {FIELDS.map((f) => (
            <div className="form-row" key={f.key}>
              <label htmlFor={`aws-${f.key}`}>{f.label}</label>
              <input
                id={`aws-${f.key}`}
                value={draft[f.key]}
                placeholder={f.placeholder}
                onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                disabled={saving}
                spellCheck={false}
                autoComplete="off"
              />
            </div>
          ))}
        </div>
        <p className="setting-desc">
          Workspaces never get the base permission set's credentials. They only get credentials for roles assumed from it.
        </p>
        {signsOut && <p className="setting-desc account-notice">Saving a new start URL or region signs you out of AWS.</p>}
        <div className="aws-settings-actions">
          <button type="button" className="btn primary" onClick={() => void saveSettings()} disabled={!canSave}>
            Save sign-in settings
          </button>
        </div>
        {settingsError && <div className="form-hint error-text">{settingsError}</div>}
      </details>
    </div>
  );
}
