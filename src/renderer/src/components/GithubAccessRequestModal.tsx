// The popup for an agent's GitHub access request: workspace and tab, repo and
// its visibility, the operation and level, the agent's reason; the user picks
// a duration, a level and a scope, then Allow or Deny. The git/gh command waits
// on the answer.
import { useEffect, useState } from 'react';
import type { GithubAccessLevel, GithubAccessRequestView, GithubGrantDuration } from '../../../preload';
import { DEFAULT_GITHUB_GRANT_DURATION } from '../../../preload/githubTokenTypes';
import { CI_LEVEL_WARNING, LEVELS, allowLabel, isCautionLevel, levelLabel, scopeLabel, timeoutLine } from '../githubAccessView';
import { AccessRequestShell, useAccessRequestPopup } from './AccessRequestShell';

interface Props {
  request: GithubAccessRequestView;
  /** Requests waiting behind this one. */
  more: number;
}

export function GithubAccessRequestModal({ request, more }: Props) {
  const [duration, setDuration] = useState<GithubGrantDuration>(DEFAULT_GITHUB_GRANT_DURATION);
  const [level, setLevel] = useState<GithubAccessLevel>(request.level);
  const [scope, setScope] = useState<'repo' | 'owner'>('repo');
  const { busy, armed, error, setError, now, run } = useAccessRequestPopup(`${request.id}\n${request.level}`);

  useEffect(() => {
    setDuration(DEFAULT_GITHUB_GRANT_DURATION);
    setLevel(request.level);
    setScope('repo');
    setError(null);
  }, [request.id]);

  const owner = request.repo.slice(0, request.repo.indexOf('/'));

  const answer = (allow: boolean): Promise<void> =>
    run(() => window.api.github.answerAccessRequest(request.id, allow ? { allow: true, duration, level, scope } : { allow: false }));

  return (
    <AccessRequestShell
      titleId="gh-req-title"
      whoId="gh-req-who"
      title="GitHub access request"
      more={more}
      who={
        <>
          Workspace <b>{request.workspaceName}</b>
          {request.tabName && <> (tab “{request.tabName}”)</>} wants to use
        </>
      }
      target={
        <div className="gh-req-repo">
          <span className="gh-req-name">
            {request.repo}
            {request.visibility && <span className={`gh-vis ${request.visibility}`}>{request.visibility}</span>}
          </span>
          <span className="gh-req-op">
            {request.op} · {levelLabel(request.level).toLowerCase()}
          </span>
        </div>
      }
      reason={
        request.reason && (
          <div className="gh-req-reason">
            <span className="k">Agent's reason</span>
            {request.reason}
          </div>
        )
      }
      duration={duration}
      onDuration={setDuration}
      afterDuration={
        <div className="gh-req-row">
          <div>
            <div className="gh-req-lbl">Access</div>
            <span className="gh-seg" role="radiogroup" aria-label="Access">
              {LEVELS.map((l) => (
                <button
                  key={l.value}
                  type="button"
                  role="radio"
                  aria-checked={level === l.value}
                  className={[isCautionLevel(l.value) ? 'caution' : '', level === l.value ? 'on' : ''].filter(Boolean).join(' ') || undefined}
                  disabled={busy}
                  onClick={() => setLevel(l.value)}
                >
                  {l.label}
                </button>
              ))}
            </span>
          </div>
          <div className="gh-req-scope" role="radiogroup" aria-label="Applies to">
            <div className="gh-req-lbl">Applies to</div>
            <label>
              <input type="radio" name="gh-req-scope" checked={scope === 'repo'} disabled={busy} onChange={() => setScope('repo')} />
              <span className="mono">{request.repo}</span>
            </label>
            <label>
              <input type="radio" name="gh-req-scope" checked={scope === 'owner'} disabled={busy} onChange={() => setScope('owner')} />
              <span className="mono">{owner}/*</span>
              <span className="form-hint">{scopeLabel(request.ownerScope, owner)}</span>
            </label>
          </div>
        </div>
      }
      caution={isCautionLevel(level) && <div className="gh-caution">{CI_LEVEL_WARNING}</div>}
      error={error}
      footHint={timeoutLine(request.timeoutAt, now)}
      allowLabel={allowLabel(duration)}
      busy={busy}
      armed={armed}
      onAnswer={(allow) => void answer(allow)}
    />
  );
}
