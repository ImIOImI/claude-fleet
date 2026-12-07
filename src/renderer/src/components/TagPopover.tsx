// `#` tag picker for the Sessions rail: its own search field, selected tags
// first, then most-used. Esc or a click outside closes it.

import { useEffect, useRef, useState } from 'react';
import { tagPopoverRows } from '../sessionsView';

interface Props {
  counts: ReadonlyArray<[string, number]>;
  selected: readonly string[];
  onToggle: (tag: string) => void;
  onClear: () => void;
  onClose: () => void;
}

export function TagPopover({ counts, selected, onToggle, onClear, onClose }: Props): JSX.Element {
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const rows = tagPopoverRows(counts, selected, query);

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || (t as Element).closest?.('.sessions-tag-btn')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const row = ([t, n]: [string, number], on: boolean) => (
    <label key={t} className="tag-menu-item">
      <input type="checkbox" checked={on} onChange={() => onToggle(t)} />
      <span>{t}</span>
      <span className="tm-count">{n}</span>
    </label>
  );

  return (
    <div className="tag-popover" ref={ref} role="dialog" aria-label="Filter by tag">
      <input
        type="search"
        className="sessions-search"
        placeholder="Find a tag…"
        aria-label="Find a tag"
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {rows.selected.length > 0 && (
        <>
          <div className="tag-popover-label">
            Selected
            <button type="button" className="drawer-link" onClick={onClear}>
              Clear
            </button>
          </div>
          {rows.selected.map((r) => row(r, true))}
        </>
      )}
      <div className="tag-popover-label">{query.trim() ? 'Matches' : 'Most used'}</div>
      {rows.rest.length === 0 ? <div className="subdued tag-popover-empty">No tags</div> : rows.rest.map((r) => row(r, false))}
    </div>
  );
}
