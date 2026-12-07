# Summary drawer and one-row rail header — implementation plan (part 1 of #647)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the chapter summaries the app already generates in a drawer beside the Sessions rail, shrink the rail header to one row, and move transcript search into the drawer.

**Architecture:** Main gets two read-only IPC channels (`sessions:chapters`, `history:context`) plus two `sessions:list` fields. Chapter de-duplication is a pure module shared by both. The drawer is one renderer component owned by App, so the rail row and the session tab both open it. Search keeps the existing vector `history:search`; hybrid search is part 2.

**Tech Stack:** Electron main (Kysely over SQLite/Postgres), React renderer, vitest.

## Global Constraints

- Spec: `docs/superpowers/specs/2026-12-07-session-summaries-and-search-design.md`. Part 1 covers decisions 1–9 and 12–14. Decisions 10–11 (hybrid search) are part 2.
- **Deviation:** `history:context` takes `(sessionId, ts)` instead of `refEventId`. Turn embeddings store their event's `ts`, so the vector-only search pipeline, the host RPC and the MCP contract stay untouched. Part 2 may add `refEventId` when it rewrites search.
- **Deviation:** the session-tab ⋮ **Summary** item is enabled whenever the tab maps to a claude session. The drawer's "No summary yet" state covers sessions with zero chapters, because TerminalPane does not hold the session list.
- Remote rows have no chapters: no chapter icon, and Summary is disabled with the tooltip "Summaries for remote sessions aren't available yet".
- `history:context`: `before`/`after` default to 2, clamped 0–5; text messages only; each capped at 4,000 characters.
- Drawer: width `min(700px, available)`, no backdrop, Esc/✕ close, a click outside does not close it.
- Row tooltip delay about 350 ms; tag popover capped at 40 rows.
- Gate: `npm run typecheck:node`, `npm run typecheck:web`, `npx vitest run`. No UI verification in the container.

---

### Task 1: Chapter de-duplication and `sessions:list` fields

**Files:**
- Create: `src/main/chapters.ts`, `src/main/chapters.test.ts`
- Modify: `src/main/db.ts` (`listSessions`, new `listSessionChapters`), `src/preload/index.ts` (`SessionListItem`)

**Interfaces:**
- Produces: `dedupeChapters(rows: ChapterRow[]): Chapter[]` with `Chapter = { fromTs: number | null; toTs: number | null; summary: string; tags: string[]; model: string | null; generatedAt: number }`. Key `(from_ts)`, or `(summary)` when `from_ts` is NULL; keep the greatest `generated_at` (then the greatest id); order by `fromTs` (nulls first) then id.
- Produces: `listSessionChapters(sessionId): Promise<Chapter[]>`.
- Produces: `SessionListItem.chapterCount?: number`, `lastSummaryAt?: number | null`, computed in SQL as `COUNT(DISTINCT COALESCE(CAST(from_ts AS TEXT), 's:' || summary))` and `MAX(generated_at)` in the existing `listSessions` read transaction.

- [ ] Write the failing `chapters.test.ts`: duplicate windows collapse to the newest; NULL `from_ts` rows key on summary; ordering; malformed tags JSON gives `[]`.
- [ ] Implement `chapters.ts`; tests pass.
- [ ] Add the aggregate and `listSessionChapters` to `db.ts`. Add the db test (`src/main/db.chapters.test.ts`) against a temp SQLite db: count, last, and de-duplicated rows.
- [ ] Commit.

### Task 2: `history:context`

**Files:**
- Create: `src/main/sessionContext.ts`, `src/main/sessionContext.test.ts`
- Modify: `src/main/db.ts` (`sessionContextEvents`)

**Interfaces:**
- Produces: `pickContext(events: { id: number; ts: number; type: string; raw: string }[], matchId: number, before: number, after: number): ContextMessage[]`, with `ContextMessage = { role: 'user' | 'assistant'; ts: number; text: string; isMatch: boolean }`. It skips `isMeta`, tool-only and empty messages (text via `extractText`), caps text at 4,000 characters and clamps `before`/`after` to 0–5.
- Produces: `sessionContextEvents(sessionId, ts, window = 60)`. It finds the first user/assistant event at `ts` and returns up to `window` user/assistant events on each side, raw lines restored via `rawLine`.

- [ ] Write failing `pickContext` tests: window, skips tool/meta, clamping, cap, match missing returns `[]`.
- [ ] Implement; tests pass. Commit.

### Task 3: IPC, preload, SPEC

**Files:** `src/main/ipc.ts`, `src/main/perfIpc.ts`, `src/preload/index.ts`, `docs/SPEC.md`

- `sessions:chapters(sessionId)` and `history:context(sessionId, ts, opts)` both refuse a session whose workspace is not a live local manifest, and return `[]` for a session that isn't found.
- SPEC §6 IPC (the new channels and the `sessions:list` fields), §7 (the de-dup rule), §8 (the rail header, row hover actions, both ⋮ menus, the drawer). The §11 note is replaced by a part-2 note.

### Task 4: Renderer pure helpers

**Files:** `src/renderer/src/sessionsView.ts` (+ test), create `src/renderer/src/drawerView.ts` (+ test)

- `fuzzyIncludes(haystackWords: string[], query: string): boolean`. A case-insensitive substring match passes. Otherwise every token of 4 or more characters must be within Damerau edit distance 1 of some word, and shorter tokens must be substrings. `filterSessions` uses it for the title, workspace and tags.
- `tagPopoverRows(counts: [string, number][], selected: string[], query: string, cap = 40): { selected: [string, number][]; rest: [string, number][] }`.
- `groupHits(hits)` groups by `origin:sessionId`, in order of each group's best hit.
- `chaptersMarkdown(chapters, fmt)`, `chapterIndexForTs(chapters, ts)` (containing, else nearest), `lastSummaryLabel`.

### Task 5: Drawer component and App wiring

**Files:** create `src/renderer/src/components/SessionDrawer.tsx`; modify `App.tsx`, `TerminalPane.tsx`, `styles.css`

- App holds `drawer: DrawerState | null`, where `DrawerState = { mode: 'session'; item: SessionListItem; focusTs?: number | null; fromSearch?: boolean } | { mode: 'search'; query: string }`. It also holds the search results, kept in App so **Back** restores them without re-running.
- The drawer renders inside `.main-pane` (absolutely positioned at its left edge, which is the rail's right edge).
- TerminalPane tab ⋮ gains **Summary** (after Auto rename), calling `onShowSummary(brokerSessionId)`. App resolves the claude id from `openSessions` and the item from `sessions.list()`.

### Task 6: Rail header, tag popover and row hover actions

**Files:** `SessionsPane.tsx`, create `TagPopover.tsx`, `LeftRail.tsx` (pass-through props), `styles.css`, remove `TranscriptSearch.tsx` (its hit list moves into the drawer), e2e specs that reference `Transcripts`, `Tags ▾` or the refresh button.

### Task 7: Gate and PR

- Both typechecks, full vitest, commit, push, and open a PR that references #647 and lists the host checks.
