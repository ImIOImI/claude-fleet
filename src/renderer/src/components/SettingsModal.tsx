// App-level settings: the fleet root — the single host directory that holds
// every workspace's private folder (<root>/<id>) and the shared folder
// (<root>/shared) mounted into every container (changing it takes effect for
// new containers and on the next restart of existing ones) — plus the
// hardware-acceleration toggle (applied at the next app launch).

import { EndpointServerControl, ipcErrorText } from './EndpointServerControl';
import { useEffect, useState } from 'react';
import type { PerfStatusPayload, UsageBudgetPreset, UiPrefs } from '../../../preload';
import { clampDailyCap, DAILY_CAP_DEFAULT } from '../../../preload/captureSettings';
import { ModalBackdrop } from './ModalBackdrop';
import { NotificationsSettings } from './NotificationsSettings';
import { AccountSettings } from './AccountSettings';
import { VaultSettings } from './VaultSettings';
import { StorageSettings } from './StorageSettings';

/** Compact token formatter for preset labels (e.g. 19_000_000 → "19M"). */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

/** Dropdown presets for the Display filters; 0 = All/unlimited. */
const SESSION_COUNT_PRESETS = [0, 10, 25, 50, 100];
const SESSION_AGE_PRESETS = [0, 1, 7, 30, 90];

/** "1 day" / "7 days" / "All" labels for the age dropdown. */
function ageLabel(days: number): string {
  if (days === 0) return 'All';
  return days === 1 ? '1 day' : `${days} days`;
}

/** Mirrors the ModelEndpoint shape from src/main/endpoints.ts. */
interface ModelEndpoint {
  id: string;
  name: string;
  baseUrl: string;
  modelId: string;
  smallFastModelId?: string;
  contextLength?: number;
  hasApiKey: boolean;
  notes?: string;
  server?: { start: string; stop: string; wslDistro?: string; idleMinutes?: number };
}

interface EndpointFormState {
  id?: string; // present when editing
  name: string;
  baseUrl: string;
  modelId: string;
  smallFastModelId: string;
  contextLength: string;
  notes: string;
  apiKey: string;
  serverStart: string;
  serverStop: string;
  serverDistro: string;
  serverIdle: string;
}

function blankForm(): EndpointFormState {
  return { name: '', baseUrl: '', modelId: '', smallFastModelId: '', contextLength: '', notes: '', apiKey: '', serverStart: '', serverStop: '', serverDistro: '', serverIdle: '' };
}

function formFromEndpoint(ep: ModelEndpoint): EndpointFormState {
  return {
    id: ep.id,
    name: ep.name,
    baseUrl: ep.baseUrl,
    modelId: ep.modelId,
    smallFastModelId: ep.smallFastModelId ?? '',
    contextLength: ep.contextLength != null ? String(ep.contextLength) : '',
    notes: ep.notes ?? '',
    apiKey: '', // never prefilled — vault secret
    serverStart: ep.server?.start ?? '',
    serverStop: ep.server?.stop ?? '',
    serverDistro: ep.server?.wslDistro ?? '',
    serverIdle: ep.server?.idleMinutes != null ? String(ep.server.idleMinutes) : ''
  };
}

export type ActiveTab = 'settings' | 'endpoints' | 'notifications' | 'account' | 'vault';

interface Props {
  onClose: () => void;
  /** Called after a successful save with the new config so the app can refresh. */
  onSaved: (config: { fleetRoot: string; sharedDir: string }) => void;
  /** Open the modal directly on this tab (default: 'settings'). */
  initialTab?: ActiveTab;
  /** Workspace names for the Notifications tab's rule labels. */
  names?: Record<string, string>;
  /** Workspaces for the Vault tab's lines and publish picker. */
  workspaces?: { id: string; name: string; kind: 'container' | 'local' | 'remote'; envStale?: boolean }[];
  /** Vault tab: apply a pending line's env (recreate / restart sessions). */
  onApplyEnv?: (workspaceId: string) => Promise<void>;
  /** Vault tab: expand and scroll to this key on open. */
  focusKey?: string;
}

export function SettingsModal({ onClose, onSaved, initialTab, names = {}, workspaces = [], focusKey: initialFocusKey, onApplyEnv }: Props) {
  const [activeTab, setActiveTab] = useState<ActiveTab>(initialTab ?? 'settings');
  const [focusKey, setFocusKey] = useState(initialFocusKey);

  // ── Settings tab state ──────────────────────────────────────────────────
  const [fleetRoot, setFleetRoot] = useState('');
  const [hwaDisabled, setHwaDisabled] = useState(false);
  const [capturePty, setCapturePty] = useState('');
  const [capturePtyInitial, setCapturePtyInitial] = useState('');
  const [captureOn, setCaptureOn] = useState(false);
  const [captureOnInitial, setCaptureOnInitial] = useState(false);
  const [termRenderer, setTermRenderer] = useState<'dom' | 'canvas' | 'webgl'>('dom');
  const [termRendererInitial, setTermRendererInitial] = useState<'dom' | 'canvas' | 'webgl'>('dom');
  // The persisted HWA value at open time — used to know whether the toggle
  // actually changed, so we only nudge "restart to apply" when it did.
  const [hwaInitial, setHwaInitial] = useState(false);
  const [autoReload, setAutoReload] = useState(true);
  // Plan-usage budget for the observability rail's "tokens left" bar.
  const [budgetPreset, setBudgetPreset] = useState<UsageBudgetPreset>('pro');
  const [budgetCustom, setBudgetCustom] = useState('');
  const [budgetPresets, setBudgetPresets] = useState({ pro: 0, max5: 0, max20: 0 });
  const [budgetWindowHours, setBudgetWindowHours] = useState(5);
  // Display prefs: budget-bar/session-cost visibility + list filters.
  const [uiPrefs, setUiPrefsState] = useState<UiPrefs>({
    showBudgetBar: true,
    showSessionCost: true,
    maxSessions: 0,
    maxSessionAgeDays: 0
  });
  // Perf-telemetry settings state.
  const [perfTelemetry, setPerfTelemetryState] = useState(true);
  const [perfOtlpEnabled, setPerfOtlpEnabled] = useState(false);
  const [perfOtlpEndpoint, setPerfOtlpEndpoint] = useState('');
  const [perfStatus, setPerfStatus] = useState<PerfStatusPayload | null>(null);
  // Global knowledge-capture switch (#483).
  const [knowledgeCapture, setKnowledgeCaptureState] = useState(true);
  const [dailyCap, setDailyCap] = useState(String(DAILY_CAP_DEFAULT));
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ── Model Endpoints tab state ───────────────────────────────────────────
  const [endpoints, setEndpoints] = useState<ModelEndpoint[]>([]);
  const [endpointsLoaded, setEndpointsLoaded] = useState(false);
  const [wslDistros, setWslDistros] = useState<string[]>([]);
  /** Remounts the form's server button after a start it didn't make, so it re-reads the state at once. */
  const [serverRuns, setServerRuns] = useState(0);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<EndpointFormState>(blankForm());
  const [epBusy, setEpBusy] = useState(false);
  const [epError, setEpError] = useState<string | null>(null);
  const [probeInFlight, setProbeInFlight] = useState(false);
  const [probeResult, setProbeResult] = useState<{ ok: boolean; message: string } | null>(null);

  // ── Load settings on mount ──────────────────────────────────────────────
  useEffect(() => {
    let live = true;
    void window.api.config.get().then((cfg) => {
      if (live) {
        setFleetRoot(cfg.fleetRoot);
        setHwaDisabled(cfg.disableHardwareAcceleration);
        setHwaInitial(cfg.disableHardwareAcceleration);
        setTermRenderer(cfg.terminalRenderer ?? 'dom');
        setTermRendererInitial(cfg.terminalRenderer ?? 'dom');
        // `?? ''` deliberately: these are optional on the IPC payload, and a
        // missing one previously made Save throw on .trim() — taking every
        // other setting down with it.
        setCapturePty(cfg.capturePty ?? '');
        setCapturePtyInitial(cfg.capturePty ?? '');
        setCaptureOn(cfg.captureEnabled ?? false);
        setCaptureOnInitial(cfg.captureEnabled ?? false);
        setAutoReload(cfg.autoReloadLoadouts);
        // Guard: a partial config (e.g. an old build, or a test stub) shouldn't
        // break the modal — the budget control just falls back to its defaults.
        if (cfg.usageBudget) {
          setBudgetPreset(cfg.usageBudget.preset);
          setBudgetCustom(String(cfg.usageBudget.customTokens));
          setBudgetPresets(cfg.usageBudget.presets);
          setBudgetWindowHours(cfg.usageBudget.windowHours);
        }
        if (cfg.uiPrefs) setUiPrefsState(cfg.uiPrefs);
        if (cfg.perfTelemetry !== undefined) {
          setPerfTelemetryState(cfg.perfTelemetry);
        }
        if (cfg.perfOtlp) {
          setPerfOtlpEnabled(cfg.perfOtlp.enabled);
          setPerfOtlpEndpoint(cfg.perfOtlp.endpoint ?? '');
        }
        if (cfg.knowledgeCapture !== undefined) {
          setKnowledgeCaptureState(cfg.knowledgeCapture);
        }
        if (cfg.knowledgeCaptureDailyCap !== undefined) setDailyCap(String(cfg.knowledgeCaptureDailyCap));
        setLoaded(true);
      }
    });
    return () => {
      live = false;
    };
  }, []);

  // ── Live perf-telemetry status (5 s poll) ──────────────────────────────
  useEffect(() => {
    let alive = true;
    const tick = () =>
      window.api.perf.status().then((s) => { if (alive) setPerfStatus(s); }).catch(() => undefined);
    tick();
    const t = setInterval(tick, 5000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // ── Load endpoints when tab is first activated ──────────────────────────
  useEffect(() => {
    if (activeTab !== 'endpoints' || endpointsLoaded) return;
    let live = true;
    void (window.api.endpoints.list() as Promise<ModelEndpoint[]>).then((list) => {
      if (live) {
        setEndpoints(list);
        setEndpointsLoaded(true);
      }
    });
    return () => {
      live = false;
    };
  }, [activeTab, endpointsLoaded]);

  // Windows only: where a server's start/stop commands run.
  useEffect(() => {
    if (!showForm) return;
    void window.api.local.listWslDistros().then((r) => setWslDistros(r.distros), () => {});
  }, [showForm]);

  async function refreshEndpoints(): Promise<void> {
    const list = await (window.api.endpoints.list() as Promise<ModelEndpoint[]>);
    setEndpoints(list);
  }

  // ── Settings tab handlers ───────────────────────────────────────────────
  const browse = async () => {
    const picked = await window.api.dialog.pickDirectory(fleetRoot.trim() || undefined);
    if (picked) setFleetRoot(picked);
  };

  const save = async () => {
    if (busy) return;
    const trimmed = fleetRoot.trim();
    if (!trimmed) {
      setError('Fleet root cannot be empty.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Directory first, so enabling in the same save has a path to use.
      if (capturePty.trim() !== capturePtyInitial.trim()) {
        await window.api.config.setCapturePty(capturePty.trim());
      }
      if (captureOn !== captureOnInitial) {
        await window.api.config.setCaptureEnabled(captureOn);
      }
      if (termRenderer !== termRendererInitial) {
        await window.api.config.setTerminalRenderer(termRenderer);
      }
      if (hwaDisabled !== hwaInitial) {
        await window.api.config.setHardwareAccelDisabled(hwaDisabled);
      }
      await window.api.config.setAutoReloadLoadouts(autoReload);
      const customTokens = Math.max(0, Math.round(Number(budgetCustom) || 0));
      await window.api.config.setUsageBudget(budgetPreset, customTokens);
      await window.api.config.setUiPrefs(uiPrefs);
      await window.api.config.setPerfTelemetry(perfTelemetry);
      await window.api.config.setPerfOtlp(perfOtlpEnabled, perfOtlpEndpoint);
      await window.api.config.setKnowledgeCapture(knowledgeCapture);
      await window.api.config.setKnowledgeCaptureDailyCap(clampDailyCap(dailyCap.trim() === '' ? undefined : Number(dailyCap)));
      const cfg = await window.api.config.setFleetRoot(trimmed);
      onSaved(cfg);
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  // ── Endpoint tab handlers ───────────────────────────────────────────────
  const openAddForm = () => {
    setForm(blankForm());
    setEpError(null);
    setProbeResult(null);
    setShowForm(true);
  };

  const openEditForm = (ep: ModelEndpoint) => {
    setForm(formFromEndpoint(ep));
    setEpError(null);
    setProbeResult(null);
    setShowForm(true);
  };

  const cancelForm = () => {
    setShowForm(false);
    setForm(blankForm());
    setEpError(null);
    setProbeResult(null);
  };

  const updateField = (field: keyof EndpointFormState, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    // Clear probe result when form fields change so stale result isn't shown.
    if (field === 'baseUrl' || field === 'modelId' || field === 'apiKey') {
      setProbeResult(null);
    }
  };

  const testConnection = async () => {
    if (probeInFlight) return;
    const baseUrl = form.baseUrl.trim();
    const modelId = form.modelId.trim();
    if (!baseUrl || !modelId) {
      setEpError('Base URL and Model ID are required to test the connection.');
      return;
    }
    setProbeInFlight(true);
    setProbeResult(null);
    setEpError(null);
    try {
      const result = await (window.api.endpoints.probe(
        baseUrl,
        modelId,
        form.apiKey.trim() || null
      ) as Promise<{ ok: boolean; status?: number; message: string }>);
      setProbeResult(result);
    } catch (err) {
      setEpError(String(err));
    } finally {
      setProbeInFlight(false);
    }
  };

  /** Save the form without closing it; null when it can't be saved (the error is shown). */
  const persistForm = async (): Promise<ModelEndpoint | null> => {
    if (epBusy) return null;
    const start = form.serverStart.trim();
    const stop = form.serverStop.trim();
    if (!start !== !stop) {
      setEpError('Fill in both the start and stop commands, or leave both empty.');
      return null;
    }
    setEpBusy(true);
    setEpError(null);
    try {
      const input = {
        id: form.id,
        name: form.name.trim(),
        baseUrl: form.baseUrl.trim(),
        modelId: form.modelId.trim(),
        smallFastModelId: form.smallFastModelId.trim() || undefined,
        contextLength: form.contextLength.trim() ? Number(form.contextLength.trim()) : undefined,
        notes: form.notes.trim() || undefined,
        server: start
          ? { start, stop, wslDistro: form.serverDistro || undefined, idleMinutes: Number(form.serverIdle) || undefined }
          : undefined
      };
      const saved = await (window.api.endpoints.save(input) as Promise<ModelEndpoint>);
      if (form.apiKey.trim()) {
        await window.api.endpoints.setApiKey(saved.id, form.apiKey.trim());
      }
      await refreshEndpoints();
      return saved;
    } catch (err) {
      setEpError(ipcErrorText(err));
      return null;
    } finally {
      setEpBusy(false);
    }
  };

  const saveEndpoint = async () => {
    if (await persistForm()) cancelForm();
  };

  /** The start button runs the saved commands, so save what's on screen first. */
  const saveForStart = async (): Promise<ModelEndpoint | null> => {
    const saved = await persistForm();
    if (!saved) return null;
    setProbeResult(null);
    setForm((prev) => ({ ...prev, id: saved.id, apiKey: '' }));
    return saved;
  };

  const startUnsaved = async () => {
    const saved = await saveForStart();
    if (!saved) return;
    const run = window.api.endpoints.serverRun(saved.id, 'start');
    setServerRuns((n) => n + 1);
    await run.catch((e: unknown) => setEpError(ipcErrorText(e)));
  };

  const deleteEndpoint = async (ep: ModelEndpoint) => {
    if (!confirm(`Delete endpoint "${ep.name}"? This cannot be undone.`)) return;
    try {
      await window.api.endpoints.delete(ep.id);
      await refreshEndpoints();
    } catch (err) {
      setEpError(String(err));
    }
  };

  return (
    <ModalBackdrop onClose={onClose}>
      <div className="modal modal-tabbed settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-tabs" role="tablist">
          <div
            className={`modal-tab${activeTab === 'settings' ? ' active' : ''}`}
            aria-current={activeTab === 'settings' ? 'page' : undefined}
            onClick={() => setActiveTab('settings')}
            style={{ cursor: 'pointer' }}
          >
            Settings
          </div>
          <div
            className={`modal-tab${activeTab === 'endpoints' ? ' active' : ''}`}
            aria-current={activeTab === 'endpoints' ? 'page' : undefined}
            onClick={() => setActiveTab('endpoints')}
            style={{ cursor: 'pointer' }}
          >
            Model Endpoints
            {endpoints.length > 0 && (
              <span className="modal-tab-count">{endpoints.length}</span>
            )}
          </div>
          <div
            className={`modal-tab${activeTab === 'notifications' ? ' active' : ''}`}
            aria-current={activeTab === 'notifications' ? 'page' : undefined}
            onClick={() => setActiveTab('notifications')}
            style={{ cursor: 'pointer' }}
          >
            Notifications
          </div>
          <div
            className={`modal-tab${activeTab === 'account' ? ' active' : ''}`}
            aria-current={activeTab === 'account' ? 'page' : undefined}
            onClick={() => setActiveTab('account')}
            style={{ cursor: 'pointer' }}
          >
            Account
          </div>
          <div
            className={`modal-tab${activeTab === 'vault' ? ' active' : ''}`}
            aria-current={activeTab === 'vault' ? 'page' : undefined}
            onClick={() => setActiveTab('vault')}
            style={{ cursor: 'pointer' }}
          >
            Vault
          </div>
        </div>

        {activeTab === 'account' && (
          <>
            <AccountSettings
              onManageVault={(k) => {
                setFocusKey(k);
                setActiveTab('vault');
              }}
            />
            <div className="modal-footer notif-footer">
              <span className="modal-footer-spacer" />
              <button type="button" className="btn" onClick={onClose}>Close</button>
            </div>
          </>
        )}

        {activeTab === 'vault' && (
          <>
            <VaultSettings workspaces={workspaces} names={names} focusKey={focusKey} onApplyEnv={onApplyEnv} />
            <div className="modal-footer notif-footer">
              <span className="modal-footer-spacer" />
              <button type="button" className="btn" onClick={onClose}>Close</button>
            </div>
          </>
        )}

        {activeTab === 'notifications' && (
          <>
            <NotificationsSettings names={names} />
            <div className="modal-footer notif-footer">
              <span className="modal-footer-spacer" />
              <button type="button" className="btn" onClick={onClose}>Close</button>
            </div>
          </>
        )}

        {/* ── Settings tab ─────────────────────────────────────────────── */}
        {activeTab === 'settings' && (
          <div className="new-tab" role="tabpanel">
            <div className="settings-section">
              <div className="settings-section-header">Storage</div>
              <div className="input-with-button">
                <input
                  value={fleetRoot}
                  onChange={(e) => setFleetRoot(e.target.value)}
                  placeholder="/home/you/fleet"
                  disabled={busy || !loaded}
                  aria-label="Fleet root (host path)"
                />
                <button type="button" onClick={browse} disabled={busy || !loaded}>
                  Browse…
                </button>
              </div>
              <p className="setting-desc">
                Private folder per workspace at <code>&lt;root&gt;/&lt;id&gt;</code> →{' '}
                <code>/workspace</code>, plus a shared <code>&lt;root&gt;/shared</code> →{' '}
                <code>/shared</code> in every container. Applies to new containers and on next
                restart.
              </p>
              <StorageSettings />
            </div>

            <div className="settings-section">
              <div className="settings-section-header">Behavior</div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-hwa">
                    Disable hardware acceleration
                  </label>
                  <p className="setting-desc">
                    For GPU-process errors on startup (common on WSLg). Applies at next launch.
                    {hwaDisabled !== hwaInitial && (
                      <strong> Restart required to take effect.</strong>
                    )}
                  </p>
                </div>
                <input
                  id="setting-hwa"
                  type="checkbox"
                  checked={hwaDisabled}
                  onChange={(e) => setHwaDisabled(e.target.checked)}
                  disabled={busy || !loaded}
                />
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-term-renderer">
                    Terminal renderer
                  </label>
                  <p className="setting-desc">
                    <code>dom</code> is the default and the only one with per-glyph font
                    fallback for Claude&apos;s symbol glyphs. <code>webgl</code> /{' '}
                    <code>canvas</code> paint the grid as one element, which avoids stray
                    characters left behind at the left edge when scrolling (#268).
                    {termRenderer !== termRendererInitial && (
                      <strong> Applies to terminals opened after saving.</strong>
                    )}
                  </p>
                </div>
                <select
                  id="setting-term-renderer"
                  value={termRenderer}
                  onChange={(e) =>
                    setTermRenderer(e.target.value as 'dom' | 'canvas' | 'webgl')
                  }
                  disabled={busy || !loaded}
                >
                  <option value="dom">dom (default)</option>
                  <option value="canvas">canvas</option>
                  <option value="webgl">webgl</option>
                </select>
              </div>
              <div className="setting-row setting-row-stacked">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-capture-on">
                    Capture terminal output (diagnostics)
                  </label>
                  <p className="setting-desc">
                    Records each session&apos;s raw PTY stream and resize timeline, for
                    diagnosing terminal-rendering bugs. Applies to terminals opened after
                    saving — no restart. The folder is remembered while capture is off.
                    Must be an absolute path.{' '}
                    <strong>A capture contains full terminal output</strong>, so treat the
                    files as sensitive.
                    {captureOn && !capturePty.trim() && (
                      <strong> Pick a folder — capture stays off without one.</strong>
                    )}
                  </p>
                  <label className="capture-toggle">
                    <input
                      id="setting-capture-on"
                      type="checkbox"
                      checked={captureOn}
                      onChange={(e) => setCaptureOn(e.target.checked)}
                      disabled={busy || !loaded}
                    />
                    <span>{captureOn ? 'Capturing' : 'Off'}</span>
                  </label>
                  <div className="input-with-button">
                    <input
                      id="setting-capture-pty"
                      value={capturePty}
                      onChange={(e) => setCapturePty(e.target.value)}
                      placeholder="(off)"
                      disabled={busy || !loaded}
                      aria-label="PTY capture directory"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const picked = await window.api.dialog.pickDirectory(
                          capturePty.trim() || undefined
                        );
                        if (picked) setCapturePty(picked);
                      }}
                      disabled={busy || !loaded}
                    >
                      Browse…
                    </button>
                  </div>
                </div>
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-autoreload">
                    Auto-reload loadouts into running workspaces
                  </label>
                  <p className="setting-desc">
                    Reload the Claude session (<code>--resume</code>) after a loadout
                    install/update — waits until Claude is idle before reloading.
                  </p>
                </div>
                <input
                  id="setting-autoreload"
                  type="checkbox"
                  checked={autoReload}
                  onChange={(e) => setAutoReload(e.target.checked)}
                  disabled={busy || !loaded}
                />
              </div>
            </div>

            <div className="settings-section">
              <div className="settings-section-header">Plan usage</div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-budget">
                    Budget for the &ldquo;tokens left&rdquo; bar
                  </label>
                  <p className="setting-desc">
                    Rolling {budgetWindowHours}-hour window (input + output + cache), fleet-wide.
                    Presets are estimates — calibrate with Custom.
                  </p>
                </div>
                <select
                  id="setting-budget"
                  value={budgetPreset}
                  onChange={(e) => setBudgetPreset(e.target.value as UsageBudgetPreset)}
                  disabled={busy || !loaded}
                >
                  <option value="pro">
                    Pro — {fmtTokens(budgetPresets.pro)} / {budgetWindowHours}h
                  </option>
                  <option value="max5">
                    Max 5× — {fmtTokens(budgetPresets.max5)} / {budgetWindowHours}h
                  </option>
                  <option value="max20">
                    Max 20× — {fmtTokens(budgetPresets.max20)} / {budgetWindowHours}h
                  </option>
                  <option value="custom">Custom…</option>
                </select>
              </div>
              {budgetPreset === 'custom' && (
                <div className="setting-custom-budget">
                  <input
                    type="number"
                    min="0"
                    step="1000000"
                    value={budgetCustom}
                    onChange={(e) => setBudgetCustom(e.target.value)}
                    placeholder="e.g. 19000000"
                    disabled={busy || !loaded}
                    aria-label={`Custom budget (tokens per ${budgetWindowHours}h)`}
                  />
                  <p className="setting-desc">
                    Anthropic doesn&apos;t publish exact limits — presets are anchored to the Max
                    5×/20× multipliers. Calibrate with your real ceiling from Settings → Usage, or
                    the spend shown when Claude Code reports a limit.
                  </p>
                </div>
              )}
            </div>

            <div className="settings-section">
              <div className="settings-section-header">Display</div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-show-budget">
                    Show plan-usage budget in the observability rail
                  </label>
                  <p className="setting-desc">
                    Hiding only affects display — spend tracking continues.
                  </p>
                </div>
                <input
                  id="setting-show-budget"
                  type="checkbox"
                  checked={uiPrefs.showBudgetBar}
                  onChange={(e) =>
                    setUiPrefsState((p) => ({ ...p, showBudgetBar: e.target.checked }))
                  }
                  disabled={busy || !loaded}
                />
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-show-cost">
                    Show session cost in the sessions list
                  </label>
                  <p className="setting-desc">
                    Costs are still recorded and visible in the observability rail.
                  </p>
                </div>
                <input
                  id="setting-show-cost"
                  type="checkbox"
                  checked={uiPrefs.showSessionCost}
                  onChange={(e) =>
                    setUiPrefsState((p) => ({ ...p, showSessionCost: e.target.checked }))
                  }
                  disabled={busy || !loaded}
                />
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-max-sessions">
                    Max sessions shown
                  </label>
                  <p className="setting-desc">
                    Trims the sessions list only — searching bypasses it; nothing is deleted.
                  </p>
                </div>
                <select
                  id="setting-max-sessions"
                  value={uiPrefs.maxSessions}
                  onChange={(e) =>
                    setUiPrefsState((p) => ({ ...p, maxSessions: Number(e.target.value) }))
                  }
                  disabled={busy || !loaded}
                >
                  {!SESSION_COUNT_PRESETS.includes(uiPrefs.maxSessions) && (
                    <option value={uiPrefs.maxSessions}>{uiPrefs.maxSessions} (custom)</option>
                  )}
                  {SESSION_COUNT_PRESETS.map((n) => (
                    <option key={n} value={n}>
                      {n === 0 ? 'All' : n}
                    </option>
                  ))}
                </select>
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="setting-max-age">
                    Max session age
                  </label>
                  <p className="setting-desc">
                    Hides sessions idle longer than this. Open tabs always show.
                  </p>
                </div>
                <select
                  id="setting-max-age"
                  value={uiPrefs.maxSessionAgeDays}
                  onChange={(e) =>
                    setUiPrefsState((p) => ({ ...p, maxSessionAgeDays: Number(e.target.value) }))
                  }
                  disabled={busy || !loaded}
                >
                  {!SESSION_AGE_PRESETS.includes(uiPrefs.maxSessionAgeDays) && (
                    <option value={uiPrefs.maxSessionAgeDays}>
                      {ageLabel(uiPrefs.maxSessionAgeDays)} (custom)
                    </option>
                  )}
                  {SESSION_AGE_PRESETS.map((n) => (
                    <option key={n} value={n}>
                      {ageLabel(n)}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="settings-section">
              <div className="settings-section-header">Diagnostics</div>
              <div className={`setting-row${perfStatus?.source === 'env-override' ? ' disabled' : ''}`}>
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="perf-telemetry">Performance telemetry</label>
                  <p className="setting-desc">
                    Record event-loop stalls, slow operations, and terminal latency to the local
                    history DB (OpenTelemetry). Queryable from any workspace via the fleet-state
                    MCP; 7-day retention.
                  </p>
                  {perfStatus && <PerfStatusLine s={perfStatus} />}
                </div>
                <input
                  id="perf-telemetry" type="checkbox" checked={perfTelemetry}
                  disabled={busy || !loaded || perfStatus?.source === 'env-override'}
                  onChange={(e) => setPerfTelemetryState(e.target.checked)}
                />
              </div>
              <div className={`setting-row${perfTelemetry ? '' : ' disabled'}`}>
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="perf-otlp">Export via OTLP</label>
                  <p className="setting-desc">
                    Also stream traces and metrics to an OpenTelemetry collector. Local recording
                    continues either way. Not changeable from workspaces.
                  </p>
                </div>
                <input
                  id="perf-otlp" type="checkbox" checked={perfOtlpEnabled}
                  disabled={busy || !loaded || !perfTelemetry}
                  onChange={(e) => setPerfOtlpEnabled(e.target.checked)}
                />
              </div>
              <div className="setting-custom-budget">
                <input
                  type="text" value={perfOtlpEndpoint} placeholder="http://localhost:4318"
                  disabled={busy || !loaded || !perfTelemetry || !perfOtlpEnabled}
                  onChange={(e) => setPerfOtlpEndpoint(e.target.value)}
                />
                <p className={`setting-desc${!perfTelemetry || !perfOtlpEnabled ? ' setting-desc-dim' : ''}`}>
                  OTLP/HTTP endpoint. <code>OTEL_EXPORTER_OTLP_ENDPOINT</code> overrides this when
                  set; auth headers via <code>OTEL_EXPORTER_OTLP_HEADERS</code>.
                </p>
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="knowledge-capture">Background knowledge capture</label>
                  <p className="setting-desc">Global switch for capture forks (per-workspace switches still apply).</p>
                </div>
                <input
                  id="knowledge-capture" type="checkbox" checked={knowledgeCapture}
                  disabled={busy || !loaded}
                  onChange={(e) => setKnowledgeCaptureState(e.target.checked)}
                />
              </div>
              <div className="setting-row">
                <div className="setting-row-text">
                  <label className="setting-title" htmlFor="knowledge-capture-cap">Knowledge captures per day</label>
                  <p className="setting-desc">App-wide cap on capture runs per calendar day (0–500; 0 = none). Extra triggers are dropped.</p>
                </div>
                <input
                  id="knowledge-capture-cap" type="number" min={0} max={500} value={dailyCap}
                  disabled={busy || !loaded || !knowledgeCapture}
                  onChange={(e) => setDailyCap(e.target.value)}
                />
              </div>
            </div>

            {error && <div className="form-hint error-text">{error}</div>}
            <div className="modal-footer">
              <span className="modal-footer-spacer" />
              <button type="button" className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button type="button" className="btn primary" onClick={save} disabled={busy || !loaded}>
                {busy ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        )}

        {/* ── Model Endpoints tab ───────────────────────────────────────── */}
        {activeTab === 'endpoints' && (
          <div className="new-tab settings-wide" role="tabpanel">
            {/* Endpoint list */}
            {!showForm && (
              <>
                {!endpointsLoaded ? (
                  <p className="form-hint">Loading…</p>
                ) : endpoints.length === 0 ? (
                  <p className="form-hint">
                    No model endpoints yet. Register an Anthropic-format (/v1/messages) URL — see{' '}
                    <code>docs/local-models.md</code> for Ollama/vLLM/LiteLLM recipes.
                  </p>
                ) : (
                  <ul className="endpoint-list">
                    {endpoints.map((ep) => (
                      <li key={ep.id} className="endpoint-row">
                        <div className="endpoint-row-text">
                          <div className="endpoint-name">{ep.name}</div>
                          <div className="endpoint-detail">
                            {ep.baseUrl} · {ep.modelId}
                          </div>
                        </div>
                        {ep.server && <EndpointServerControl endpointId={ep.id} onError={setEpError} />}
                        <span className={`endpoint-key-badge${ep.hasApiKey ? ' on' : ''}`}>
                          {ep.hasApiKey ? 'key set' : 'no key'}
                        </span>
                        <button type="button" className="btn-mini" onClick={() => openEditForm(ep)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn-mini danger"
                          onClick={() => void deleteEndpoint(ep)}
                        >
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {epError && <div className="form-hint error-text">{epError}</div>}
                <div className="modal-footer">
                  <span className="modal-footer-spacer" />
                  <button type="button" className="btn" onClick={onClose}>
                    Close
                  </button>
                  <button type="button" className="btn primary" onClick={openAddForm}>
                    Add endpoint
                  </button>
                </div>
              </>
            )}

            {/* Add / Edit inline form */}
            {showForm && (
              <>
                <div className="settings-section">
                  <div className="settings-section-header">Endpoint</div>
                  <div className="form-row">
                    <label>Name *</label>
                    <input
                      value={form.name}
                      onChange={(e) => updateField('name', e.target.value)}
                      placeholder="My Ollama"
                      disabled={epBusy}
                    />
                  </div>
                  <div className="form-row">
                    <label>Base URL *</label>
                    <input
                      value={form.baseUrl}
                      onChange={(e) => updateField('baseUrl', e.target.value)}
                      placeholder="http://host.docker.internal:11434"
                      disabled={epBusy}
                    />
                  </div>
                  <div className="form-row">
                    <label>Model ID *</label>
                    <input
                      value={form.modelId}
                      onChange={(e) => updateField('modelId', e.target.value)}
                      placeholder="qwen3:4b"
                      disabled={epBusy}
                    />
                  </div>
                </div>
                <div className="settings-section">
                  <div className="settings-section-header">Options</div>
                  <div className="form-row">
                    <label>Small / fast model ID (optional)</label>
                    <input
                      value={form.smallFastModelId}
                      onChange={(e) => updateField('smallFastModelId', e.target.value)}
                      placeholder="defaults to Model ID"
                      disabled={epBusy}
                    />
                  </div>
                  <div className="form-row">
                    <label>Context length (optional)</label>
                    <input
                      type="number"
                      min="1"
                      step="1"
                      value={form.contextLength}
                      onChange={(e) => updateField('contextLength', e.target.value)}
                      placeholder="e.g. 32768"
                      disabled={epBusy}
                    />
                  </div>
                  <div className="form-row">
                    <label>Notes (optional)</label>
                    <input
                      value={form.notes}
                      onChange={(e) => updateField('notes', e.target.value)}
                      placeholder="e.g. local Ollama on workstation"
                      disabled={epBusy}
                    />
                  </div>
                  <div className="form-row">
                    <label>API key (optional)</label>
                    <input
                      type="password"
                      value={form.apiKey}
                      onChange={(e) => updateField('apiKey', e.target.value)}
                      placeholder={
                        form.id
                          ? '••••• (unchanged — leave blank to keep current key)'
                          : '(none — local endpoints usually need no key)'
                      }
                      disabled={epBusy}
                    />
                  </div>
                </div>

                <div className="settings-section">
                  <div className="settings-section-header">Server control (optional)</div>
                  <p className="form-hint">
                    For a model server on this computer. Adds a start/stop button here and on workspaces that use this
                    endpoint.
                  </p>
                  <div className="form-row">
                    <label htmlFor="ep-serverStart">Start command</label>
                    <input
                      id="ep-serverStart"
                      value={form.serverStart}
                      onChange={(e) => updateField('serverStart', e.target.value)}
                      placeholder="my-server start {idleSeconds}"
                      disabled={epBusy}
                    />
                  </div>
                  <div className="form-row">
                    <label htmlFor="ep-serverStop">Stop command</label>
                    <input
                      id="ep-serverStop"
                      value={form.serverStop}
                      onChange={(e) => updateField('serverStop', e.target.value)}
                      placeholder="my-server stop"
                      disabled={epBusy}
                    />
                  </div>
                  {wslDistros.length > 0 && (
                    <div className="form-row">
                      <label htmlFor="ep-serverDistro">Run commands in</label>
                      <select
                        id="ep-serverDistro"
                        value={form.serverDistro}
                        onChange={(e) => updateField('serverDistro', e.target.value)}
                        disabled={epBusy}
                      >
                        <option value="">Windows</option>
                        {wslDistros.map((d) => (
                          <option key={d} value={d}>
                            WSL: {d}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="form-row">
                    <label htmlFor="ep-serverIdle">Unload after (minutes idle)</label>
                    <input
                      id="ep-serverIdle"
                      type="number"
                      min="1"
                      step="1"
                      value={form.serverIdle}
                      onChange={(e) => updateField('serverIdle', e.target.value)}
                      placeholder="never"
                      disabled={epBusy}
                    />
                  </div>
                  <p className="form-hint">
                    <code>{'{idleSeconds}'}</code> in the start command is replaced with this limit. The server does the
                    unloading and reloads on the next message. A change applies the next time you start it.
                  </p>
                </div>

                {/* Probe result */}
                {probeResult && (
                  <p
                    className="form-hint"
                    style={{ color: probeResult.ok ? 'var(--ok)' : 'var(--danger)' }}
                  >
                    {probeResult.message}
                  </p>
                )}

                {epError && <div className="form-hint error-text">{epError}</div>}

                <div className="modal-footer">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void testConnection()}
                    disabled={epBusy || probeInFlight}
                  >
                    {probeInFlight ? 'Testing…' : 'Test connection'}
                  </button>
                  {form.id && endpoints.find((e) => e.id === form.id)?.server ? (
                    <EndpointServerControl
                      key={serverRuns}
                      endpointId={form.id}
                      onError={setEpError}
                      beforeStart={async () => (await saveForStart()) !== null}
                    />
                  ) : (
                    form.serverStart.trim() &&
                    form.serverStop.trim() && (
                      <button type="button" className="btn" onClick={() => void startUnsaved()} disabled={epBusy}>
                        Save &amp; start server
                      </button>
                    )
                  )}
                  <span className="modal-footer-spacer" />
                  <button type="button" className="btn" onClick={cancelForm} disabled={epBusy}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void saveEndpoint()}
                    disabled={epBusy || probeInFlight}
                  >
                    {epBusy ? 'Saving…' : form.id ? 'Update' : 'Save'}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </ModalBackdrop>
  );
}

function PerfStatusLine({ s }: { s: PerfStatusPayload }): JSX.Element {
  if (s.source === 'env-override') {
    return (
      <p className="setting-status">
        <span className="perf-dot override" /> forced off by <code>CLAUDE_FLEET_PERF=0</code> — setting ignored
      </p>
    );
  }
  if (!s.enabled) {
    return <p className="setting-status"><span className="perf-dot off" /> off</p>;
  }
  const total = Object.values(s.eventCounts).reduce((a, b) => a + b, 0);
  const exporting = s.otlp.enabled && s.otlp.endpoint
    ? <> · exporting → <code>{s.otlp.endpoint.replace(/^https?:\/\//, '')}</code></>
    : <> · OTLP export off</>;
  return (
    <p className="setting-status">
      <span className="perf-dot recording" /> recording · {total.toLocaleString()} events / 24 h{exporting}
    </p>
  );
}
