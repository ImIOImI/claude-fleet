import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GithubAccessRequestModal } from './GithubAccessRequestModal';
import type { GithubAccessRequestView } from '../../../preload';

const req: GithubAccessRequestView = {
  id: 'r1',
  workspaceId: 'w',
  workspaceName: 'work',
  tabName: null,
  repo: 'acme/web',
  op: 'git push',
  visibility: 'private',
  level: 'write',
  reason: null,
  createdAt: 0,
  timeoutAt: 300_000,
  ownerScope: { public: true, private: true }
};

describe('GithubAccessRequestModal', () => {
  it('renders Allow and Deny disabled until armed, so a click already in flight cannot answer a request just shown', () => {
    const h = renderToStaticMarkup(createElement(GithubAccessRequestModal, { request: req, more: 0 }));
    const buttons = [...h.matchAll(/<button type="button" class="btn (?:danger|primary)"([^>]*)>/g)].map((m) => m[1]);
    expect(buttons).toHaveLength(2);
    for (const attrs of buttons) expect(attrs).toMatch(/disabled/);
  });
});
