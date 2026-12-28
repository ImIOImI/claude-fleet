// The popup for a network access request: who connected (the workspace or a
// container it launched), the destination with its addresses and category,
// the agent's reason; the user picks a duration and a scope, then Allow or
// Deny. The connection is held until then.
import { useEffect, useState } from 'react';
import type { AccessGrantDuration } from '../../../preload/accessRequests';
import type { NetworkAccessRequestView, NetworkScope } from '../../../preload/networkAccess';
import { allowLabel } from '../accessRequestView';
import {
  FOREVER_LOCAL_TITLE,
  LOCAL_WARNING_LEAD,
  LOCAL_WARNING_REST,
  NO_REASON,
  categoryBadge,
  defaultDuration,
  destinationDetail,
  scopeOptions,
  waitsLine
} from '../networkAccessView';
import { AccessRequestShell, useAccessRequestPopup } from './AccessRequestShell';

interface Props {
  request: NetworkAccessRequestView;
  more: number;
}

export function NetworkAccessRequestModal({ request, more }: Props) {
  const local = request.category === 'local';
  const [duration, setDuration] = useState<AccessGrantDuration>(defaultDuration(request));
  const [scope, setScope] = useState<NetworkScope>('exact');
  const { busy, armed, error, setError, now, run } = useAccessRequestPopup(`${request.id}\n${request.category}\n${request.addresses.join(',')}`);

  useEffect(() => {
    setDuration(defaultDuration(request));
    setScope('exact');
    setError(null);
  }, [request.id, request.category]);

  const options = scopeOptions(request);
  const answer = (allow: boolean): Promise<void> =>
    run(() => window.api.network.answerAccessRequest(request.id, allow ? { allow: true, duration, scope } : { allow: false }));

  return (
    <AccessRequestShell
      className={local ? 'net-req local' : 'net-req'}
      titleId="net-req-title"
      whoId="net-req-who"
      title="Network access request"
      badges={
        <>
          {' '}
          <span className={local ? 'net-req-badge lan' : 'net-req-badge'}>{categoryBadge(request)}</span>
        </>
      }
      more={more}
      who={
        request.subject === 'containers' ? (
          <>
            {request.containerName ? (
              <>
                Container <b>{request.containerName}</b>
              </>
            ) : (
              'A container'
            )}{' '}
            launched by <b>{request.workspaceName}</b> wants to connect to
          </>
        ) : (
          <>
            Workspace <b>{request.workspaceName}</b> wants to connect to
          </>
        )
      }
      target={
        <div className="gh-req-repo net-req-dest">
          <span className="gh-req-name">{request.destination}</span>
          <span className="gh-req-op">{destinationDetail(request)}</span>
        </div>
      }
      reason={
        request.reason ? (
          <div className="gh-req-reason">
            <span className="k">Agent's reason</span>
            {request.reason}
          </div>
        ) : (
          <div className="gh-req-reason none">
            <span className="k">Reason</span>
            {NO_REASON}
          </div>
        )
      }
      beforeDuration={
        local && (
          <div className="net-req-warn" role="note">
            <b>{LOCAL_WARNING_LEAD}</b> {LOCAL_WARNING_REST}
          </div>
        )
      }
      duration={duration}
      onDuration={setDuration}
      disabledDurations={local ? { forever: FOREVER_LOCAL_TITLE } : undefined}
      afterDuration={
        <div className="gh-req-scope" role="radiogroup" aria-label="Applies to">
          <div className="gh-req-lbl">Applies to</div>
          {options.map((o) => (
            <label key={o.value}>
              <input type="radio" name="net-req-scope" checked={scope === o.value} disabled={busy} onChange={() => setScope(o.value)} />
              <span className="mono">{o.label}</span>
              {o.hint && <span className="form-hint">{o.hint}</span>}
            </label>
          ))}
        </div>
      }
      error={error}
      footHint={waitsLine(request.timeoutAt, now)}
      allowLabel={allowLabel(duration)}
      allowClassName={local ? 'caution' : 'primary'}
      busy={busy}
      armed={armed}
      onAnswer={(allow) => void answer(allow)}
    />
  );
}
