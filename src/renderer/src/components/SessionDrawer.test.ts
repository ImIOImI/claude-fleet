// Static render in Node (no DOM): what a host's search reply can and can't put on screen.
import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SearchResults } from './SessionDrawer';
import type { FederatedSearchResult, SearchHitItem } from '../../../preload/federation';
import type { SessionListItem } from '../../../preload/index';

const hit = (over: Partial<SearchHitItem> = {}): SearchHitItem => ({
  origin: 'local', sessionId: 's1', workspaceId: 'W', workspaceName: 'mine', kind: 'turn', ts: null, text: 'hello', score: 0.8312, ...over
});
const render = (result: FederatedSearchResult, items = new Map<string, SessionListItem>()) =>
  renderToStaticMarkup(createElement(SearchResults, { result, label: 'Searching this desktop + review-bot', localItems: items, onOpen: () => undefined }));

describe('SearchResults', () => {
  it('renders host text as text, never markup', () => {
    const out = render({ hits: [hit({ origin: 'R1', workspaceName: '<b>bot</b>', text: '<img src=x onerror="alert(1)">\nline 2' })], unavailable: [] });
    expect(out).not.toContain('<img');
    expect(out).not.toContain('<b>');
    expect(out).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;\nline 2');
    expect(out).toContain('&lt;b&gt;bot&lt;/b&gt;');
  });

  it('groups by session, marks remote groups, names the scope and hides scores', () => {
    const out = render({ hits: [hit(), hit({ text: 'again' }), hit({ origin: 'R1', sessionId: 's2', workspaceName: 'review-bot' })], unavailable: [] });
    expect(out).toContain('3 matches in 2 sessions · Searching this desktop + review-bot');
    expect(out.match(/class="drawer-group"/g)).toHaveLength(2);
    expect(out.match(/remote-glyph/g)).toHaveLength(1);
    expect(out).not.toContain('0.83');
  });

  it('offers Read only for local sessions it can resolve', () => {
    const item = { id: 's1', workspaceId: 'W', workspaceName: 'mine', userSetName: 'My session', aiTitle: null, firstUserMessage: null,
      startedAt: null, lastActiveAt: null, eventCount: 1, usd: 0, workspaceColorHue: null, workspaceState: 'running', tags: [],
      headless: false, capture: false, chapterCount: 3, lastSummaryAt: 1 } as SessionListItem;
    const out = render({ hits: [hit(), hit({ origin: 'R1', sessionId: 's2' })], unavailable: [] }, new Map([['s1', item]]));
    expect(out).toContain('My session');
    expect(out).toContain('3 ch');
    expect(out.match(/Read →/g)).toHaveLength(1);
  });

  it('says which sources were left out and why', () => {
    const out = render({ hits: [], unavailable: [{ origin: 'R1', name: 'review-bot', reason: 'disabled' }] });
    expect(out).toContain('No matches');
    expect(out).toContain('1 source unavailable: review-bot (search off)');
  });
});
