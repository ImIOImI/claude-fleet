// Session summary drawer: one session's chapters, or transcript search with
// results grouped by session. Anchored to the left rail's right edge over the
// main pane; no backdrop, so the terminal stays live behind it.

import { useEffect, useRef, useState } from 'react';
import { LOCAL_ORIGIN, type FederatedSearchResult, type SearchHitItem } from '../../../preload/federation';
import type { ContextMessage, SessionChapter, SessionListItem } from '../../../preload/index';
import {
  chapterIndexForHit,
  chaptersMarkdown,
  formatStamp,
  groupHits,
  sessionCountLabel,
  type HitGroup
} from '../drawerView';
import { searchUnavailableText } from '../sessionsView';
import { CloudGlyph } from './CloudGlyph';

export type DrawerRequest =
  | { kind: 'session'; item: SessionListItem; nonce: number }
  | { kind: 'search'; query: string; nonce: number };

/** What the drawer currently shows; App uses it for toggling and rail highlights. */
export type DrawerView = { mode: 'session'; sessionId: string } | { mode: 'search' };

interface Props {
  request: DrawerRequest;
  /** The rail's scope; null when nothing can be searched (no workspace selected). */
  searchTarget: { scope: 'all' | string; label: string } | null;
  isOpenTab: (sessionId: string) => boolean;
  onResume: (item: SessionListItem) => void;
  onClose: () => void;
  onViewChange: (view: DrawerView) => void;
  /** Workspace dot color for a session (App's colorFor). */
  colorOf: (item: SessionListItem) => string;
}

type Focus = Pick<SearchHitItem, 'kind' | 'text' | 'ts'>;
type View = { mode: 'session'; item: SessionListItem; focus: Focus | null; fromSearch: boolean } | { mode: 'search' };

const errText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function titleOf(s: SessionListItem): string {
  return s.userSetName || s.aiTitle || s.firstUserMessage || '(untitled session)';
}

function dateRange(a: number | null, b: number | null): string {
  if (a == null && b == null) return '';
  return `${formatStamp(a ?? b)} → ${formatStamp(b ?? a)}`;
}

export function SessionDrawer({ request, searchTarget, isOpenTab, onResume, onClose, onViewChange, colorOf }: Props): JSX.Element {
  const [view, setView] = useState<View>(() =>
    request.kind === 'session' ? { mode: 'session', item: request.item, focus: null, fromSearch: false } : { mode: 'search' }
  );
  const [query, setQuery] = useState(request.kind === 'search' ? request.query : '');
  const [search, setSearch] = useState<{ running: boolean; result: FederatedSearchResult | null; error: string | null; scope: string | null }>({
    running: false, result: null, error: null, scope: null
  });
  const [localItems, setLocalItems] = useState<Map<string, SessionListItem>>(new Map());
  const seq = useRef(0);

  // Return focus to whatever opened the drawer.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    if (request.kind === 'session') setView({ mode: 'session', item: request.item, focus: null, fromSearch: false });
    else {
      setView({ mode: 'search' });
      setQuery(request.query);
      if (request.query.trim()) void runSearch(request.query);
    }
    // Only a new request (nonce) re-targets the drawer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.nonce]);

  useEffect(() => {
    onViewChange(view.mode === 'session' ? { mode: 'session', sessionId: view.item.id } : { mode: 'search' });
  }, [view, onViewChange]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const runSearch = async (q: string): Promise<void> => {
    const text = q.trim();
    const scope = searchTarget?.scope ?? null;
    if (!text || !scope) return;
    const mine = ++seq.current;
    setSearch({ running: true, result: null, error: null, scope });
    try {
      const [result, rows] = await Promise.all([
        window.api.history.search(text, { scope }),
        window.api.sessions.list().catch(() => [] as SessionListItem[])
      ]);
      if (mine !== seq.current) return;
      setLocalItems(new Map(rows.map((r) => [r.id, r])));
      setSearch({ running: false, result, error: null, scope });
    } catch (e) {
      if (mine === seq.current) setSearch({ running: false, result: null, error: errText(e), scope });
    }
  };

  const openSession = (item: SessionListItem, focus: Focus | null): void =>
    setView({ mode: 'session', item, focus, fromSearch: true });

  return (
    <aside className="session-drawer" role="complementary" aria-label="Session summary">
      {view.mode === 'session' ? (
        <SessionView
          key={view.item.id}
          item={view.item}
          focus={view.focus}
          onBack={view.fromSearch ? () => setView({ mode: 'search' }) : null}
          isOpenTab={isOpenTab(view.item.id)}
          color={colorOf(view.item)}
          onResume={() => onResume(view.item)}
          onClose={onClose}
        />
      ) : (
        <div className="drawer-search">
          <div className="drawer-head">
            <form
              className="drawer-search-form"
              onSubmit={(e) => {
                e.preventDefault();
                void runSearch(query);
              }}
            >
              <input
                type="search"
                className="sessions-search"
                placeholder="Search transcripts…"
                aria-label="Search transcripts"
                autoFocus
                maxLength={2000}
                value={query}
                disabled={!searchTarget}
                onChange={(e) => setQuery(e.target.value)}
              />
            </form>
            <button type="button" className="drawer-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
              ✕
            </button>
          </div>
          <div className="drawer-body">
            {!searchTarget && <div className="drawer-note subdued">Select a workspace, or switch the rail to All, to search transcripts.</div>}
            {search.running && <div className="drawer-note subdued">Searching…</div>}
            {search.error && <div className="drawer-error" role="alert">{search.error}</div>}
            {search.result && !search.running && (
              <SearchResults
                result={search.result}
                label={searchTarget?.label ?? ''}
                localItems={localItems}
                onOpen={openSession}
              />
            )}
          </div>
        </div>
      )}
    </aside>
  );
}

function SessionView({
  item,
  focus,
  onBack,
  isOpenTab,
  color,
  onResume,
  onClose
}: {
  item: SessionListItem;
  focus: Focus | null;
  onBack: (() => void) | null;
  isOpenTab: boolean;
  color: string;
  onResume: () => void;
  onClose: () => void;
}): JSX.Element {
  const [chapters, setChapters] = useState<SessionChapter[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const focusRef = useRef<HTMLLIElement>(null);
  const remote = item.origin !== undefined && item.origin !== LOCAL_ORIGIN;

  useEffect(() => {
    if (remote) {
      setChapters([]);
      return;
    }
    let live = true;
    setError(null);
    window.api.sessions.chapters(item.id).then(
      (c) => live && setChapters(c),
      (e) => live && setError(errText(e))
    );
    return () => {
      live = false;
    };
  }, [item.id, remote, attempt]);

  const focusIdx = chapters && focus ? chapterIndexForHit(chapters, focus) : -1;
  useEffect(() => {
    focusRef.current?.scrollIntoView({ block: 'center' });
  }, [focusIdx, chapters]);

  const last = chapters && chapters.length > 0 ? Math.max(...chapters.map((c) => c.generatedAt)) : null;
  const copy = (): void => {
    if (!chapters) return;
    void navigator.clipboard.writeText(chaptersMarkdown(titleOf(item), chapters)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="drawer-session">
      {onBack && (
        <button type="button" className="drawer-back" onClick={onBack}>
          ← Back to results
        </button>
      )}
      <div className="drawer-head">
        <div className="drawer-title-block">
          <div className="drawer-title" title={titleOf(item)}>{titleOf(item)}</div>
          <div className="drawer-meta subdued">
            <span className="session-row-dot" style={{ background: color }} aria-hidden="true" />
            <span>{item.workspaceName}</span>
            {dateRange(item.startedAt, item.lastActiveAt) && <span>· {dateRange(item.startedAt, item.lastActiveAt)}</span>}
            {chapters && chapters.length > 0 && <span>· {chapters.length} chapter{chapters.length === 1 ? '' : 's'}</span>}
            {last != null && <span>· last summary {formatStamp(last)}</span>}
          </div>
        </div>
        <button type="button" className="drawer-close" aria-label="Close" title="Close (Esc)" onClick={onClose} autoFocus={!onBack}>
          ✕
        </button>
      </div>
      <div className="drawer-body">
        {error ? (
          <div className="drawer-error" role="alert">
            Couldn't load chapters: {error}{' '}
            <button type="button" className="btn-mini" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        ) : chapters === null ? (
          <div className="drawer-note subdued">Loading…</div>
        ) : chapters.length === 0 ? (
          <div className="drawer-empty">
            <strong>No summary yet</strong>
            {remote ? (
              <p>Summaries for remote sessions aren't available yet.</p>
            ) : (
              <>
                <p>A chapter is written every CF_SUMMARY_MIN_NEW_TURNS completed turns (default 20).</p>
                <p className="subdued">
                  {isOpenTab
                    ? 'This session is still running: its first chapter appears once it has enough new turns.'
                    : 'This session ended before it reached that many turns, so it has no chapters.'}
                </p>
              </>
            )}
          </div>
        ) : (
          <ol className={`drawer-chapters${focusIdx >= 0 ? ' focused' : ''}`}>
            {chapters.map((c, i) => (
              <li
                key={`${c.fromTs ?? 'n'}:${i}`}
                ref={i === focusIdx ? focusRef : undefined}
                className={`drawer-chapter${i === focusIdx ? ' match' : ''}`}
              >
                <div className="drawer-chapter-when subdued">
                  <span>{formatStamp(c.fromTs)}</span>
                  <span>→ {formatStamp(c.toTs)}</span>
                </div>
                <div className="drawer-chapter-body">
                  <p className="drawer-chapter-text">{c.summary}</p>
                  {c.tags.length > 0 && (
                    <div className="drawer-chapter-tags">
                      {c.tags.map((t) => (
                        <span key={t} className="tag">{t}</span>
                      ))}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
      <div className="drawer-foot">
        <button type="button" className="btn-mini" disabled={!chapters || chapters.length === 0} onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
        <span className="drawer-spacer" />
        <button type="button" className="btn-mini" onClick={onResume}>
          {isOpenTab ? 'Go to tab' : 'Resume'}
        </button>
      </div>
    </div>
  );
}

export function SearchResults({
  result,
  label,
  localItems,
  onOpen
}: {
  result: FederatedSearchResult;
  label: string;
  localItems: Map<string, SessionListItem>;
  onOpen: (item: SessionListItem, focus: Focus | null) => void;
}): JSX.Element {
  const groups = groupHits(result.hits);
  const unavailable = searchUnavailableText(result.unavailable);
  return (
    <>
      <div className="drawer-count subdued">
        {result.hits.length === 0 ? 'No matches' : sessionCountLabel(groups)}
        {label && ` · ${label}`}
      </div>
      <ul className="drawer-groups">
        {groups.map((g) => (
          <ResultGroup key={g.key} group={g} item={g.origin === LOCAL_ORIGIN ? localItems.get(g.sessionId) : undefined} onOpen={onOpen} />
        ))}
      </ul>
      {unavailable && <div className="sessions-unavailable subdued">{unavailable}</div>}
    </>
  );
}

function ResultGroup({
  group,
  item,
  onOpen
}: {
  group: HitGroup;
  item: SessionListItem | undefined;
  onOpen: (item: SessionListItem, focus: Focus | null) => void;
}): JSX.Element {
  const local = group.origin === LOCAL_ORIGIN;
  const [chapters, setChapters] = useState<SessionChapter[] | null>(null);
  const needsChapters = local && item !== undefined && group.hits.some((h) => h.kind === 'summary');
  useEffect(() => {
    if (!needsChapters) return;
    let live = true;
    window.api.sessions.chapters(group.sessionId).then((c) => live && setChapters(c), () => undefined);
    return () => {
      live = false;
    };
  }, [needsChapters, group.sessionId]);

  return (
    <li className="drawer-group">
      <div className="drawer-group-head">
        {!local && <CloudGlyph title={`Remote · ${group.workspaceName}`} />}
        <span className="drawer-group-title" title={item ? titleOf(item) : undefined}>
          {item ? titleOf(item) : local ? '(session)' : 'Remote session'}
        </span>
        <span className="subdued">
          {group.workspaceName}
          {item && dateRange(item.startedAt, item.lastActiveAt) && ` · ${dateRange(item.startedAt, item.lastActiveAt)}`}
          {item?.chapterCount ? ` · ${item.chapterCount} ch` : ''}
        </span>
        <span className="drawer-spacer" />
        {item && (
          <button type="button" className="drawer-link" onClick={() => onOpen(item, null)}>
            Read →
          </button>
        )}
      </div>
      <ul className="drawer-hits">
        {group.hits.map((h, i) => (
          <HitRow
            key={`${h.kind}:${h.ts ?? ''}:${i}`}
            hit={h}
            local={local}
            chapters={chapters}
            onOpen={item ? () => onOpen(item, h) : undefined}
          />
        ))}
      </ul>
    </li>
  );
}

function HitRow({
  hit,
  local,
  chapters,
  onOpen
}: {
  hit: SearchHitItem;
  local: boolean;
  chapters: SessionChapter[] | null;
  onOpen?: () => void;
}): JSX.Element {
  const [context, setContext] = useState<ContextMessage[] | null>(null);
  const wantsContext = local && hit.kind === 'turn' && hit.ts != null;
  useEffect(() => {
    if (!wantsContext) return;
    let live = true;
    window.api.history.context(hit.sessionId, hit.ts as number).then((c) => live && setContext(c), () => live && setContext([]));
    return () => {
      live = false;
    };
  }, [wantsContext, hit.sessionId, hit.ts]);

  if (hit.kind === 'summary') {
    const idx = chapters ? chapterIndexForHit(chapters, hit) : -1;
    return (
      <li className="drawer-hit">
        <button type="button" className="drawer-hit-btn" disabled={!onOpen} onClick={onOpen}>
          <span className="drawer-hit-label subdued">{idx >= 0 && chapters ? `chapter ${idx + 1}/${chapters.length}` : 'chapter'}</span>
          <span className="drawer-hit-text">{hit.text}</span>
        </button>
      </li>
    );
  }
  return (
    <li className="drawer-hit">
      <div className="drawer-hit-label subdued">turn · {formatStamp(hit.ts)}</div>
      {context && context.length > 0 ? (
        <div className="drawer-context">
          {context.map((m, i) => (
            <div key={`${m.ts}:${i}`} className={`drawer-msg${m.isMatch ? ' match' : ''}`}>
              <span className="drawer-msg-who">{m.role === 'user' ? 'You' : 'Claude'}</span>
              <span className="drawer-msg-time subdued">{formatStamp(m.ts)}</span>
              <div className="drawer-msg-text">{m.text}</div>
            </div>
          ))}
        </div>
      ) : (
        <div className="drawer-hit-text">{hit.text}</div>
      )}
      {onOpen && (
        <button type="button" className="drawer-link" onClick={onOpen}>
          Open in session →
        </button>
      )}
    </li>
  );
}
