// Remembers pty handles after main forgets them, so a resize or keystroke
// aimed at a dead handle can say which workspace it was and whether the
// remote reconnected since it was minted (#681).

export type StaleOp = 'resize' | 'input';

export interface StaleHandleReport {
  ptyHandleId: string;
  op: StaleOp;
  workspaceId: string | null;
  /** Minted by this process (false: a handle from before an app restart, or evicted). */
  known: boolean;
  endedWith: string | null;
  reconnectedSinceMint: boolean;
}

export interface StaleHandleTracker {
  minted(handle: string, workspaceId: string | null): void;
  ended(handle: string, reason: string): void;
  reconnected(workspaceId: string): void;
  /** The report for the first miss on a handle; null after that. */
  unknown(handle: string, op: StaleOp): StaleHandleReport | null;
}

interface Entry {
  workspaceId: string | null;
  reconnectsAtMint: number;
  endedWith: string | null;
  reported: boolean;
}

export function createStaleHandleTracker(cap = 1000): StaleHandleTracker {
  const handles = new Map<string, Entry>();
  const reconnects = new Map<string, number>();
  const put = (h: string, e: Entry): void => {
    handles.delete(h);
    handles.set(h, e);
    while (handles.size > cap) handles.delete(handles.keys().next().value as string);
  };
  return {
    minted(handle, workspaceId) {
      put(handle, { workspaceId, reconnectsAtMint: workspaceId ? (reconnects.get(workspaceId) ?? 0) : 0, endedWith: null, reported: false });
    },
    ended(handle, reason) {
      const e = handles.get(handle);
      if (e && e.endedWith === null) e.endedWith = reason;
    },
    reconnected(workspaceId) {
      reconnects.set(workspaceId, (reconnects.get(workspaceId) ?? 0) + 1);
    },
    unknown(handle, op) {
      const e = handles.get(handle);
      if (e?.reported) return null;
      const report: StaleHandleReport = {
        ptyHandleId: handle,
        op,
        workspaceId: e?.workspaceId ?? null,
        known: e !== undefined,
        endedWith: e?.endedWith ?? null,
        reconnectedSinceMint: !!e?.workspaceId && (reconnects.get(e.workspaceId) ?? 0) > e.reconnectsAtMint
      };
      put(handle, { workspaceId: report.workspaceId, reconnectsAtMint: e?.reconnectsAtMint ?? 0, endedWith: report.endedWith, reported: true });
      return report;
    }
  };
}
