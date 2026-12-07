# Session summary drawer, compact rail filters, and hybrid transcript search

**Date:** 2026-12-07 · **Status:** design approved, not implemented · **Issue:** #647
**Mockups:** https://claude.ai/code/artifact/b74f1ca3-82d8-40b1-8c48-af7601ad959e (sections "Live" and "F1"; the earlier rounds on that page were rejected)

## Problem

1. Chapter summaries are generated for every session (`session_summaries`, SPEC §6), but the app never shows their text. Only the latest chapter's tags reach the Sessions rail.
2. The Sessions rail header stacks five rows of controls (scope, title search, Transcripts, ↻, Tags) before the first session. The ↻ button has no visible effect, because the list already reloads itself.
3. Transcript search results render inside the narrow rail with no surrounding conversation, which makes them hard to read.
4. The tag list is too long to scroll: this workspace has 284 distinct tags across 19 sessions.
5. Transcript search is vector-only. It misses exact tokens such as `#565`, `transcript_offsets` or `v0.14.16`.

## Decisions

| # | Decision |
|---|---|
| 1 | A session's chapters open in a **drawer** that slides out from the right edge of the left rail, over the terminal. There is no modal. |
| 2 | The rail row's **⋮ menu keeps its current items** and gains **Summary**. The session-tab ⋮ in the top rail also gains **Summary**. |
| 3 | Hovering a row shows a **chapter icon** next to the ⋮, but **only when the session has at least one chapter**. Both float over the end of the title; neither reserves width. |
| 4 | Hovering a row with chapters shows a tooltip with the time of the **last recorded summary** and the chapter count. |
| 5 | Delete stays in the ⋮ menu with its existing inline confirmation. It does not become its own button. |
| 6 | The rail header shrinks to **one row**: the title-filter box, a `#` tag button (version B), and a transcript-search icon button. Scope moves into the Sessions heading line. ↻ is removed. |
| 7 | The tag picker is a popover with its own search field: selected tags first, then most-used. Selected tags show as chips under the box. |
| 8 | Transcript search runs only in the drawer. The rail's inline result list is removed, leaving one transcript search box. |
| 9 | Transcript results are grouped by session. A turn result shows the surrounding conversation, for local sessions only. |
| 10 | Transcript search becomes **hybrid**: vector plus keyword, merged by reciprocal rank fusion. |
| 11 | Remote hosts still receive **only the query vector** (option A). The keyword half runs locally only. |
| 12 | The drawer search follows the rail's scope but **ignores the rail's tag filter**, so a search is never silently narrowed. |
| 13 | The rail's title and tag matching becomes typo-tolerant. |
| 14 | Chapters are de-duplicated by time window on read (see *Chapter de-duplication*). |

## Rail vs drawer search

| | Rail box + `#` tags | Drawer |
|---|---|---|
| Finds | sessions | passages inside sessions |
| Matches against | title, workspace name, tags, exact session id | what was said: every turn and every summary chapter |
| Method | substring plus typo tolerance, in the renderer | hybrid vector + keyword |
| Runs | on every keystroke | on Enter |
| Result | the session list narrows | results grouped by session, with context |
| Scope | follows This ws / All | follows This ws / All |
| Tag filter | applies | ignored |

The two connect in both directions. When the rail matches nothing, its empty state offers **Search transcripts for "…"**, which opens the drawer with that query filled in. Opening a drawer result selects that session's row in the rail.

## Sessions rail (`SessionsPane.tsx`)

**Header**
- The heading line becomes `▾ SESSIONS` with a compact `This ws | All · N` segmented control on the right, replacing the full-width scope toggle.
- Below it is one control row: `[Search sessions…][#][transcript icon]`.
  - The `#` button carries a count badge while tags are selected.
  - The transcript icon is pressed while the drawer is in search mode.
- Removed: the ↻ button (the 60 s remote poll and the per-ingest reload already keep the list fresh), the `Transcripts` text button, the inline `TranscriptSearch` form and its hit list, and the separate `Tags ▾` / `N OF N` row.
- When tags are selected, a chip row sits under the control row. Clicking a chip's ✕ removes that tag.
- The group labels carry the counts: `Open · N`, and `Recent · N of M` while a filter is active.
- The Everyone / Mine owner filter for remote rows keeps its current place and behavior.

**Tag popover**
- Opens from `#`. Contents: a search field (focused on open), then **Selected** with a Clear link, then **Most used**, or **Matches** while typing. Each tag shows its count. The list is capped at 40 rows; typing narrows it.
- Click toggles a tag. Esc or a click outside closes the popover.
- Tag semantics are unchanged: a session matches if it has **any** of the selected tags.

**Typo-tolerant matching**
- Implemented as a pure function in `sessionsView.ts`, used by both the title box and the tag-popover search.
- A case-insensitive substring match wins first.
- Otherwise, every query token of 4 or more characters must reach some title word, workspace name or tag within edit distance 1, where an adjacent swap counts as one edit. Shorter tokens must match as substrings.
- An exact session id still matches as it does today.

**Row hover actions**
- The ⋮ and, for sessions with chapters, the chapter icon are absolutely positioned at the right of the title line. Behind them is a fade from transparent to the row's own background, which differs for the plain, open, current and confirming states.
- They show on `:hover` and `:focus-within`. The ⋮ stays visible while its menu is open, as it does today.
- The chapter icon toggles the drawer for that session.
- **Tooltip:** after about 350 ms on a row with chapters, it shows `last summary <date time> · N ch`. The time is the newest `generated_at` among the session's distinct chapters. The tooltip is hidden while the row's menu or delete confirmation is open.

**Row ⋮ menu (portaled, unchanged except for Summary)**
- Go to tab / Resume
- **Summary**: shows `N ch`, or is disabled with "none yet"
- Rename
- Unpublish (only when the workspace has publish targets)
- ─
- Delete (inline confirmation, unchanged)

**Remote rows** show no chapter icon. Their Summary item is disabled with the tooltip "Summaries for remote sessions aren't available yet".

## Session-tab ⋮ menu (`TerminalPane.tsx`)

The items become: Rename, Refresh, Auto rename, **Summary**, ─, End session… (where it exists today), Close. Summary uses the same enabled state and the same drawer as the rail.

## Drawer (`SessionDrawer.tsx`, new)

**Layout and behavior**
- Anchored to the right edge of the left rail, full height, width `min(700px, available)`, over the main pane. There is no backdrop, so the terminal stays visible and live.
- Esc or ✕ closes it. Clicking the icon or menu item that opened it toggles it closed. A click outside does **not** close it.
- Focus moves into the drawer on open and returns to the opener on close.
- Opening another session swaps the contents in place.

**Session mode**
- Header: the session title, the workspace dot and name, the date range, the distinct chapter count, and `last summary <time>`.
- Body: one block per chapter in time order. Each block has the time range (`from_ts → to_ts`) in a left column, the summary text at reading width, and the chapter's tags. Long sessions scroll inside the drawer.
- Footer:
  - **Copy** copies all chapters as Markdown: a `## <from> → <to>` heading for each chapter, followed by its text and a tag line.
  - **Resume** or **Go to tab** does the same thing as clicking the row title.
- When opened from a search result, a `← Back to results` bar sits above the header and restores the query and results without re-running the search. The matched chapter is highlighted and scrolled into view, and the other chapters are dimmed.
- **Empty state** (shown when the drawer is opened from search for a session with no chapters): "No summary yet". It explains that a chapter is written every `CF_SUMMARY_MIN_NEW_TURNS` completed turns (default 20), with one sentence each for a running session and an ended one.

**Search mode**
- A query field (focused) and ✕. Enter runs `history:search` with the rail's scope; nothing runs per keystroke.
- **Result count line:** `N matches in M sessions · <scope label>`. Unavailable sources show a note at the bottom, unchanged.
- **Grouping:** results are grouped by session, and groups are ordered by their best result's fused rank. A group header shows the session title, workspace, date range, chapter count, and a **Read →** link that opens session mode.
- **Chapter result:** labelled `chapter i/N`. Clicking it opens session mode on that chapter.
- **Turn result:** labelled `turn · <date>`.
  - Local sessions show a context block: up to 2 user or assistant text messages before the match and 2 after, each with `You` or `Claude` and the time. The matched message is highlighted, and an `Open in session →` link goes to the chapter whose `[from_ts, to_ts]` contains the turn's `ts`, or the nearest chapter otherwise.
  - Remote turn results show the result text only.
- **Highlighting** depends on `matchedBy`:
  - `words` or `both`: the matched terms are marked, using keyword-engine offsets.
  - `meaning`: no term marks. The result text is shown as the matching passage.
- The numeric score is no longer shown.

## Chapter de-duplication

The summarizer re-writes windows it has already summarized. In one real session, 50 rows covered only 37 distinct windows, and the first window was written about 13 times. Readers therefore de-duplicate as follows:
- The key is `(session_id, from_ts)`, keeping the row with the greatest `generated_at`.
- Rows with a NULL `from_ts` (migrated v6 rows) are keyed by `(session_id, summary)` instead.
- `chapterCount` is the number of distinct keys, and `lastSummaryAt` is the newest `generated_at`.

The summarizer bug itself is tracked in #648. This design only makes readers tolerate it.

## IPC changes (SPEC §6)

- `sessions:list` adds `chapterCount: number` and `lastSummaryAt: number | null` to each `SessionListItem`. They're computed in the same transaction that already loads the latest tags. Remote rows get `0` and `null`.
- New: `sessions:chapters(sessionId)` → `Chapter[]`, where `Chapter` is `{ fromTs, toTs, summary, tags: string[], model, generatedAt }`. The result is de-duplicated, ordered by `fromTs` (then id), local sessions only, and limited to the caller's visible workspaces, like `sessions:list`.
- New: `history:context(sessionId, refEventId, { before?: number, after?: number })` → `ContextMessage[]`, where `ContextMessage` is `{ role: 'user' | 'assistant', ts, text, isMatch }`.
  - `before` and `after` default to 2 and are clamped to 0–5. Only text messages count: tool calls, tool results, thinking blocks and meta lines are skipped. Each message's text is capped at 4,000 characters.
  - Local sessions only.
  - The text is read from the stored events with the same reconstruction `query include_raw` uses.
- `history:search`: each `SearchHitItem` gains `matchedBy: 'meaning' | 'words' | 'both'`, `refEventId: number | null` (local turn results only; `null` otherwise) and `highlights: Array<[start, end]>` (empty unless words matched). `score` is now the fused score.
- Remote `history:search` RPC: **unchanged.** The host is still sent only `{ vector, modelId, limit }`.

## Hybrid search

**Corpus.** No new ingestion. The keyword index covers `embeddings.text`, the same rows the vectors describe: turns are capped at 1,000 characters each, plus every summary chapter. That lets keyword and vector results join on `embeddings.id`. Text past 1,000 characters in a long turn stays unsearchable by both halves. Indexing full turn text is a possible later improvement.

**SQLite (migration to `user_version` 21)**
- Add `CREATE VIRTUAL TABLE embeddings_fts USING fts5(text, content='embeddings', content_rowid='id', tokenize='porter unicode61 remove_diacritics 2')`.
- Insert, delete and update triggers on `embeddings` keep it in sync. Rows with `text = ''` (placeholders) are never indexed.
- The migration only creates the table and triggers. Existing rows are indexed by a **background backfill** in id-ordered batches of 2,000 with a yield between batches, tracked by a watermark row. It starts after boot, like the embed backfill. Until the backfill finishes, the keyword half simply finds fewer rows.

**Postgres (state track)**
- Add the column `tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED` plus a GIN index. Adding a stored generated column rewrites the table, and `CREATE INDEX CONCURRENTLY` can't run inside the migration transaction. The plan must measure both on a populated database, and run them as a separate non-transactional step if they block for too long.
- fleet-host shares this track, so hosts get the column too. It's unused by federation under decision 11, but it lets the host's own MCP `search_transcripts` use hybrid search.

**Building the keyword query** (`hybridQuery.ts`, a pure function)
- `"quoted text"` becomes a phrase.
- A code-like token is matched as a phrase of its parts after tokenization. A token counts as code-like when it contains `_ . / # : -` or a digit next to a letter, for example `transcript_offsets`, `v0.14.16`, `#565` or `src/main/db.ts`.
- Remaining words of 3 or more characters, minus a short stop-word list, are OR'd together. The ranking (bm25 / ts_rank_cd) puts rows that match more terms first.
- An empty keyword query skips the keyword half.
- Output is an FTS5 `MATCH` string for SQLite and a `to_tsquery` expression for Postgres. Both are built from escaped terms; user syntax is never passed through.

**Execution**
1. Embed the query once (unchanged).
2. Run both halves in parallel, each taking its top 50, with the same filters: scope, current model for the vector half, no placeholders, no deleted sessions, and the optional `kind`.
   - **Vector:** the existing scan.
   - **Keyword:** `bm25(embeddings_fts)` on SQLite, `ts_rank_cd(tsv, q)` on Postgres.
3. The remote halves (decision 11) return vector-only results.
4. All vector results from every source are ranked into **one** list by cosine, which is comparable across sources (SPEC §7 *Score parity*). The local keyword results form a second list.
5. **Reciprocal rank fusion:** `score(row) = Σ 1 / (60 + rank)` over the lists the row appears in. Rows join by `(origin, embeddings.id)`. Keep the top `limit`.
6. `matchedBy` records which lists contained the row.
   - On SQLite, `highlights` come from FTS5 `highlight()` offsets.
   - On Postgres, they come from `ts_headline` with sentinel markers, which are then converted to offsets.

**MCP.** `search_transcripts` uses the same hybrid path and adds `matchedBy` to each result. The local and host MCP servers both use it, since the host has the query text locally.

## Error handling

- **Keyword half fails** (index missing mid-migration, an FTS error): log once per session through the errors table and return vector-only results. `matchedBy` is then `meaning` for every result.
- **Vector half unavailable** (embedder down): the keyword half still answers. The drawer shows a one-line note, "Matching by words only: the meaning index is unavailable". Today's whole-search failure only happens when **both** halves are unavailable.
- **`sessions:chapters` or `history:context` fails:** the drawer shows an inline error with Retry. The rest of the drawer keeps working.
- **Remote sources:** unchanged. Unreachable or disabled hosts are listed as unavailable.

## Testing

- **Unit (vitest):**
  - typo-tolerant matcher
  - tag-popover ordering (selected, then by count)
  - chapter de-duplication, including NULL `from_ts` rows
  - `hybridQuery` cases (phrases, code tokens, stop words, escaping)
  - RRF fusion as a pure function, with ties broken by origin then id
  - the context window, skipping tool, thinking and meta events
- **DB:**
  - the FTS sync triggers for insert, delete, replace, and placeholders never indexed
  - the batched backfill with its watermark and resume after restart
  - `sessions:list` `chapterCount` and `lastSummaryAt`
  - a SQLite/Postgres parity test on one fixture: the same keyword top-10 set and the same fused order
- **MCP:** update `mcpServer.test.ts` and `mcpServer.contract.json` together with the `tests/mcp-*.spec.ts` e2e for `matchedBy`.
- **E2E (Playwright, CI):**
  - The rail header has one control row.
  - The `#` popover filters tags and adds chips.
  - The row chapter icon opens the drawer.
  - The Summary item in the tab menu opens the same drawer.
  - Drawer search → result → Back.
- **Quality gate:** re-run the six-query August benchmark (`semantic-transcript-search`). Hybrid must place the expected session first on at least 5 of 6 queries, which is no worse than the best of vector (4/6) and SQL (5/6).
- **Cost gate before merge:**
  - FTS index size and backfill duration on a real `state.db` of about 2 GB, recorded in the PR.
  - Neither may block the main thread for more than 50 ms per batch. Verified with the existing perf spans plus a new `claude_fleet.index.fts_backfill` span.
- **No UI verification in the container:** UI PRs are gated on typecheck, unit tests and build, and Troy checks them on the host.

## Out of scope

- Fixing the summarizer re-writing windows it has already summarized (#648).
- Chapters and turn context for remote sessions. This needs host RPCs: a follow-up issue.
- Sending query text to hosts for remote keyword search (option B, a security-model change).
- Merging near-duplicate tags.
- Indexing turn text past 1,000 characters.

## SPEC.md updates when implemented

- §6 IPC: `sessions:list` fields, `sessions:chapters`, `history:context`, the `history:search` fields and the hybrid algorithm.
- §7 Data model: schema v21 `embeddings_fts` and its triggers, the Postgres `tsv` column and index, and the chapter de-duplication rule.
- §8 User flows: the rail header, row hover actions, both ⋮ menus, and the drawer.
- §11 Open decisions: remote chapters and context, and remote keyword search (option B).
