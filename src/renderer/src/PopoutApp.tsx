// A pop-out window (D234): one workspace's tab strip and stack, with only the
// tabs main placed in this window.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ServingPort, WindowsState } from '../../preload';
import { windowOfTabs } from '../../preload/windowTypes';
import { colorFor, type WorkspaceSummary } from './App';
import { TerminalPane } from './components/TerminalPane';
import { initialWindowsState, popoutTitle } from './popoutWindows';

const WORKSPACE_POLL_MS = 3000;
const NO_SUMMARY = null;
const CREDS_COPY = { title: '', note: '' };

export function PopoutApp({ workspaceId }: { workspaceId: string }) {
  const [ws, setWs] = useState<WorkspaceSummary | null | undefined>(undefined);
  const [windows, setWindows] = useState<WindowsState | null>(() => initialWindowsState());
  const [notice, setNotice] = useState<string | null>(null);
  const [ports, setPorts] = useState<ServingPort[]>([]);
  const [browserRequest, setBrowserRequest] = useState<{ url: string; newTab: boolean; token: number } | null>(null);
  const tokenRef = useRef(0);

  useEffect(() => {
    let live = true;
    void window.api.windows.list().then((s) => live && setWindows(s));
    const off = window.api.windows.onChanged(setWindows);
    return () => {
      live = false;
      off();
    };
  }, []);

  useEffect(() => {
    let live = true;
    const poll = async (): Promise<void> => {
      const list = (await window.api.workspace.list()) as WorkspaceSummary[];
      if (live) setWs(list.find((w) => w.id === workspaceId) ?? null);
    };
    void poll();
    const t = setInterval(() => void poll(), WORKSPACE_POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [workspaceId]);

  useEffect(() => {
    void window.api.ports.list().then((all) => setPorts(all.find((p) => p.workspaceId === workspaceId)?.ports ?? []));
    const offPorts = window.api.ports.onChanged((id, p) => {
      if (id === workspaceId) setPorts(p);
    });
    const offOpen = window.api.browser.onOpenRequest((req) => {
      if (req.workspaceId === workspaceId) setBrowserRequest({ url: req.url, newTab: true, token: ++tokenRef.current });
    });
    const offNotice = window.api.browser.onNotice((n) => {
      if (n.workspaceId === workspaceId) setNotice(n.message);
    });
    return () => {
      offPorts();
      offOpen();
      offNotice();
    };
  }, [workspaceId]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 8000);
    return () => clearTimeout(t);
  }, [notice]);

  const tabCount = useMemo(() => {
    const placed = windowOfTabs(windows);
    return [...placed.values()].filter((id) => id === windows?.selfWindowId).length;
  }, [windows]);
  const name = ws?.name ?? 'workspace';
  useEffect(() => {
    document.title = popoutTitle(name, tabCount);
  }, [name, tabCount]);

  const warm = !!ws && (ws.state === 'running' || ws.state === 'paused') && !!ws.containerId;
  const focusMain = (): void => {
    if (windows?.mainWindowId != null) void window.api.windows.focus(windows.mainWindowId).catch(() => undefined);
  };

  return (
    <div className="popout-app" style={ws ? { ['--hue' as never]: colorFor(ws) } : undefined}>
      <div className="popout-band" aria-hidden="true" />
      <main className="main-pane popout-main">
        <div className="main-body">
          {ws && warm ? (
            <TerminalPane
              containerId={ws.containerId!}
              workspaceId={ws.id}
              workspaceName={ws.name}
              popout
              windows={windows}
              visible
              paused={ws.state === 'paused'}
              mirrorDefault={ws.mirror.default}
              cleanupDefault={ws.mirror.cleanup}
              summary={NO_SUMMARY}
              credsCopy={CREDS_COPY}
              canShell={ws.kind === 'container'}
              canBrowse={ws.kind === 'container'}
              servingPorts={ports}
              browserRequest={browserRequest}
              onBrowserRequestConsumed={() => setBrowserRequest(null)}
              onShellError={setNotice}
              onBrowserError={setNotice}
              onWindowError={setNotice}
              onResume={() => void window.api.workspace.start(ws.id).catch((e: unknown) => setNotice(String(e)))}
            />
          ) : ws === undefined ? null : (
            <div className="empty popout-stopped">
              <div className="paused-card">
                <div className="paused-title">{ws ? `${ws.name} is stopped` : 'workspace not found'}</div>
                <div className="paused-help">
                  {ws
                    ? 'Its tabs stay in this window and reattach when the workspace starts.'
                    : 'This workspace no longer exists.'}
                </div>
                <button className="btn primary" onClick={focusMain}>
                  Show main window
                </button>
              </div>
            </div>
          )}
        </div>
      </main>
      {notice && (
        <div className="popout-notice" role="status" onClick={() => setNotice(null)}>
          {notice}
        </div>
      )}
    </div>
  );
}
