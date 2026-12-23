// Observability rail → GitHub: a container workspace's repositories, level and
// token usage. Read-only; Manage… opens the edit form.
import { useEffect, useState } from 'react';
import type { GithubAccess, GithubAppStatus, GithubWorkspaceAccessView } from '../../../preload';
import { RAIL_REFRESH_MS, lastUsedLine, levelLabel, outstandingLine, railAccess, railAppState, tokensLine } from '../githubAccessView';

interface Props {
  workspaceId: string;
  /** The manifest's access, shown until the usage row loads; a change refetches it. */
  access: GithubAccess;
  onManage: () => void;
  onOpenSettings: () => void;
}

export function GithubSection({ workspaceId, access, onManage, onOpenSettings }: Props) {
  const [loaded, setLoaded] = useState<{ workspaceId: string; view: GithubWorkspaceAccessView | null } | null>(null);
  const [app, setApp] = useState<GithubAppStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const accessKey = `${access.level}\n${access.repositories.join('\n')}`;

  useEffect(() => {
    let current = true;
    const load = (): void => {
      setNow(Date.now());
      window.api.github.workspaceAccess(workspaceId).then(
        (v) => {
          if (current) setLoaded({ workspaceId, view: v });
        },
        () => undefined
      );
    };
    const loadApp = (): void => {
      window.api.githubApp.status().then(
        (s) => {
          if (current) setApp(s);
        },
        () => undefined
      );
    };
    load();
    loadApp();
    const offAccess = window.api.github.onChanged((c) => {
      if (c.workspaceId === workspaceId) load();
    });
    const offApp = window.api.githubApp.onChanged(() => {
      loadApp();
      load();
    });
    const t = setInterval(load, RAIL_REFRESH_MS);
    return () => {
      current = false;
      offAccess();
      offApp();
      clearInterval(t);
    };
  }, [workspaceId, accessKey]);

  const view = railAccess(loaded, workspaceId);
  const repos = view?.repositories ?? access.repositories;
  const level = view?.level ?? access.level;
  const appState = railAppState(app);
  const outstanding = view ? outstandingLine(view.outstanding) : null;

  return (
    <section className="obs-section gh-section">
      <div className="obs-section-title aws-title">
        <span>GitHub</span>
        <span className="gh-level">{levelLabel(level)}</span>
      </div>
      <div className="obs-ws-card">
        {appState && !appState.ok && (
          <div className="aws-signin">
            <span>The GitHub App isn't set up. git and gh can't get tokens in this workspace until it is.</span>
            <button type="button" className="aws-linkbtn gh-settings-link" onClick={onOpenSettings}>
              Set up in Settings → Account
            </button>
          </div>
        )}
        <ul className="gh-repo-list" aria-label="GitHub repositories">
          {repos.map((r) => (
            <li key={r} className="gh-repo">
              {r}
            </li>
          ))}
        </ul>
        <div className="gh-usage">
          {view ? (
            <>
              <span>{tokensLine(view.issuedLastHour)}</span>
              <span>{lastUsedLine(view.lastUsedAt, now)}</span>
              {outstanding && <span className="gh-outstanding">{outstanding}</span>}
            </>
          ) : (
            <span>…</span>
          )}
        </div>
        <div className="aws-foot">
          <span />
          <button type="button" className="aws-linkbtn" onClick={onManage}>
            Manage…
          </button>
        </div>
      </div>
      <div className="aws-hint">Each git or gh operation gets its own token, revoked when it ends.</div>
    </section>
  );
}
