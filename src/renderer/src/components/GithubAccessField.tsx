// Workspace form → GitHub access: explicit owner/repo list plus a level ceiling.
// Saved by the parent through github:setWorkspaceAccess.
import { useEffect, useState } from 'react';
import type { GithubAccessLevel, GithubReadiness } from '../../../preload';
import { LEVELS, addRepo, readinessBlock, removeRepo } from '../githubAccessView';

interface Props {
  repositories: string[];
  level: GithubAccessLevel;
  onChange: (repositories: string[], level: GithubAccessLevel) => void;
  disabled: boolean;
  onOpenSettings?: () => void;
}

export function GithubAccessField({ repositories, level, onChange, disabled, onOpenSettings }: Props) {
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<GithubReadiness | null>(null);

  useEffect(() => {
    let live = true;
    const load = (): void => {
      window.api.github.readiness().then(
        (r) => live && setReadiness(r),
        () => undefined
      );
    };
    load();
    const off = window.api.github.onChanged((c) => {
      if (c.cause === 'readiness') load();
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  const blocked = readinessBlock(readiness);

  function add(): void {
    const r = addRepo(repositories, draft);
    setError(r.error);
    if (r.error) return;
    setDraft('');
    onChange(r.list, level);
  }

  return (
    <div className="form-row gh-access-field" id="ws-github-access">
      <span className="form-label">GitHub access</span>
      {blocked && (
        <span className="form-hint account-notice">
          git and gh can't get tokens yet. {blocked}
          {onOpenSettings && (
            <>
              {' '}
              <button type="button" className="aws-linkbtn" onClick={onOpenSettings}>
                Open Settings
              </button>
            </>
          )}
        </span>
      )}
      <div className="aws-picker gh-access-box">
        <div className="gh-repos" role="list" aria-label="GitHub repositories">
          {repositories.length === 0 && <span className="form-hint">None. This workspace gets no GitHub tokens.</span>}
          {repositories.map((r) => (
            <span key={r} role="listitem" className="aws-chip on gh-repo-chip">
              {r}
              <button
                type="button"
                className="aws-chip-btn"
                disabled={disabled}
                onClick={() => onChange(removeRepo(repositories, r), level)}
                aria-label={`Remove ${r}`}
                title="Remove"
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <div className="gh-repo-add">
          <input
            aria-label="Add repository"
            value={draft}
            placeholder="owner/repo"
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
          <button type="button" className="btn" disabled={disabled || draft.trim() === ''} onClick={add}>
            Add
          </button>
          <select
            aria-label="GitHub access level"
            value={level}
            disabled={disabled}
            onChange={(e) => onChange(repositories, e.target.value as GithubAccessLevel)}
          >
            {LEVELS.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      {error && <span className="form-hint error-text">{error}</span>}
      <span className="form-hint">
        Each git or gh operation gets its own token that acts as you, limited to one repository and revoked when the operation ends.
        GITHUB_TOKEN and GH_TOKEN are removed from this workspace.
      </span>
    </div>
  );
}
