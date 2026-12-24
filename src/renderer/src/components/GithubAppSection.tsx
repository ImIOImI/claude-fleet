// Settings › Account › GitHub App: the App that mints per-operation tokens for
// container workspaces. The private key goes to main once and is never shown back.
import { useEffect, useRef, useState } from 'react';
import type { GithubAppStatus } from '../../../preload';
import { parseIdentityError } from '../accountView';
import { appDraftDirty, appDraftError } from '../githubAccessView';

export function GithubAppSection() {
  const [status, setStatus] = useState<GithubAppStatus | null>(null);
  const [appId, setAppId] = useState('');
  const [pem, setPem] = useState('');
  const [pemFile, setPemFile] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const mounted = useRef(true);
  const fileInput = useRef<HTMLInputElement>(null);

  function show(s: GithubAppStatus): void {
    if (!mounted.current) return;
    setStatus(s);
  }

  useEffect(() => {
    mounted.current = true;
    const load = (): void => {
      window.api.githubApp.status().then(show, (e) => mounted.current && setError(parseIdentityError(e).message));
    };
    window.api.githubApp.status().then(
      (s) => {
        show(s);
        if (mounted.current) setAppId(s.appId ?? '');
      },
      (e) => mounted.current && setError(parseIdentityError(e).message)
    );
    const off = window.api.githubApp.onChanged(load);
    return () => {
      mounted.current = false;
      off();
    };
  }, []);

  useEffect(() => {
    if (!confirmClear) return;
    const t = setTimeout(() => setConfirmClear(false), 3000);
    return () => clearTimeout(t);
  }, [confirmClear]);

  async function run(fn: () => Promise<GithubAppStatus>, after?: (s: GithubAppStatus) => void): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const s = await fn();
      show(s);
      if (mounted.current) after?.(s);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function pickFile(f: File | undefined): void {
    if (!f) return;
    f.text().then(
      (text) => {
        if (!mounted.current) return;
        setPem(text);
        setPemFile(f.name);
      },
      () => mounted.current && setError(`Couldn't read ${f.name}.`)
    );
  }

  function forgetKeyDraft(): void {
    setPem('');
    setPemFile(null);
    setTried(false);
    if (fileInput.current) fileInput.current.value = '';
  }

  const configured = !!status?.configured;
  const draftError = appDraftError(appId, pem, configured);
  const dirty = appDraftDirty(appId, pem, status?.appId ?? null);

  function save(): void {
    setTried(true);
    if (draftError) return;
    const key = pem.trim();
    void run(
      () => window.api.githubApp.putSettings({ appId: appId.trim(), ...(key ? { privateKeyPem: key } : {}) }),
      (s) => {
        forgetKeyDraft();
        setAppId(s.appId ?? '');
      }
    );
  }

  return (
    <div className="settings-section gh-app">
      <div className="settings-section-header">GitHub App</div>
      <p className="setting-desc">
        Container workspaces with GitHub access get a short-lived token from this App for each git or gh operation. Install the
        App on every owner (user or organization) whose repositories your workspaces use.
      </p>

      {configured && status && (
        <div className="account-card gh-app-card">
          <div className="account-avatar aws-avatar gh-app-avatar" aria-hidden="true">
            App
          </div>
          <div className="account-who">
            <div className="account-name">
              <span className="account-dot" aria-hidden="true" />
              App ID {status.appId}
            </div>
            <div className="account-login">Private key saved</div>
            <div className="gh-owners" role="list" aria-label="Installed on">
              {status.installations.length === 0 ? (
                <span className="account-meta">Not installed on any owner yet.</span>
              ) : (
                status.installations.map((i) => (
                  <span key={i.id} role="listitem" className="gh-owner-chip">
                    {i.owner}
                  </span>
                ))
              )}
            </div>
          </div>
          <div className="gh-app-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => window.api.githubApp.refreshInstallations())}>
              Refresh installations
            </button>
            <button
              type="button"
              className={`btn${confirmClear ? ' danger' : ''}`}
              disabled={busy}
              onClick={() => {
                if (!confirmClear) {
                  setConfirmClear(true);
                  return;
                }
                setConfirmClear(false);
                void run(
                  () => window.api.githubApp.clear(),
                  () => {
                    forgetKeyDraft();
                    setAppId('');
                  }
                );
              }}
            >
              {confirmClear ? 'Clear App?' : 'Clear'}
            </button>
          </div>
        </div>
      )}
      {status?.notice && <p className="setting-desc account-notice">{status.notice}</p>}

      <div className="gh-app-form">
        <div className="form-row">
          <label htmlFor="gh-app-id">App ID</label>
          <input
            id="gh-app-id"
            value={appId}
            placeholder="123456"
            inputMode="numeric"
            onChange={(e) => setAppId(e.target.value)}
            disabled={busy}
            spellCheck={false}
            autoComplete="off"
          />
        </div>
        <div className="form-row">
          <label htmlFor="gh-app-key">Private key</label>
          {pemFile ? (
            <div className="gh-key-file">
              <span>{pemFile} ready to save</span>
              <button type="button" className="aws-linkbtn" onClick={forgetKeyDraft} disabled={busy}>
                Remove
              </button>
            </div>
          ) : (
            <textarea
              id="gh-app-key"
              className="gh-key-input"
              rows={4}
              value={pem}
              placeholder={configured ? 'Saved. Paste a new key to replace it.' : '-----BEGIN RSA PRIVATE KEY-----'}
              onChange={(e) => setPem(e.target.value)}
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
            />
          )}
          <div className="gh-key-pick">
            <button type="button" className="aws-linkbtn" disabled={busy} onClick={() => fileInput.current?.click()}>
              Choose .pem file…
            </button>
            <input
              ref={fileInput}
              type="file"
              accept=".pem,application/x-pem-file"
              hidden
              aria-label="Private key file"
              onChange={(e) => pickFile(e.target.files?.[0])}
            />
          </div>
        </div>
        <p className="setting-desc">The key is kept in this computer's secret storage. Workspaces never see it.</p>
        <div className="aws-settings-actions">
          <button type="button" className="btn primary" disabled={busy || !dirty} onClick={save}>
            Save
          </button>
        </div>
        {tried && draftError && dirty && <div className="form-hint error-text">{draftError}</div>}
        {error && <div className="form-hint error-text">{error}</div>}
      </div>
    </div>
  );
}
