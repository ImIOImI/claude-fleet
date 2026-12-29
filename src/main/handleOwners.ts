// Which window attached each pty handle. A closing window (a popout whose last
// tab went back to main) tears its renderer down without running React
// cleanup, so its `pty:detach` never arrives. Without this its handle would
// keep the broker's one-writer slot and the main window's re-attach would fail
// `already attached`.

export interface HandleOwner {
  id: number;
  once(event: 'destroyed', fn: () => void): unknown;
}

export interface HandleOwners {
  add(owner: HandleOwner, handle: string): void;
  remove(handle: string): void;
}

export function createHandleOwners(detach: (handle: string) => void): HandleOwners {
  const byOwner = new Map<number, Set<string>>();
  const ownerOf = new Map<string, number>();
  return {
    add(owner, handle) {
      let set = byOwner.get(owner.id);
      if (!set) {
        const mine = (set = new Set());
        byOwner.set(owner.id, mine);
        owner.once('destroyed', () => {
          byOwner.delete(owner.id);
          for (const h of mine) {
            ownerOf.delete(h);
            detach(h);
          }
        });
      }
      set.add(handle);
      ownerOf.set(handle, owner.id);
    },
    remove(handle) {
      const id = ownerOf.get(handle);
      if (id === undefined) return;
      ownerOf.delete(handle);
      byOwner.get(id)?.delete(handle);
    }
  };
}
