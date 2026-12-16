import { useCallback, useEffect, useState } from 'react';

type State = 'stopped' | 'starting' | 'awake' | 'asleep' | 'stopping';
interface Status {
  state: State;
  modelId: string;
  idleMinutes?: number;
}

const POLL_MS = 10_000;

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
  onError
}: {
  endpointId: string;
  /** Polls only while true, so hidden panes stay quiet. */
  active?: boolean;
  onError: (message: string) => void;
}): JSX.Element | null {
  const [status, setStatus] = useState<Status | null>(null);

  const refresh = useCallback(async () => {
    const next = await window.api.endpoints.serverStatus(endpointId).catch(() => null);
    setStatus(next as Status | null);
  }, [endpointId]);

  useEffect(() => {
    if (!active) return;
    void refresh();
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [active, refresh]);

  if (!status) return null;
  const { state, modelId, idleMinutes } = status;
  const off = state === 'stopped';
  const busy = state === 'starting' || state === 'stopping';

  const toggle = async (): Promise<void> => {
    setStatus({ ...status, state: off ? 'starting' : 'stopping' });
    try {
      await window.api.endpoints.serverRun(endpointId, off ? 'start' : 'stop');
    } catch (e) {
      onError((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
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
    </button>
  );
}
