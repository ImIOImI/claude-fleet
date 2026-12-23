// Settings › Account › AWS roles: the catalog container workspaces pick from.
import { Fragment, useEffect, useRef, useState } from 'react';
import type { AwsRoleUsageView } from '../../../preload';
import { parseIdentityError } from '../accountView';
import { EMPTY_ROLE_DRAFT, arnParts, draftFromRole, formatDuration, roleFromDraft, usedByLabel, type RoleDraft } from '../awsRolesView';

interface Editing {
  /** null = the add row. */
  previousName: string | null;
  draft: RoleDraft;
}

const COLS: Array<{ key: keyof RoleDraft; label: string; placeholder: string }> = [
  { key: 'name', label: 'Profile name', placeholder: 'tf-plan-dev' },
  { key: 'roleArn', label: 'Role ARN', placeholder: 'arn:aws:iam::111122223333:role/fleet-ws-name' },
  { key: 'region', label: 'Region', placeholder: 'us-east-1' },
  { key: 'duration', label: 'Duration', placeholder: '1h' }
];

export function AwsRolesCatalog() {
  const [roles, setRoles] = useState<AwsRoleUsageView[] | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  async function load(): Promise<void> {
    try {
      const r = await window.api.aws.listRoles();
      if (mounted.current) setRoles(r);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    const off = window.api.aws.onChanged((c) => {
      if (c.cause === 'roles') void load();
    });
    return () => {
      mounted.current = false;
      off();
    };
  }, []);

  async function save(): Promise<void> {
    if (!editing) return;
    const parsed = roleFromDraft(editing.draft);
    if ('error' in parsed) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await window.api.aws.putRole(parsed.role, editing.previousName);
      if (!mounted.current) return;
      setRoles(next);
      setEditing(null);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  async function remove(name: string): Promise<void> {
    setError(null);
    try {
      const next = await window.api.aws.deleteRole(name);
      if (mounted.current) setRoles(next);
    } catch (e) {
      if (mounted.current) setError(parseIdentityError(e).message);
    }
  }

  function startEdit(e: Editing): void {
    setError(null);
    setEditing(e);
  }

  function editRow(e: Editing) {
    return (
      <tr className="aws-role-edit">
        {COLS.map((c) => (
          <td key={c.key}>
            <input
              aria-label={c.label}
              value={e.draft[c.key]}
              placeholder={c.placeholder}
              spellCheck={false}
              autoComplete="off"
              disabled={saving}
              onChange={(ev) => setEditing({ ...e, draft: { ...e.draft, [c.key]: ev.target.value } })}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') void save();
                if (ev.key === 'Escape') setEditing(null);
              }}
            />
          </td>
        ))}
        <td />
        <td>
          <div className="aws-role-actions">
            <button type="button" className="btn-mini" onClick={() => setEditing(null)} disabled={saving}>
              Cancel
            </button>
            <button type="button" className="btn-mini primary" onClick={() => void save()} disabled={saving}>
              Save
            </button>
          </div>
        </td>
      </tr>
    );
  }

  return (
    <div className="settings-section aws-roles">
      <div className="aws-roles-toolbar">
        <div className="settings-section-header">AWS roles</div>
        <button
          type="button"
          className="btn primary"
          onClick={() => startEdit({ previousName: null, draft: { ...EMPTY_ROLE_DRAFT } })}
          disabled={editing !== null}
        >
          + Add role
        </button>
      </div>
      <div className="aws-roles-wrap">
        <table className="aws-roles-table">
          <thead>
            <tr>
              {COLS.map((c) => (
                <th key={c.key}>{c.label}</th>
              ))}
              <th>Used by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {roles?.map((r) => {
              if (editing?.previousName === r.name) return <Fragment key={r.name}>{editRow(editing)}</Fragment>;
              const arn = arnParts(r.roleArn);
              return (
                <tr key={r.name}>
                  <td className="aws-role-name">{r.name}</td>
                  <td className="aws-role-arn">
                    {arn.before}
                    <b>{arn.account}</b>
                    {arn.after}
                  </td>
                  <td>{r.region}</td>
                  <td className="aws-role-num">{formatDuration(r.durationSec)}</td>
                  <td className={r.usedBy ? 'aws-role-used' : 'aws-role-used zero'}>{usedByLabel(r.usedBy)}</td>
                  <td>
                    <div className="aws-role-actions">
                      <button type="button" className="btn-mini" onClick={() => startEdit({ previousName: r.name, draft: draftFromRole(r) })} disabled={editing !== null}>
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn-mini"
                        onClick={() => void remove(r.name)}
                        disabled={editing !== null || r.usedBy > 0}
                        title={r.usedBy > 0 ? 'Remove it from every workspace that uses it first' : undefined}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {editing?.previousName === null && editRow(editing)}
            {roles?.length === 0 && !editing && (
              <tr>
                <td colSpan={6} className="aws-roles-empty">
                  No roles yet. Add the IAM roles container workspaces may assume.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {error && <div className="form-hint error-text">{error}</div>}
      <p className="setting-desc">
        Profile names become <code>--profile</code> names inside containers. Editing a role applies to every workspace that uses it on its next
        credential refresh, with no recreate. A role can't be deleted while a workspace uses it.
      </p>
    </div>
  );
}
