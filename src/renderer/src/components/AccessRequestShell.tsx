// The access-request popup both kinds share (D260): title and badges, who is
// asking, what for, the reason, the duration row, Deny / Allow and the
// countdown. Each kind fills the slots; the network kind adds a caution style.
import { useEffect, useState, type ReactNode } from 'react';
import type { AccessGrantDuration } from '../../../preload/accessRequests';
import { ACCESS_GRANT_DURATIONS, ANSWER_ARM_MS, answerError } from '../accessRequestView';
import { ModalBackdrop } from './ModalBackdrop';

/** Busy/armed/error state and a 1 s clock for one popup; re-arms when `armKey` changes. */
export function useAccessRequestPopup(armKey: string) {
  const [busy, setBusy] = useState(false);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // The agent picks what shows next and can change a pending request: a click already in flight must not answer it.
  useEffect(() => {
    setArmed(false);
    const t = setTimeout(() => setArmed(true), ANSWER_ARM_MS);
    return () => clearTimeout(t);
  }, [armKey]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  async function run(fn: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(answerError(e));
    } finally {
      setBusy(false);
    }
  }

  return { busy, armed, error, setError, now, run };
}

interface Props {
  className?: string;
  titleId: string;
  whoId: string;
  title: string;
  badges?: ReactNode;
  /** Requests waiting behind this one. */
  more: number;
  who: ReactNode;
  target: ReactNode;
  reason: ReactNode;
  beforeDuration?: ReactNode;
  /** Omitted for a one-time approval: no duration row. */
  duration?: AccessGrantDuration;
  onDuration?: (d: AccessGrantDuration) => void;
  /** Durations offered but not allowed here, with the reason as a tooltip. */
  disabledDurations?: Partial<Record<AccessGrantDuration, string>>;
  afterDuration?: ReactNode;
  caution?: ReactNode;
  error: string | null;
  footHint: string;
  allowLabel: string;
  allowClassName?: string;
  busy: boolean;
  armed: boolean;
  onAnswer: (allow: boolean) => void;
}

export function AccessRequestShell(p: Props) {
  return (
    <div className="gh-req-layer">
      <ModalBackdrop>
        <div className={['modal gh-req', p.className].filter(Boolean).join(' ')} role="dialog" aria-labelledby={p.titleId} aria-describedby={p.whoId}>
          <h2 id={p.titleId}>
            {p.title} <span className="gh-req-badge">waiting</span>
            {p.badges}
            {p.more > 0 && <span className="gh-req-more">+{p.more} more</span>}
          </h2>
          <div className="gh-req-who" id={p.whoId}>
            {p.who}
          </div>
          {p.target}
          {p.reason}
          {p.beforeDuration}
          {p.duration && p.onDuration && (
            <div>
              <div className="gh-req-lbl">Allow for</div>
              <div className="gh-req-dur" role="radiogroup" aria-label="Duration">
                {ACCESS_GRANT_DURATIONS.map((d) => {
                  const off = p.disabledDurations?.[d.value];
                  return (
                    <button
                      key={d.value}
                      type="button"
                      role="radio"
                      aria-checked={p.duration === d.value}
                      className={[d.value === 'forever' ? 'forever' : '', p.duration === d.value ? 'on' : ''].filter(Boolean).join(' ') || undefined}
                      disabled={p.busy || !!off}
                      title={off}
                      onClick={() => p.onDuration?.(d.value)}
                    >
                      {d.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {p.afterDuration}
          {p.caution}
          {p.error && <div className="form-hint error-text">{p.error}</div>}
          <div className="gh-req-foot">
            <span className="form-hint">{p.footHint}</span>
            <div className="gh-req-acts">
              <button type="button" className="btn danger" disabled={p.busy || !p.armed} onClick={() => p.onAnswer(false)}>
                Deny
              </button>
              <button type="button" className={['btn', p.allowClassName ?? 'primary'].join(' ')} disabled={p.busy || !p.armed} onClick={() => p.onAnswer(true)}>
                {p.allowLabel}
              </button>
            </div>
          </div>
        </div>
      </ModalBackdrop>
    </div>
  );
}
