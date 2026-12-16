import { useCallback, useEffect, useState } from 'react';

type State = 'stopped' | 'starting' | 'awake' | 'asleep' | 'stopping';
interface Status {
  state: State;
  modelId: string;
  idleMinutes?: number;
}

/** The message main threw, without Electron's IPC prefix. */
export function ipcErrorText(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

const POLL_MS = 10_000;
/** While starting or stopping, which may have been triggered from another button. */
const BUSY_POLL_MS = 1_000;

const TITLES: Record<State, string> = {
  stopped: 'The model server is off. Click to start it.',
  starting: 'The model is loading…',
  awake: 'The model is loaded. Click to stop the server.',
  asleep: 'Unloaded while idle; your next message loads it again. Click to stop the server.',
  stopping: 'Stopping…'
};

/** Status dot + start/stop for an endpoint whose server fleet can control;
 *  renders nothing for any other endpoint. */
export function EndpointServerControl({
  endpointId,
  active = true,
  onError,
  beforeStart
}: {
  endpointId: string;
  /** Polls only while true, so hidden panes stay quiet. */
  active?: boolean;
  onError: (message: string) => void;
  /** Runs before a start; resolving false cancels it (the form saves its edits here). */
  beforeStart?: () => Promise<boolean>;
}): JSX.Element | null {
  const [status, setStatus] = useState<Status | null>(null);

  const busy = status?.state === 'starting' || status?.state === 'stopping';

  const refresh = useCallback(async () => {
    const next = await window.api.endpoints.serverStatus(endpointId).catch(() => null);
    setStatus(next as Status | null);
  }, [endpointId]);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const t = setInterval(() => void refresh(), busy ? BUSY_POLL_MS : POLL_MS);
    return () => clearInterval(t);
  }, [active, busy, refresh]);

  if (!status) return null;
  const { state, modelId, idleMinutes } = status;
  const off = state === 'stopped';

  const toggle = async (): Promise<void> => {
    if (off && beforeStart && !(await beforeStart())) return;
    setStatus({ ...status, state: off ? 'starting' : 'stopping' });
    try {
      await window.api.endpoints.serverRun(endpointId, off ? 'start' : 'stop');
    } catch (e) {
      onError(ipcErrorText(e));
    }
    await refresh();
  };

  const idle = idleMinutes ? ` Unloads after ${idleMinutes} min idle.` : '';
  return (
    <button
      type="button"
      className={`endpoint-server ${state}`}
      onClick={() => void toggle()}
      disabled={busy}
      title={TITLES[state] + (state === 'awake' ? idle : '')}
      aria-label={`${off ? 'Start' : busy ? state : 'Stop'} ${modelId}`}
    >
      <span className="endpoint-server-dot" aria-hidden="true" />
      {modelId} · {state}
      {!busy && <span className="endpoint-server-action">{off ? 'Start' : 'Stop'}</span>}
    </button>
  );
}
