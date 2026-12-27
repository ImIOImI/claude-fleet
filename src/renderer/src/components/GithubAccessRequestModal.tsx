// The popup for an agent's GitHub access request: workspace and tab, repo and
// its visibility, the operation and level, the agent's reason; the user picks
// a duration, a level and a scope, then Allow or Deny. The git/gh command waits
// on the answer.
import { useEffect, useState } from 'react';
import type { GithubAccessLevel, GithubAccessRequestView, GithubGrantDuration } from '../../../preload';
import { DEFAULT_GITHUB_GRANT_DURATION, GITHUB_GRANT_DURATIONS } from '../../../preload/githubTokenTypes';
import { ANSWER_ARM_MS, CI_LEVEL_WARNING, LEVELS, allowLabel, isCautionLevel, levelLabel, scopeLabel, timeoutLine } from '../githubAccessView';
import { ModalBackdrop } from './ModalBackdrop';

interface Props {
  request: GithubAccessRequestView;
  /** Requests waiting behind this one. */
  more: number;
}

export function GithubAccessRequestModal({ request, more }: Props) {
  const [duration, setDuration] = useState<GithubGrantDuration>(DEFAULT_GITHUB_GRANT_DURATION);
  const [level, setLevel] = useState<GithubAccessLevel>(request.level);
  const [scope, setScope] = useState<'repo' | 'owner'>('repo');
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setDuration(DEFAULT_GITHUB_GRANT_DURATION);
    setLevel(request.level);
    setScope('repo');
    setError(null);
  }, [request.id]);

  // The agent picks what shows next and can raise a pending level: a click already in flight must not answer it.
  useEffect(() => {
    setArmed(false);
    const t = setTimeout(() => setArmed(true), ANSWER_ARM_MS);
    return () => clearTimeout(t);
  }, [request.id, request.level]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const owner = request.repo.slice(0, request.repo.indexOf('/'));

  async function answer(allow: boolean): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await window.api.github.answerAccessRequest(request.id, allow ? { allow: true, duration, level, scope } : { allow: false });
    } catch (e) {
      setError(String(e).replace(/^Error: (?:Error invoking remote method '[^']+': )?(?:Error: )?/, ''));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="gh-req-layer">
      <ModalBackdrop>
        <div className="modal gh-req" role="dialog" aria-labelledby="gh-req-title" aria-describedby="gh-req-who">
          <h2 id="gh-req-title">
            GitHub access request <span className="gh-req-badge">waiting</span>
            {more > 0 && <span className="gh-req-more">+{more} more</span>}
          </h2>
          <div className="gh-req-who" id="gh-req-who">
            Workspace <b>{request.workspaceName}</b>
            {request.tabName && <> (tab “{request.tabName}”)</>} wants to use
          </div>
          <div className="gh-req-repo">
            <span className="gh-req-name">
              {request.repo}
              {request.visibility && <span className={`gh-vis ${request.visibility}`}>{request.visibility}</span>}
            </span>
            <span className="gh-req-op">
              {request.op} · {levelLabel(request.level).toLowerCase()}
            </span>
          </div>
          {request.reason && (
            <div className="gh-req-reason">
              <span className="k">Agent's reason</span>
              {request.reason}
            </div>
          )}
          <div>
            <div className="gh-req-lbl">Allow for</div>
            <div className="gh-req-dur" role="radiogroup" aria-label="Duration">
              {GITHUB_GRANT_DURATIONS.map((d) => (
                <button
                  key={d.value}
                  type="button"
                  role="radio"
                  aria-checked={duration === d.value}
                  className={[d.value === 'forever' ? 'forever' : '', duration === d.value ? 'on' : ''].filter(Boolean).join(' ') || undefined}
                  disabled={busy}
                  onClick={() => setDuration(d.value)}
                >
                  {d.label}
                </button>
              ))}
            </div>
          </div>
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
          {isCautionLevel(level) && <div className="gh-caution">{CI_LEVEL_WARNING}</div>}
          {error && <div className="form-hint error-text">{error}</div>}
          <div className="gh-req-foot">
            <span className="form-hint">{timeoutLine(request.timeoutAt, now)}</span>
            <div className="gh-req-acts">
              <button type="button" className="btn danger" disabled={busy || !armed} onClick={() => void answer(false)}>
                Deny
              </button>
              <button type="button" className="btn primary" disabled={busy || !armed} onClick={() => void answer(true)}>
                {allowLabel(duration)}
              </button>
            </div>
          </div>
        </div>
      </ModalBackdrop>
    </div>
  );
}
