// Workspace form → AWS roles: chips from the Settings catalog. The first chip is
// the default profile. Saved by the parent through aws:setWorkspaceRoles.
import { useEffect, useState } from 'react';
import type { AwsRoleUsageView } from '../../../preload';
import { parseIdentityError } from '../accountView';
import { addRole, availableRoles, makeDefault, moveRole, removeRole } from '../awsWorkspaceView';

interface Props {
  value: string[];
  onChange: (roles: string[]) => void;
  disabled: boolean;
  onOpenSettings?: () => void;
}

export function AwsRolesPicker({ value, onChange, disabled, onOpenSettings }: Props) {
  const [catalog, setCatalog] = useState<AwsRoleUsageView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    const load = (): void => {
      window.api.aws.listRoles().then(
        (r) => {
          if (!live) return;
          setCatalog(r);
          setError(null);
        },
        (e) => {
          if (live) setError(parseIdentityError(e).message);
        }
      );
    };
    load();
    const off = window.api.aws.onChanged((c) => {
      if (c.cause === 'roles') load();
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  const avail = availableRoles(catalog ?? [], value);
  const empty = catalog !== null && catalog.length === 0 && value.length === 0;

  return (
    <div className="form-row aws-roles-field" id="ws-aws-roles">
      <span className="form-label">AWS roles</span>
      {empty ? (
        <span className="form-hint">
          No AWS roles yet. Add them in Settings → Account → AWS.
          {onOpenSettings && (
            <>
              {' '}
              <button type="button" className="aws-linkbtn" onClick={onOpenSettings}>
                Open Settings
              </button>
            </>
          )}
        </span>
      ) : (
        <>
          <div className="aws-picker">
            <div className="aws-chips" role="list" aria-label="Assigned AWS roles">
              {value.length === 0 && <span className="form-hint">None. This workspace gets no AWS credentials.</span>}
              {value.map((name, i) => (
                <span
                  key={name}
                  role="listitem"
                  className={`aws-chip on${dragFrom === i ? ' dragging' : ''}`}
                  draggable={!disabled}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    setDragFrom(i);
                  }}
                  onDragOver={(e) => {
                    if (dragFrom !== null) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragFrom !== null) onChange(moveRole(value, dragFrom, i));
                    setDragFrom(null);
                  }}
                  onDragEnd={() => setDragFrom(null)}
                >
                  {name}
                  {i === 0 ? (
                    <span className="aws-chip-default">default</span>
                  ) : (
                    <button
                      type="button"
                      className="aws-chip-btn"
                      disabled={disabled}
                      onClick={() => onChange(makeDefault(value, name))}
                      aria-label={`Make ${name} the default`}
                      title="Make default"
                    >
                      ↑
                    </button>
                  )}
                  <button
                    type="button"
                    className="aws-chip-btn"
                    disabled={disabled}
                    onClick={() => onChange(removeRole(value, name))}
                    aria-label={`Remove ${name}`}
                    title="Remove"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
            {avail.length > 0 && (
              <div className="aws-chips avail">
                {avail.map((r) => (
                  <button
                    key={r.name}
                    type="button"
                    className="aws-chip"
                    disabled={disabled}
                    onClick={() => onChange(addRole(value, r.name))}
                    aria-label={`Add ${r.name}`}
                    title={r.roleArn}
                  >
                    + {r.name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <span className="form-hint">
            The first role is the default profile; drag to reorder. Changes apply to running sessions with no recreate.
          </span>
        </>
      )}
      {error && <span className="form-hint error-text">{error}</span>}
    </div>
  );
}
