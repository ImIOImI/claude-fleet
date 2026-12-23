// Inline device-flow step: GitHub for the signed-out banner and remote tab cards
// (D173), AWS for the AWS banner and the rail's AWS section.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { countdown } from '../accountView';
import type { SignInFlow, SignInFlowState } from '../signInFlow';
import { signInFlow } from '../signInFlowInstance';

export type SignInProvider = 'github' | 'aws';

const COPY: Record<SignInProvider, { open: string; waiting: string }> = {
  github: { open: 'Open github.com/login/device', waiting: 'Waiting for GitHub' },
  aws: { open: 'Open sign-in page', waiting: 'Waiting for AWS' }
};

export function useSignInFlow(flow: SignInFlow = signInFlow): SignInFlowState {
  return useSyncExternalStore(flow.subscribe, flow.get, flow.get);
}

export function DeviceCodePanel({ flow = signInFlow, provider = 'github' }: { flow?: SignInFlow; provider?: SignInProvider } = {}) {
  const s = useSignInFlow(flow);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (s.phase !== 'waiting') return;
    setCopied(false);
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [s.phase]);

  if (s.phase === 'waiting') {
    return (
      <DeviceCodeWaiting
        userCode={s.userCode}
        verificationUri={s.verificationUri}
        expiresAt={s.expiresAt}
        now={now}
        copied={copied}
        onCopy={() => void window.api.clipboard.write(s.userCode).then(() => setCopied(true), () => undefined)}
        onCancel={() => flow.cancel()}
        provider={provider}
      />
    );
  }
  return (
    <span className="device-flow-start">
      {s.phase === 'error' && <span className="device-flow-error">{s.message}</span>}
      <button type="button" className="btn primary" disabled={s.phase === 'starting'} onClick={() => void flow.start()}>
        Sign in
      </button>
    </span>
  );
}

export function DeviceCodeWaiting(p: {
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  now: number;
  copied: boolean;
  onCopy: () => void;
  onCancel: () => void;
  provider?: SignInProvider;
}) {
  const copy = COPY[p.provider ?? 'github'];
  return (
    <div className="device-flow inline">
      <span>
        <span className="visually-hidden">Code: </span>
        <span className="device-code">{p.userCode}</span>
      </span>
      <div className="device-actions">
        <button type="button" className="btn" onClick={p.onCopy}>
          {p.copied ? 'Copied' : 'Copy'}
        </button>
        <a className="btn primary" href={p.verificationUri} target="_blank" rel="noreferrer">
          {copy.open}
        </a>
        <button type="button" className="btn" onClick={p.onCancel}>
          Cancel
        </button>
      </div>
      {/* Ticks every second; a reader would hear it each time. */}
      <span className="device-countdown" aria-live="off">
        {copy.waiting}. The code expires in {countdown(p.expiresAt, p.now)}.
      </span>
    </div>
  );
}
