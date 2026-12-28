// Workspace form → GitHub access: a rules table (pattern, Public/Private
// toggles, level, expiry) plus the policy for repos no rule covers. Saved by
// the parent through github:setWorkspaceAccess; temporary rows are revoked here
// at once through github:revokeGrant.
import { Fragment, useEffect, useState } from 'react';
import type { GithubAccessLevel, GithubReadiness, GithubRequestPolicy, GithubRule, GithubRuleCoverage } from '../../../preload';
import { isWildcardPattern, togglesAllow } from '../../../preload/githubTokenTypes';
import {
  ALLOW_READ_HINT,
  CI_LEVEL_WARNING,
  EMPTY_DRAFT,
  LEVELS,
  POLICIES,
  addRule,
  checkedLine,
  coverCounts,
  coverParts,
  coverTotal,
  expiresLabel,
  isCautionLevel,
  normalizePattern,
  readinessBlock,
  removeRule,
  rulesError,
  updateRule,
  type RuleDraft
} from '../githubAccessView';

interface Props {
  /** Null while creating: temporary rows only exist on saved workspaces. */
  workspaceId: string | null;
  rules: GithubRule[];
  requests: GithubRequestPolicy;
  onChange: (rules: GithubRule[], requests: GithubRequestPolicy) => void;
  disabled: boolean;
  onOpenSettings?: () => void;
}

type CoverState = GithubRuleCoverage | 'loading';

function Toggle({ on, label, priv, disabled, onToggle }: { on: boolean; label: string; priv?: boolean; disabled: boolean; onToggle: () => void }) {
  return (
    <label className={`gh-tog${priv ? ' priv' : ''}`}>
      <input type="checkbox" checked={on} disabled={disabled} aria-label={label} onChange={onToggle} />
      <span />
    </label>
  );
}

function CoverCell({ cover, rule }: { cover: CoverState | undefined; rule: Pick<GithubRule, 'public' | 'private'> }) {
  if (!cover) return <span className="gh-cover">—</span>;
  if (cover === 'loading') return <span className="gh-cover">…</span>;
  if (!cover.ok) return <span className="gh-cover" title={cover.message}>?</span>;
  const c = coverCounts(cover.repos);
  return (
    <span className="gh-cover">
      <b>{coverTotal(c, cover.truncated)}</b>
      {coverParts(c, rule).map((p) => (
        <Fragment key={p.label}>
          {' · '}
          <span className={p.off ? 'off' : undefined}>{p.label}</span>
        </Fragment>
      ))}
    </span>
  );
}

export function GithubAccessField({ workspaceId, rules, requests, onChange, disabled, onOpenSettings }: Props) {
  const [draft, setDraft] = useState<RuleDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<GithubReadiness | null>(null);
  const [covers, setCovers] = useState<Record<string, CoverState>>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());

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
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      live = false;
      off();
      clearInterval(t);
    };
  }, []);

  const canCover = readiness?.login != null;
  const draftPattern = normalizePattern(draft.pattern);
  const wanted = [...new Set([...rules.map((r) => r.pattern), ...(draftPattern ? [draftPattern] : [])])];
  const wantedKey = wanted.join('\n');

  useEffect(() => {
    if (!canCover) return;
    let live = true;
    const t = setTimeout(() => {
      for (const p of wanted) {
        if (covers[p]) continue;
        setCovers((c) => ({ ...c, [p]: 'loading' }));
        window.api.github.ruleCoverage(p).then(
          (v) => live && setCovers((c) => ({ ...c, [p]: v })),
          (e: unknown) => live && setCovers((c) => ({ ...c, [p]: { ok: false, message: String(e) } }))
        );
      }
    }, 300);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey, canCover]);

  const blocked = readinessBlock(readiness);
  const bothOff = rulesError(rules);

  function add(): void {
    const r = addRule(rules, draft);
    setError(r.error);
    if (r.error) return;
    setDraft(EMPTY_DRAFT);
    onChange(r.rules, requests);
  }

  async function remove(i: number): Promise<void> {
    const r = rules[i];
    if (r.id && r.expiresAt !== null && workspaceId) {
      try {
        await window.api.github.revokeGrant(workspaceId, r.id);
      } catch (e) {
        setError(String(e));
        return;
      }
    }
    onChange(removeRule(rules, i), requests);
  }

  return (
    <div className="form-row gh-access-field" id="ws-github-access">
      <span className="form-label">GitHub access rules</span>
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
      <div className="gh-rules-wrap">
        <table className="gh-rules" aria-label="GitHub access rules">
          <thead>
            <tr>
              <th className="gh-col-pat">Repos</th>
              <th>Covers now</th>
              <th className="c">Public</th>
              <th className="c">Private</th>
              <th>Access</th>
              <th>Expires</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rules.map((r, i) => {
              const temp = r.expiresAt !== null;
              const key = `${r.id ?? r.pattern}-${i}`;
              const cover = covers[r.pattern];
              const expanded = !!open[key] && isWildcardPattern(r.pattern);
              return (
                <Fragment key={key}>
                  <tr className={temp ? 'gh-rule tmp' : 'gh-rule'} data-pattern={r.pattern}>
                    <td>
                      <div className="gh-pat">
                        {isWildcardPattern(r.pattern) ? (
                          <button
                            type="button"
                            className="gh-caret"
                            aria-label={expanded ? `Collapse ${r.pattern}` : `Expand ${r.pattern}`}
                            aria-expanded={expanded}
                            onClick={() => setOpen((o) => ({ ...o, [key]: !o[key] }))}
                          >
                            {expanded ? '▾' : '▸'}
                          </button>
                        ) : (
                          <span className="gh-caret" />
                        )}
                        {r.pattern}
                      </div>
                    </td>
                    <td>
                      <CoverCell cover={cover} rule={r} />
                    </td>
                    <td className="c">
                      <Toggle on={r.public} label={`${r.pattern} public`} disabled={disabled || temp} onToggle={() => onChange(updateRule(rules, i, { public: !r.public }), requests)} />
                    </td>
                    <td className="c">
                      <Toggle on={r.private} priv label={`${r.pattern} private`} disabled={disabled || temp} onToggle={() => onChange(updateRule(rules, i, { private: !r.private }), requests)} />
                    </td>
                    <td>
                      <select
                        className={isCautionLevel(r.level) ? 'gh-lv caution' : 'gh-lv'}
                        aria-label={`${r.pattern} access`}
                        value={r.level}
                        disabled={disabled || temp}
                        onChange={(e) => onChange(updateRule(rules, i, { level: e.target.value as GithubAccessLevel }), requests)}
                      >
                        {LEVELS.map((l) => (
                          <option key={l.value} value={l.value}>
                            {l.label}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <span className={temp ? 'gh-exp tmp' : 'gh-exp'}>{expiresLabel(r, now)}</span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="gh-x"
                        disabled={disabled || (temp && !workspaceId)}
                        aria-label={temp ? `Revoke ${r.pattern} now` : `Remove ${r.pattern}`}
                        title={temp ? 'Revoke now' : 'Remove rule'}
                        onClick={() => void remove(i)}
                      >
                        ×
                      </button>
                    </td>
                  </tr>
                  {expanded && (
                    <tr className="gh-sub">
                      <td colSpan={7}>
                        {cover && cover !== 'loading' && cover.ok ? (
                          <>
                            <div className="gh-sub-repos">
                              {cover.repos.map((x) => (
                                <div key={x.name} className={togglesAllow(r, x.visibility) ? 'gh-sub-repo' : 'gh-sub-repo out'}>
                                  <span className={`gh-vis ${x.visibility}`}>{x.visibility}</span>
                                  {x.name.slice(x.name.indexOf('/') + 1)}
                                </div>
                              ))}
                              {cover.repos.length === 0 && <span className="form-hint">No repositories you can see match.</span>}
                            </div>
                            <div className="gh-sub-foot">
                              {cover.truncated ? 'Showing the first 1000. ' : ''}Grey = left out by this rule's toggles. {checkedLine(cover.checkedAt, now)}
                            </div>
                          </>
                        ) : (
                          <div className="gh-sub-foot">
                            {cover && cover !== 'loading' && !cover.ok ? cover.message : canCover ? 'Loading…' : 'Sign in with GitHub to see the repos this rule covers.'}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            <tr className="gh-addrow">
              <td>
                <input
                  aria-label="New pattern"
                  value={draft.pattern}
                  placeholder="owner/repo, owner/* or owner/prefix-*"
                  disabled={disabled}
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => {
                    setDraft({ ...draft, pattern: e.target.value });
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      add();
                    }
                  }}
                />
              </td>
              <td>
                {draftPattern && covers[draftPattern] && covers[draftPattern] !== 'loading' && (covers[draftPattern] as GithubRuleCoverage).ok ? (
                  <span className="gh-cover">{(covers[draftPattern] as Extract<GithubRuleCoverage, { ok: true }>).repos.length} match</span>
                ) : (
                  <span className="gh-cover" />
                )}
              </td>
              <td className="c">
                <Toggle on={draft.public} label="New rule public" disabled={disabled} onToggle={() => setDraft({ ...draft, public: !draft.public })} />
              </td>
              <td className="c">
                <Toggle on={draft.private} priv label="New rule private" disabled={disabled} onToggle={() => setDraft({ ...draft, private: !draft.private })} />
              </td>
              <td>
                <select className={isCautionLevel(draft.level) ? 'gh-lv caution' : 'gh-lv'} aria-label="New rule access" value={draft.level} disabled={disabled} onChange={(e) => setDraft({ ...draft, level: e.target.value as GithubAccessLevel })}>
                  {LEVELS.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <span className="gh-exp">always</span>
              </td>
              <td>
                <button type="button" className="btn-mini primary" disabled={disabled || draft.pattern.trim() === ''} onClick={add}>
                  Add
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      {(error || bothOff) && <span className="form-hint error-text">{error ?? bothOff}</span>}
      {(isCautionLevel(draft.level) || rules.some((r) => isCautionLevel(r.level))) && <span className="gh-caution">{CI_LEVEL_WARNING}</span>}
      <div className="gh-legend">
        <span>
          <span className="gh-vis public">public</span> anyone can see it
        </span>
        <span>
          <span className="gh-vis private">private</span> only invited people
        </span>
        <span>
          <span className="gh-vis internal">internal</span> everyone in the org; follows the Private toggle
        </span>
      </div>
      <span className="form-hint">
        The first rule that matches a repo with its visibility toggled on decides the access. Each git or gh operation gets its own token that acts as you,
        limited to one repository and revoked when the operation ends; it never reaches more than your own GitHub access. Changes apply at once, with no
        recreate.
      </span>
      <span className="form-label gh-policy-label">When an agent needs a repo no rule covers</span>
      <span className="gh-seg" role="radiogroup" aria-label="When an agent needs a repo no rule covers">
        {POLICIES.map((p) => (
          <button
            key={p.value}
            type="button"
            role="radio"
            aria-checked={requests === p.value}
            className={requests === p.value ? 'on' : undefined}
            disabled={disabled}
            onClick={() => onChange(rules, p.value)}
          >
            {p.label}
          </button>
        ))}
      </span>
      {requests === 'allow-read' && <span className="form-hint">{ALLOW_READ_HINT}</span>}
    </div>
  );
}
