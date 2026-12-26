// Left rail (#16-followup): an accordion holding the Sessions list and the
// Loadout Library as independently-collapsible sections. Replaces the bare
// SessionsPane in the left grid column; open/closed state persists.

import { useEffect, useMemo, useState } from 'react';
import { SessionsPane, type SessionsDrawerProps } from './SessionsPane';
import { LibraryPane } from './LibraryPane';
import { CommitteePane } from './CommitteePane';
import type { WorkspaceSummary } from '../App';
import type { OpenTabRef } from '../busySessions';
import type { SessionListItem } from '../../../preload';
import { publishTargetsMap, remoteNamesMap, remoteResumeMap } from '../sessionsView';

interface Props {
  workspaces: WorkspaceSummary[];
  selectedWorkspaceId: string | null;
  selectedWorkspace: WorkspaceSummary | null;
  /** Claude session UUIDs whose session is actively working — pulses its row. */
  busySessionIds: Set<string>;
  /** Claude session UUIDs blocked on AskUserQuestion — for waiting indicators (Task 7). */
  waitingSessionIds?: Set<string>;
  /** Claude session UUID → open tab address; used by SessionsPane to group/jump. */
  openSessions?: Map<string, OpenTabRef>;
  /** Open sessions whose tab is in a pop-out window → that window's id. */
  sessionWindows?: Map<string, number>;
  /** Workspace id → live broker ids in tab-strip order; orders the Open group. */
  /** Claude session UUID of the active tab in the selected workspace. */
  currentSessionId?: string | null;
  /** Display prefs (uiPrefs): hide the per-session USD badge. Default show. */
  showSessionCost?: boolean;
  /** Display prefs: trim the Recent list to the newest N (0 = unlimited). */
  maxSessions?: number;
  /** Display prefs: hide Recent sessions idle > N days (0 = unlimited). */
  maxSessionAgeDays?: number;
  /** Summary drawer hooks for the Sessions pane. */
  sessionsDrawer?: SessionsDrawerProps;
  onResume: (item: SessionListItem) => void;
  /** Refresh workspaces (installed-loadout state). */
  onChanged: () => void;
  /** A loadout was installed into this workspace — App may auto-reload it (#16). */
  onLoadoutInstalled?: (workspaceId: string) => void;
  /** Whether the rail is minimized to a thin reopen strip (#4). */
  collapsed: boolean;
  /** Toggle the collapsed state (persisted by App.tsx). */
  onToggleCollapse: () => void;
  /** Open the full loadout browser modal. */
  onBrowse?: () => void;
}

interface OpenState {
  sessions: boolean;
  library: boolean;
  committee: boolean;
}

function loadOpen(): OpenState {
  try {
    const v = JSON.parse(localStorage.getItem('leftRailOpen') ?? '');
    if (v && typeof v.sessions === 'boolean' && typeof v.library === 'boolean') {
      // `committee` (#118) was added later — default it on for older saved state.
      return { committee: typeof v.committee === 'boolean' ? v.committee : true, ...v };
    }
  } catch {
    /* fall through */
  }
  return { sessions: true, library: true, committee: true };
}

export function LeftRail({
  workspaces,
  selectedWorkspaceId,
  selectedWorkspace,
  busySessionIds,
  waitingSessionIds,
  openSessions,
  sessionWindows,
  currentSessionId,
  showSessionCost,
  maxSessions,
  maxSessionAgeDays,
  sessionsDrawer,
  onResume,
  onChanged,
  onLoadoutInstalled,
  collapsed,
  onToggleCollapse,
  onBrowse
}: Props) {
  const [open, setOpen] = useState<OpenState>(loadOpen);
  const [updates, setUpdates] = useState<Record<string, string[]>>({});
  useEffect(() => {
    void window.api.loadouts.updates().then(setUpdates).catch(() => {});
    return window.api.loadouts.onUpdatesChanged(setUpdates);
  }, []);
  const updateCount = selectedWorkspaceId ? (updates[selectedWorkspaceId]?.length ?? 0) : 0;
  const remoteResume = useMemo(() => remoteResumeMap(workspaces), [workspaces]);
  const remoteNames = useMemo(() => remoteNamesMap(workspaces), [workspaces]);
  const publishTargets = useMemo(() => publishTargetsMap(workspaces), [workspaces]);
  const toggle = (k: keyof OpenState): void =>
    setOpen((prev) => {
      const next = { ...prev, [k]: !prev[k] };
      localStorage.setItem('leftRailOpen', JSON.stringify(next));
      return next;
    });

  if (collapsed) {
    return (
      <aside className="pane sidebar-left left-rail left-rail-collapsed">
        <button
          type="button"
          className="obs-rail-toggle obs-rail-expand"
          onClick={onToggleCollapse}
          title="Show sessions & library"
          aria-label="Show sessions & library"
        >
          ›
        </button>
      </aside>
    );
  }

  return (
    <aside className="pane sidebar-left left-rail">
      <div className="left-rail-head">
        <span className="left-rail-title">Fleet</span>
        <button
          type="button"
          className="obs-rail-toggle"
          onClick={onToggleCollapse}
          title="Hide sessions & library"
          aria-label="Hide sessions & library"
        >
          ‹
        </button>
      </div>
      <section className={`acc ${open.sessions ? 'open' : ''}`}>
        <button
          className="acc-header"
          aria-expanded={open.sessions}
          onClick={() => toggle('sessions')}
        >
          <span className={`acc-chev ${open.sessions ? 'open' : ''}`} aria-hidden>
            ▾
          </span>
          <span>Sessions</span>
        </button>
        {open.sessions && (
          <SessionsPane
            embedded
            selectedWorkspaceId={selectedWorkspaceId}
            busySessionIds={busySessionIds}
            waitingSessionIds={waitingSessionIds}
            openSessions={openSessions}
            sessionWindows={sessionWindows}
            currentSessionId={currentSessionId}
            showSessionCost={showSessionCost}
            maxSessions={maxSessions}
            maxSessionAgeDays={maxSessionAgeDays}
            {...sessionsDrawer}
            onResume={onResume}
            remoteResume={remoteResume}
            remoteNames={remoteNames}
            publishTargets={publishTargets}
          />
        )}
      </section>

      <section className={`acc ${open.library ? 'open' : ''}`}>
        <button
          className="acc-header"
          aria-expanded={open.library}
          onClick={() => toggle('library')}
        >
          <span className={`acc-chev ${open.library ? 'open' : ''}`} aria-hidden>
            ▾
          </span>
          <span>Library</span>
          {updateCount > 0 && (
            <span
              className="acc-badge"
              title={`${updateCount} installed ${updateCount === 1 ? 'loadout has' : 'loadouts have'} an update`}
            >
              ↑ {updateCount}
            </span>
          )}
        </button>
        {open.library && (
          <LibraryPane
            selectedWorkspace={selectedWorkspace}
            onChanged={onChanged}
            onInstalled={onLoadoutInstalled}
            onBrowse={onBrowse}
          />
        )}
      </section>

      <section className={`acc ${open.committee ? 'open' : ''}`}>
        <button
          className="acc-header"
          aria-expanded={open.committee}
          onClick={() => toggle('committee')}
        >
          <span className={`acc-chev ${open.committee ? 'open' : ''}`} aria-hidden>
            ▾
          </span>
          <span>Committee</span>
        </button>
        {open.committee && (
          <CommitteePane
            selectedWorkspace={selectedWorkspace}
            workspaces={workspaces}
            onChanged={onChanged}
          />
        )}
      </section>
    </aside>
  );
}
