// Observability rail → AWS: a container workspace's roles. Clicking a row makes
// it the default profile; the rail can add a role but not remove one (D205).
import { useEffect, useRef, useState } from 'react';
import type { AwsRoleUsageView, AwsStatus, AwsWorkspaceRoleView } from '../../../preload';
import { parseIdentityError } from '../accountView';
import { awsSignInFlow } from '../awsSignInFlowInstance';
import { RAIL_REFRESH_MS, addRole, arnAccount, availableRoles, makeDefault, railNames, railSession, roleWhen } from '../awsWorkspaceView';
import { DeviceCodePanel } from './DeviceCodePanel';

interface Props {
  workspaceId: string;
  workspaceName: string;
  /** The manifest's assignment, default first; a change refetches the rows. */
  assigned: string[];
  status: AwsStatus | null;
  onManage: () => void;
  onToast: (message: string, kind: 'ok' | 'error') => void;
  /** The assignment changed; refetch workspace:list. */
  onChanged: () => void;
}

export function AwsSection({ workspaceId, workspaceName, assigned, status, onManage, onToast, onChanged }: Props) {
  const [loaded, setLoaded] = useState<{ workspaceId: string; rows: AwsWorkspaceRoleView[] } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [menu, setMenu] = useState<AwsRoleUsageView[] | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const assignedKey = assigned.join('\n');

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    const load = (): void => {
      setNow(Date.now());
      window.api.aws.workspaceRoles(workspaceId).then(
        (r) => {
          if (current) setLoaded({ workspaceId, rows: r });
        },
        () => undefined
      );
    };
    load();
    const off = window.api.aws.onChanged(load);
    const t = setInterval(load, RAIL_REFRESH_MS);
    return () => {
      current = false;
      off();
      clearInterval(t);
    };
  }, [workspaceId, assignedKey]);

  useEffect(() => {
    setMenu(null);
  }, [workspaceId]);

  // Writes send the whole list, so none may start from rows not yet loaded for this workspace.
  const names = railNames(loaded, workspaceId);
  const rows = names ? (loaded?.rows ?? []) : [];

  async function save(next: string[], done: string): Promise<void> {
    setBusy(true);
    try {
      await window.api.aws.setWorkspaceRoles(workspaceId, next);
      onToast(done, 'ok');
      onChanged();
    } catch (e) {
      onToast(`Couldn't change ${workspaceName}'s AWS roles: ${parseIdentityError(e).message}`, 'error');
    } finally {
      if (live.current) setBusy(false);
    }
  }

  async function openMenu(): Promise<void> {
    if (!names) return;
    if (menu) {
      setMenu(null);
      return;
    }
    try {
      const cat = await window.api.aws.listRoles();
      if (live.current) setMenu(availableRoles(cat, names));
    } catch (e) {
      onToast(`Couldn't load the AWS role catalog: ${parseIdentityError(e).message}`, 'error');
    }
  }

  const session = railSession(status, now);
  const signedIn = status?.signedIn ?? true;

  return (
    <section className="obs-section aws-section">
      <div className="obs-section-title aws-title">
        <span>AWS</span>
        {session && (
          <span className={`aws-session${session.signedIn ? '' : ' warn'}`}>
            {session.signedIn && <span className="dot" aria-hidden="true" />}
            {session.text}
          </span>
        )}
      </div>
      <div className="obs-ws-card">
        {status && !status.signedIn && (
          <div className="aws-signin">
            {status.configured ? (
              <>
                <span>AWS session ended. New commands in this workspace will fail.</span>
                <DeviceCodePanel flow={awsSignInFlow} provider="aws" />
              </>
            ) : (
              <span>Set up AWS sign-in in Settings → Account → AWS. Until then, AWS commands in this workspace fail.</span>
            )}
          </div>
        )}
        <div role="radiogroup" aria-label="Default AWS profile">
          {rows.map((r) => {
            const when = roleWhen(r, signedIn, now);
            return (
              <button
                key={r.name}
                type="button"
                role="radio"
                aria-checked={r.isDefault}
                className={`aws-row${r.isDefault ? ' on' : ''}${when.stale ? ' stale' : ''}`}
                disabled={busy}
                onClick={() => {
                  if (!r.isDefault && names) void save(makeDefault(names, r.name), `${r.name} is now the default AWS profile in ${workspaceName}.`);
                }}
              >
                <span className="aws-radio" aria-hidden="true" />
                <span className="aws-main">
                  <span className="aws-name">{r.name}</span>
                  <span className="aws-sub">
                    {r.accountId} · {r.roleName}
                  </span>
                </span>
                <span className="aws-side">
                  {r.isDefault && <span className="aws-badge-def">default</span>}
                  <span className="aws-when">{when.text}</span>
                </span>
              </button>
            );
          })}
        </div>
        {menu && (
          <div className="aws-pop" role="menu" aria-label={`Add a role to ${workspaceName}`}>
            <div className="aws-pop-h">Add a role to {workspaceName}</div>
            {menu.length === 0 && <div className="aws-pop-empty">Every catalog role is assigned.</div>}
            {menu.map((r) => (
              <button
                key={r.name}
                type="button"
                role="menuitem"
                className="aws-pop-item"
                disabled={busy || !names}
                onClick={() => {
                  setMenu(null);
                  if (names) void save(addRole(names, r.name), `Added ${r.name} to ${workspaceName}.`);
                }}
              >
                {r.name} <span>{arnAccount(r.roleArn)}</span>
              </button>
            ))}
            <div className="aws-pop-foot">Edit the list in Settings → Account → AWS</div>
          </div>
        )}
        <div className="aws-foot">
          <button type="button" className="aws-linkbtn" aria-expanded={menu !== null} disabled={!names} onClick={() => void openMenu()}>
            + Add role
          </button>
          <button type="button" className="aws-linkbtn" onClick={onManage}>
            Manage…
          </button>
        </div>
      </div>
      <div className="aws-hint">New commands use the default. Commands already running keep their role.</div>
    </section>
  );
}
