// An in-app browser tab (D229). Main owns the page (a sandboxed native view);
// this component draws the toolbar and status line and reports where the
// page goes. The view paints above the DOM, so it is hidden whenever a menu
// or dialog overlaps it.

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BrowserTabState, ServingPort } from '../../../preload';
import { imageTabName, normalizeAddress } from '../../../preload/browserTypes';
import { containerPortOf, viewBounds } from '../browserTabs';
import { ipcErrorText } from '../remoteView';
import { usePortalMenu } from './portalMenu';
import type { NetworkGrant } from '../../../preload/networkAccess';
import type { WorkspaceNetwork } from '../../../preload/networkPolicy';
import { browserPolicyLine } from '../networkAccessView';

interface Props {
  workspaceId: string;
  workspaceName: string;
  tabId: string;
  initialUrl?: string;
  /** Pane showing, this tab active, workspace not paused. */
  visible: boolean;
  servingPorts: ServingPort[];
  /** The page committed a new http(s) URL (persisted with the tab). */
  onUrl: (tabId: string, url: string) => void;
  onError: (message: string) => void;
  /** On `ws-<id>`: the status line shows the gateway policy instead of the pre-gateway reach. */
  behindGateway?: boolean;
  /** Opens the workspace form at Network access. */
  onManageNetwork?: () => void;
}

/** The workspace's network policy and live grants, kept current; null until loaded or when `enabled` is false. */
function useNetworkPolicy(workspaceId: string, enabled: boolean): { net: WorkspaceNetwork; grants: NetworkGrant[] } | null {
  const [net, setNet] = useState<WorkspaceNetwork | null>(null);
  const [grants, setGrants] = useState<NetworkGrant[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let on = true;
    window.api.network.get(workspaceId).then((n) => on && setNet(n), () => undefined);
    window.api.network.grants(workspaceId).then((g) => on && setGrants(g), () => undefined);
    const offNet = window.api.network.onChanged((c) => c.workspaceId === workspaceId && setNet(c.network));
    const offGrants = window.api.network.onGrantsChanged((c) => c.workspaceId === workspaceId && setGrants(c.grants));
    return () => {
      on = false;
      offNet();
      offGrants();
    };
  }, [workspaceId, enabled]);
  return enabled && net ? { net, grants } : null;
}

const OVERLAY_SELECTOR = '.modal-backdrop, .ws-chip-menu, [role="menu"], [role="dialog"], [role="alertdialog"]';
const BOUNDS_POLL_MS = 200;

function visibleRects(selector: string, root: HTMLElement): DOMRect[] {
  const out: DOMRect[] = [];
  document.querySelectorAll<HTMLElement>(selector).forEach((el) => {
    if (root.contains(el)) return;
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return;
    out.push(el.getBoundingClientRect());
  });
  return out;
}

export function BrowserTab({ workspaceId, workspaceName, tabId, initialUrl, visible, servingPorts, onUrl, onError, behindGateway = false, onManageNetwork }: Props) {
  const policy = useNetworkPolicy(workspaceId, behindGateway);
  const [opened, setOpened] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [state, setState] = useState<BrowserTabState | null>(null);
  const [draft, setDraft] = useState(initialUrl && initialUrl !== 'about:blank' ? initialUrl : '');
  const [editing, setEditing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const onUrlRef = useRef(onUrl);
  onUrlRef.current = onUrl;
  const { menu, toggle, close } = usePortalMenu();

  useEffect(() => {
    let cancelled = false;
    setOpenError(null);
    window.api.browser.open(workspaceId, initialUrl, tabId).then(
      () => {
        if (!cancelled) setOpened(true);
      },
      (err) => {
        if (!cancelled) setOpenError(ipcErrorText(err));
      }
    );
    // Unmount means the workspace stopped or the tab closed; the tab reopens from its persisted URL.
    return () => {
      cancelled = true;
      void window.api.browser.close(tabId).catch(() => undefined);
    };
    // initialUrl only matters for the first open; later URLs live in main.
  }, [workspaceId, tabId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(
    () =>
      window.api.browser.onState((id, s) => {
        if (id !== tabId) return;
        setState(s);
        if (/^https?:/.test(s.url)) onUrlRef.current(tabId, s.url);
      }),
    [tabId]
  );

  useEffect(() => {
    if (!editing && state) setDraft(state.url === 'about:blank' ? '' : state.url);
  }, [state?.url, editing]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bounds: report the placeholder rect while shown; null otherwise.
  useEffect(() => {
    if (!opened || !visible) {
      void window.api.browser.setBounds(tabId, null).catch(() => undefined);
      return;
    }
    let last = '';
    const report = (): void => {
      const page = pageRef.current;
      const root = rootRef.current;
      if (!page || !root) return;
      const r = page.getBoundingClientRect();
      const next = viewBounds(r, visibleRects(OVERLAY_SELECTOR, root), visibleRects('.toast-stack > *', root));
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      void window.api.browser.setBounds(tabId, next).catch(() => undefined);
    };
    report();
    const ro = new ResizeObserver(report);
    if (pageRef.current) ro.observe(pageRef.current);
    window.addEventListener('resize', report);
    const t = setInterval(report, BOUNDS_POLL_MS);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', report);
      clearInterval(t);
      void window.api.browser.setBounds(tabId, null).catch(() => undefined);
    };
  }, [opened, visible, tabId]);

  useEffect(() => {
    if (opened && visible && !state?.url && !draft) inputRef.current?.focus();
  }, [opened, visible]); // eslint-disable-line react-hooks/exhaustive-deps

  function go(input: string): void {
    const url = normalizeAddress(input);
    if (!url) {
      onError(`Can't open "${input}": only http(s) addresses load in the browser.`);
      return;
    }
    setEditing(false);
    setDraft(url);
    inputRef.current?.blur();
    void window.api.browser.navigate(tabId, url).catch((err) => onError(ipcErrorText(err)));
  }

  const url = state?.url ?? initialUrl ?? '';
  const port = containerPortOf(url);
  const call = (fn: (id: string) => Promise<void>): void => void fn(tabId).catch((err) => onError(ipcErrorText(err)));

  return (
    <div className="browser-tab" ref={rootRef}>
      <div className="browser-bar">
        <button className="browser-btn" title="Back" aria-label="Back" disabled={!state?.canGoBack} onClick={() => call(window.api.browser.back)}>
          ←
        </button>
        <button className="browser-btn" title="Forward" aria-label="Forward" disabled={!state?.canGoForward} onClick={() => call(window.api.browser.forward)}>
          →
        </button>
        <button className="browser-btn" title="Reload" aria-label="Reload" disabled={!opened} onClick={() => call(window.api.browser.reload)}>
          ⟳
        </button>
        <form
          className="browser-addr"
          onSubmit={(e) => {
            e.preventDefault();
            go(draft);
          }}
        >
          <span className="browser-scope" title={`Reaches only what ${workspaceName} can reach; storage is kept for ${workspaceName}`}>
            <i aria-hidden="true" />
            {workspaceName}
          </span>
          <input
            ref={inputRef}
            className="browser-input"
            aria-label="Address"
            spellCheck={false}
            placeholder="localhost:3000, app:8080 or a URL"
            value={draft}
            onFocus={(e) => {
              setEditing(true);
              e.currentTarget.select();
            }}
            onBlur={() => setEditing(false)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setDraft(state?.url ?? '');
                e.currentTarget.blur();
              }
            }}
          />
          <button
            type="button"
            className="browser-addr-caret"
            title="This workspace's serving ports"
            aria-label="Serving ports"
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            onClick={(e) => {
              e.stopPropagation();
              toggle(e.currentTarget, 'addr', 'right');
            }}
          >
            ▾
          </button>
        </form>
        <button className="browser-text-btn" disabled={!opened} onClick={() => call(window.api.browser.devtools)}>
          DevTools
        </button>
        <button
          className="browser-text-btn"
          disabled={port === null}
          title={port === null ? 'Only localhost ports can open in your browser' : `Open port ${port} in your browser`}
          onClick={() => {
            if (port === null) return;
            void window.api.ports
              .open(workspaceId, port, 'rail', { target: 'external' })
              .then((r) => {
                if (r.hostPort === null) onError(`Nothing is answering on port ${port} in ${workspaceName} anymore.`);
              })
              .catch((err) => onError(ipcErrorText(err)));
          }}
        >
          Open externally ↗
        </button>
      </div>
      <div className="browser-page" ref={pageRef}>
        {openError && (
          <div className="browser-page-msg" role="status">
            <div className="browser-page-msg-title">Browser unavailable</div>
            <div>{openError}</div>
          </div>
        )}
        {!openError && state?.error && <div className="browser-page-msg subtle">{state.error}</div>}
      </div>
      <div className="browser-status">
        {imageTabName(state?.url ?? initialUrl ?? '') !== null ? (
          <span>
            image <b>read from {workspaceName}</b>
          </span>
        ) : behindGateway ? (
          <span className="browser-status-policy">
            <b>{policy ? browserPolicyLine(policy.net, policy.grants, Date.now()) : 'network policy: …'}</b>
            {onManageNetwork && (
              <button type="button" className="browser-status-link" onClick={onManageNetwork}>
                Network access…
              </button>
            )}
          </span>
        ) : (
          <span>
            reaches <b>localhost · {workspaceName}'s networks · internet</b>
          </span>
        )}
        <span>
          storage <b>kept for {workspaceName}</b>
        </span>
        <span className="browser-status-load">{state?.loading ? 'loading…' : state?.error ? `failed: ${state.error}` : state?.title ?? ''}</span>
      </div>
      {menu &&
        createPortal(
          <div
            className="ws-chip-menu browser-addr-menu"
            role="menu"
            style={{ position: 'fixed', top: menu.top, right: menu.right }}
            onClick={(e) => e.stopPropagation()}
          >
            {servingPorts.length === 0 && <div className="browser-addr-empty">Nothing serving in {workspaceName} yet</div>}
            {servingPorts.map((p) => (
              <button
                key={p.port}
                role="menuitem"
                onClick={() => {
                  close();
                  go(`http://localhost:${p.port}/`);
                }}
              >
                <span className="browser-addr-port">localhost:{p.port}</span>
                <span className="ws-chip-menu-hint">{p.label ?? p.cmdline ?? ''}</span>
              </button>
            ))}
          </div>,
          document.body
        )}
    </div>
  );
}
