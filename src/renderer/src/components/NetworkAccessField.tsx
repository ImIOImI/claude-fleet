// Workspace form → Network access (container workspaces): Internet, local
// and Require TLS policy for the workspace and for the containers it launches,
// each subject's plain HTTP exemptions, the allowed
// destinations (permanent entries and temporary grants with countdowns), and
// the filtered/direct switch. On a saved workspace every change applies live
// through network:set; while creating, the parent sends it with the create.
import { useEffect, useState } from 'react';
import type { NetworkGrant } from '../../../preload/networkAccess';
import {
  DEFAULT_NETWORK,
  type InternetPolicy,
  type LocalPolicy,
  type NetworkSubject,
  type SubjectPolicy,
  type TlsPolicy,
  type WorkspaceNetwork
} from '../../../preload/networkPolicy';
import { answerError, expiresLabel } from '../accessRequestView';
import {
  DIRECT_WARNING,
  ENDPOINTS_NOTE,
  INTERNET_OPTIONS,
  LOCAL_OPTIONS,
  PATTERN_HINT,
  TLS_EXEMPT_HINT,
  TLS_HINT,
  TLS_OPTIONS,
  allowPatternError,
  modelEndpointTlsNote,
  subjectLabel,
  tlsExemptError,
  tlsExemptRows
} from '../networkAccessView';

interface Props {
  /** Null while creating: changes go to `onDraft`. */
  workspaceId: string | null;
  draft: WorkspaceNetwork;
  onDraft: (n: WorkspaceNetwork) => void;
  disabled: boolean;
  /** The workspace's model endpoint, exempt from Require TLS automatically (D285). */
  endpointBaseUrl?: string;
}

const tone = (v: string): string => (v === 'allow' || v === 'require' ? 'ok' : v === 'deny' ? 'no' : v === 'allow-plain' ? 'plain' : 'ask');

function Seg<T extends string>({ label, value, options, disabled, onPick }: { label: string; value: T; options: ReadonlyArray<{ value: T; label: string }>; disabled: boolean; onPick: (v: T) => void }) {
  return (
    <span className="gh-seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={value === o.value ? `on ${tone(o.value)}` : undefined}
          disabled={disabled}
          onClick={() => onPick(o.value)}
        >
          {o.label}
        </button>
      ))}
    </span>
  );
}

const SUBJECTS: ReadonlyArray<{ subject: NetworkSubject; title: string; internetHint: string }> = [
  { subject: 'workspace', title: 'This workspace', internetHint: 'Public addresses, through the gateway' },
  { subject: 'containers', title: 'Containers it launches', internetHint: 'Containers never reach the workspace itself.' }
];

function TlsExemptions({ title, subject, policy, endpointBaseUrl, busy, apply }: {
  title: string;
  subject: NetworkSubject;
  policy: SubjectPolicy;
  endpointBaseUrl?: string;
  busy: boolean;
  apply: (s: NetworkSubject, patch: Partial<SubjectPolicy>) => Promise<boolean>;
}) {
  const [pattern, setPattern] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rows = tlsExemptRows(policy, endpointBaseUrl);

  async function add(): Promise<void> {
    const err = tlsExemptError(pattern, policy.tlsExempt, endpointBaseUrl);
    if (err) {
      setError(err);
      return;
    }
    const entry = { pattern: pattern.trim().toLowerCase(), ...(note.trim() ? { note: note.trim() } : {}), addedAt: Date.now() };
    if (await apply(subject, { tlsExempt: [...policy.tlsExempt, entry] })) {
      setPattern('');
      setNote('');
    }
  }

  return (
    <div className="net-tls-exempt" data-subject={subject}>
      <div className="net-tls-exempt-h">Plain HTTP exemptions</div>
      <div className="net-grants" aria-label={`${title}: Plain HTTP exemptions`}>
        {rows.map((r) => (
          <div key={r.pattern} className={r.automatic ? 'net-grant auto' : 'net-grant'} data-pattern={r.pattern}>
            <span className="n" title={r.detail}>
              {r.pattern}
              {r.detail && <i>{r.detail}</i>}
            </span>
            {r.automatic ? (
              <span className="gh-exp">automatic</span>
            ) : (
              <button
                type="button"
                className="gh-x"
                disabled={busy}
                aria-label={`Remove ${r.pattern}`}
                title="Remove"
                onClick={() => void apply(subject, { tlsExempt: policy.tlsExempt.filter((e) => e.pattern !== r.pattern) })}
              >
                ×
              </button>
            )}
          </div>
        ))}
        {rows.length === 0 && <div className="net-grant empty">No exemptions.</div>}
      </div>
      <div className="net-add">
        <input
          aria-label={`${title}: New exemption`}
          value={pattern}
          placeholder="host:port, *.domain or 10.0.20.0/24"
          disabled={busy}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setPattern(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void add();
            }
          }}
        />
        <input
          className="note"
          aria-label={`${title}: Exemption note`}
          value={note}
          placeholder="note (optional)"
          disabled={busy}
          autoComplete="off"
          onChange={(e) => setNote(e.target.value)}
        />
        <button type="button" className="btn-mini primary" disabled={busy || pattern.trim() === ''} onClick={() => void add()}>
          Exempt
        </button>
      </div>
      {error && <span className="form-hint error-text">{error}</span>}
      <span className="form-hint">{TLS_EXEMPT_HINT}</span>
    </div>
  );
}

export function NetworkAccessField({ workspaceId, draft, onDraft, disabled, endpointBaseUrl }: Props) {
  const [live, setLive] = useState<WorkspaceNetwork | null>(null);
  const [grants, setGrants] = useState<NetworkGrant[]>([]);
  const [pattern, setPattern] = useState('');
  const [subject, setSubject] = useState<NetworkSubject | ''>('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!workspaceId) return;
    let on = true;
    window.api.network.get(workspaceId).then((n) => on && setLive(n), (e: unknown) => on && setError(answerError(e)));
    const showGrants = (g: NetworkGrant[]): void => {
      setNow(Date.now());
      setGrants(g);
    };
    window.api.network.grants(workspaceId).then((g) => on && showGrants(g), () => undefined);
    const offNet = window.api.network.onChanged((c) => c.workspaceId === workspaceId && setLive(c.network));
    const offGrants = window.api.network.onGrantsChanged((c) => c.workspaceId === workspaceId && showGrants(c.grants));
    return () => {
      on = false;
      offNet();
      offGrants();
    };
  }, [workspaceId]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  const net = workspaceId ? (live ?? DEFAULT_NETWORK) : draft;
  const busy = disabled || saving || (!!workspaceId && !live);

  async function apply(next: WorkspaceNetwork): Promise<boolean> {
    setError(null);
    if (!workspaceId) {
      onDraft(next);
      return true;
    }
    setSaving(true);
    try {
      setLive(await window.api.network.set(workspaceId, next));
      return true;
    } catch (e) {
      setError(answerError(e));
      return false;
    } finally {
      setSaving(false);
    }
  }

  const setPolicy = (s: NetworkSubject, patch: Partial<{ internet: InternetPolicy; local: LocalPolicy; tls: TlsPolicy }>) =>
    void apply({ ...net, [s]: { ...net[s], ...patch } });
  const patchSubject = (s: NetworkSubject, patch: Partial<SubjectPolicy>) => apply({ ...net, [s]: { ...net[s], ...patch } });
  const endpointNote = modelEndpointTlsNote(endpointBaseUrl);

  async function add(): Promise<void> {
    const subj = subject || undefined;
    const err = allowPatternError(pattern, subj, net.allow);
    if (err) {
      setError(err);
      return;
    }
    if (await apply({ ...net, allow: [...net.allow, { pattern: pattern.trim().toLowerCase(), ...(subj ? { subject: subj } : {}) }] })) setPattern('');
  }

  async function revoke(g: NetworkGrant): Promise<void> {
    if (!workspaceId) return;
    setError(null);
    try {
      await window.api.network.revokeGrant(workspaceId, g.id);
      setGrants((list) => list.filter((x) => x.id !== g.id));
    } catch (e) {
      setError(answerError(e));
    }
  }

  const liveGrants = grants.filter((g) => g.expiresAt > now);

  return (
    <div className="form-row net-access-field" id="ws-network-access">
      <span className="form-label">Network access</span>
      {SUBJECTS.map(({ subject: s, title, internetHint }) => (
        <div key={s} className="net-subject" data-subject={s}>
          <div className="net-subh">{title}</div>
          <div className="net-cats">
            <div className="c">
              Internet<small>{internetHint}</small>
            </div>
            <Seg label={`${title}: Internet`} value={net[s].internet} options={INTERNET_OPTIONS} disabled={busy} onPick={(v) => setPolicy(s, { internet: v })} />
            <div className="c">
              Your computer and local network
              {s === 'workspace' && <small>Host ports, home LAN, corporate routes. claude-fleet's own endpoints always work.</small>}
            </div>
            <Seg label={`${title}: Your computer and local network`} value={net[s].local} options={LOCAL_OPTIONS} disabled={busy} onPick={(v) => setPolicy(s, { local: v })} />
            <div className="c">
              Unencrypted traffic
              <small>
                {TLS_HINT}
                {s === 'workspace' && endpointNote ? ` ${endpointNote}` : ''}
              </small>
            </div>
            <Seg label={`${title}: Unencrypted traffic`} value={net[s].tls} options={TLS_OPTIONS} disabled={busy} onPick={(v) => setPolicy(s, { tls: v })} />
          </div>
          <TlsExemptions title={title} subject={s} policy={net[s]} endpointBaseUrl={endpointBaseUrl} busy={busy} apply={patchSubject} />
        </div>
      ))}
      <div className="net-subh">Allowed destinations</div>
      <div className="net-grants" aria-label="Allowed destinations">
        {liveGrants.map((g) => (
          <div key={g.id} className="net-grant tmp" data-pattern={g.label}>
            <span className="n" title={g.patterns.join(', ')}>
              {g.label}
              <i>{subjectLabel(g.subject)}</i>
            </span>
            <span className="gh-exp tmp">{expiresLabel(g, now)}</span>
            <button type="button" className="gh-x" disabled={disabled} aria-label={`Revoke ${g.label} now`} title="Revoke now" onClick={() => void revoke(g)}>
              ×
            </button>
          </div>
        ))}
        {net.allow.map((e, i) => (
          <div key={`${e.pattern}|${e.subject ?? ''}`} className="net-grant" data-pattern={e.pattern}>
            <span className="n" title={e.note}>
              {e.pattern}
              <i>
                {subjectLabel(e.subject)}
                {e.note ? ` · ${e.note}` : ''}
              </i>
            </span>
            <span className="gh-exp">always</span>
            <button
              type="button"
              className="gh-x"
              disabled={busy}
              aria-label={`Remove ${e.pattern}`}
              title="Remove"
              onClick={() => void apply({ ...net, allow: net.allow.filter((_, j) => j !== i) })}
            >
              ×
            </button>
          </div>
        ))}
        {liveGrants.length === 0 && net.allow.length === 0 && <div className="net-grant empty">Nothing beyond the policy above.</div>}
      </div>
      <div className="net-add">
        <input
          aria-label="New destination"
          value={pattern}
          placeholder="host:port, *.domain or 10.0.20.0/24"
          disabled={busy}
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => {
            setPattern(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void add();
            }
          }}
        />
        <select aria-label="New destination applies to" value={subject} disabled={busy} onChange={(e) => setSubject(e.target.value as NetworkSubject | '')}>
          <option value="">Workspace + containers</option>
          <option value="workspace">This workspace</option>
          <option value="containers">Containers it launches</option>
        </select>
        <button type="button" className="btn-mini primary" disabled={busy || pattern.trim() === ''} onClick={() => void add()}>
          Add
        </button>
      </div>
      {error && <span className="form-hint error-text">{error}</span>}
      <span className="form-hint">
        {PATTERN_HINT} {ENDPOINTS_NOTE} Changes apply at once, with no recreate.
      </span>
      <div className="net-mode">
        <span className="form-label">Network</span>
        <span className="gh-seg" role="radiogroup" aria-label="Network mode">
          <button type="button" role="radio" aria-checked={net.mode === 'filtered'} className={net.mode === 'filtered' ? 'on ok' : undefined} disabled={busy} onClick={() => void apply({ ...net, mode: 'filtered' })}>
            Filtered
          </button>
          <button type="button" role="radio" aria-checked={net.mode === 'direct'} className={net.mode === 'direct' ? 'on warn' : undefined} disabled={busy} onClick={() => void apply({ ...net, mode: 'direct' })}>
            Direct
          </button>
        </span>
      </div>
      {net.mode === 'direct' && <span className="gh-caution">{DIRECT_WARNING}</span>}
    </div>
  );
}
