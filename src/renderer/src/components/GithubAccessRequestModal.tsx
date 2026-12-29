// The popup for an agent's GitHub access request: workspace and tab, repo and
// its visibility, the operation and level, the agent's reason; the user picks
// a duration, a level and a scope, then Allow or Deny. The git/gh command waits
// on the answer.
import { useEffect, useState } from 'react';
import type { GithubAccessLevel, GithubAccessRequestView, GithubGrantDuration } from '../../../preload';
import { DEFAULT_GITHUB_GRANT_DURATION } from '../../../preload/githubTokenTypes';
import { CI_LEVEL_WARNING, LEVELS, allowLabel, isCautionLevel, levelLabel, scopeLabel, timeoutLine } from '../githubAccessView';
import { AccessRequestShell, useAccessRequestPopup } from './AccessRequestShell';
import { minutesLabel } from '../githubTokenLifetimeView';

interface Props {
  request: GithubAccessRequestView;
  /** Requests waiting behind this one. */
  more: number;
}

export function GithubAccessRequestModal({ request, more }: Props) {
  return request.kind === 'lifetime' ? <LifetimeRequest request={request} more={more} /> : <AccessRequest request={request} more={more} />;
}

/** The longer-token note both kinds show: what was asked for and what agents get without asking. */
function lifetimeLine(l: { minutes: number; maxMinutes: number }): string {
  return `Asks for one token that lasts ${minutesLabel(l.minutes)}. This workspace's agents get up to ${minutesLabel(l.maxMinutes)} without asking; Allow approves this one token only.`;
}

/** The repo is covered; only a token longer than the workspace's agent maximum is asked for. */
function LifetimeRequest({ request, more }: Props) {
  const { busy, armed, error, now, run } = useAccessRequestPopup(`${request.id}\n${request.lifetime?.minutes}`);
  const l = request.lifetime ?? { minutes: 0, maxMinutes: 0 };
  return (
    <AccessRequestShell
      titleId="gh-req-title"
      whoId="gh-req-who"
      title="GitHub token lifetime request"
      more={more}
      who={
        <>
          Workspace <b>{request.workspaceName}</b>
          {request.tabName && <> (tab “{request.tabName}”)</>} wants a longer token for
        </>
      }
      target={
        <div className="gh-req-repo">
          <span className="gh-req-name">{request.repo}</span>
          <span className="gh-req-op">
            {request.op} · {minutesLabel(l.minutes)}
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
      afterDuration={<p className="form-hint gh-req-lifetime">{lifetimeLine(l)}</p>}
      error={error}
      footHint={timeoutLine(request.timeoutAt, now)}
      allowLabel={`Allow one ${minutesLabel(l.minutes)} token`}
      busy={busy}
      armed={armed}
      onAnswer={(allow) => void run(() => window.api.github.answerAccessRequest(request.id, allow ? { allow: true, lifetime: true } : { allow: false }))}
    />
  );
}

function AccessRequest({ request, more }: Props) {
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
      caution={
        <>
          {request.lifetime && <p className="form-hint gh-req-lifetime">{lifetimeLine(request.lifetime)}</p>}
          {isCautionLevel(level) && <div className="gh-caution">{CI_LEVEL_WARNING}</div>}
        </>
      }
      error={error}
      footHint={timeoutLine(request.timeoutAt, now)}
      allowLabel={allowLabel(duration)}
      busy={busy}
      armed={armed}
      onAnswer={(allow) => void answer(allow)}
    />
  );
}
