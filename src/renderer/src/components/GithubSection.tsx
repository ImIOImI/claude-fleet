// Observability rail → GitHub: a container workspace's access rules, the GitHub
// user its tokens act as, and token usage. Read-only; Manage… opens the edit form.
import { useEffect, useState } from 'react';
import type { GithubAccess, GithubReadiness, GithubWorkspaceAccessView } from '../../../preload';
import { liveRules } from '../../../preload/githubTokenTypes';
import { RAIL_REFRESH_MS, actingAsLine, expiresLabel, lastUsedLine, levelLabel, outstandingLine, railAccess, readinessBlock, tokensLine } from '../githubAccessView';

interface Props {
  workspaceId: string;
  /** The manifest's access, shown until the usage row loads; a change refetches it. */
  access: GithubAccess;
  onManage: () => void;
  onOpenSettings: () => void;
}

export function GithubSection({ workspaceId, access, onManage, onOpenSettings }: Props) {
  const [loaded, setLoaded] = useState<{ workspaceId: string; view: GithubWorkspaceAccessView | null } | null>(null);
  const [readiness, setReadiness] = useState<GithubReadiness | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const accessKey = JSON.stringify(access);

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
    const loadReadiness = (): void => {
      window.api.github.readiness().then(
        (r) => {
          if (current) setReadiness(r);
        },
        () => undefined
      );
    };
    load();
    loadReadiness();
    const off = window.api.github.onChanged((c) => {
      if (c.cause === 'readiness') {
        loadReadiness();
        load();
      } else if (c.workspaceId === workspaceId) load();
    });
    const t = setInterval(load, RAIL_REFRESH_MS);
    return () => {
      current = false;
      off();
      clearInterval(t);
    };
  }, [workspaceId, accessKey]);

  const view = railAccess(loaded, workspaceId);
  const rules = view?.rules ?? liveRules(access, now);
  const blocked = readinessBlock(readiness);
  const actingAs = actingAsLine(readiness);
  const outstanding = view ? outstandingLine(view.outstanding) : null;

  return (
    <section className="obs-section gh-section">
      <div className="obs-section-title aws-title">
        <span>GitHub</span>
      </div>
      <div className="obs-ws-card">
        {blocked && (
          <div className="aws-signin">
            <span>git and gh can't get tokens in this workspace. {blocked}</span>
            <button type="button" className="aws-linkbtn gh-settings-link" onClick={onOpenSettings}>
              Open Settings → Account
            </button>
          </div>
        )}
        {actingAs && <div className="gh-acting-as">{actingAs}</div>}
        <ul className="gh-repo-list" aria-label="GitHub repositories">
          {rules.map((r, i) => (
            <li key={`${r.pattern}-${i}`} className="gh-repo">
              <span>{r.pattern}</span>
              <span className="gh-repo-meta">
                {[r.public && 'public', r.private && 'private'].filter(Boolean).join('+')} · {levelLabel(r.level)}
                {r.expiresAt !== null && <span className="gh-exp tmp"> · {expiresLabel(r, now)}</span>}
              </span>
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
      <div className="aws-hint">Each git or gh operation gets its own token that acts as you, revoked when it ends.</div>
    </section>
  );
}
