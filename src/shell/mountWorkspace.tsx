/**
 * Lightweight pre-3D workspace mount: mounts the real FOSS Earth tabbed overlay,
 * host tabs, Location tab and Log tab immediately without importing Babylon or
 * WebGPU. Once the 3D globe app starts, `attachApp(app)` attaches it into the
 * exact same React root and WindowOverlay without resetting tab state or focus.
 */
import "../styles/globe.css";
import "@g-ai/tabs-ui/windowing.css";
import "@foss-earth/dev/panel.css";
import { createRoot, type Root } from "react-dom/client";
import type { GeodeticLocation, LocationSearchProvider } from "@foss-earth/engine";
import { browserGameLogPorts, createGameLog, GAME_LOG_SIZE_EVENT, type GameLog } from "@g-ai/tabs-ui/browser";
import type { SettingsStorage } from "@g-ai/tabs-ui/settings";
import {
  SAVED_WORKSPACE_STORAGE_KEY,
  type WindowSlotId,
  type WindowWorkspaceSnapshot,
  type WindowWorkspaceStateInit,
  type WorkspaceSnapshotSource,
} from "@g-ai/tabs-ui/windowing";
import { configureAppSettings, getAppSettings } from "../settings/appSettings";
import { bindEarthTheme, getTheme, onThemeChange, setTheme, toggleTheme } from "../theme/theme";
import { validateDynamicHostTabs, validateHostTabs, validateHostTabsSource, type GlobeAppHostTab, type HostTabId, type HostTabsSource } from "../app/hostTabs";
import type { GlobeAppHandle, GlobeAppWorkspaceHost } from "../app/createGlobeApp";
import { GlobeOverlay, type AppTabId, type GlobeWorkspaceViewBridge } from "../app/GlobeOverlay";
import type { WindowOverlayHandle } from "./WindowOverlay";
import { connectStartupProgress, type StartupProgressSource } from "./startupLog";

export type { AppTabId, GlobeWorkspaceViewBridge } from "../app/GlobeOverlay";
export type { GlobeAppHostTab, HostTabId, HostTabsSource } from "../app/hostTabs";
export type { StartupProgressSource, StartupProgressStep, StartupLogOptions } from "./startupLog";
export type { GlobeTheme } from "../theme/theme";
export { connectStartupProgress } from "./startupLog";
export { configureAppSettings } from "../settings/appSettings";
export { getTheme, onThemeChange, setTheme, toggleTheme };

export interface MountGlobeWorkspaceOptions {
  /** Embedded host mode: prevents FOSS Earth from altering host URLs or auth. */
  embedded?: boolean;
  /** Host-owned tabs mounted in the same native workspace ahead of 3D. */
  hostTabs?: readonly GlobeAppHostTab[];
  /**
   * Optional reactive source of dynamic host tabs added, updated, or removed at runtime
   * without remounting the globe or resetting other open tabs.
   */
  dynamicHostTabs?: HostTabsSource;
  /** Called when a host tab is closed by the user or `closeTab`/`toggleTab`. */
  onHostTabClose?: (tabId: HostTabId) => void;
  /** Optional host-owned controls above the native Location form. */
  locationLead?: HTMLElement;
  /** Supply embedded account details from the host without a second authentication client. */
  accountTab?: HTMLElement;
  /** Initial camera position shown in Location before 3D or a pre-3D globe attaches. */
  initialViewState?: GeodeticLocation | null;
  /** Optional pre-3D view bridge (e.g., stage-3 lightweight ocean globe). */
  viewBridge?: GlobeWorkspaceViewBridge | null;
  /** Called when the user applies coordinates/search from the stock Location tab. */
  onLocationApply?: (location: GeodeticLocation) => void;
  /** Default workspace tabs used only when storage has no saved workspace yet. */
  defaultWorkspace?: WindowWorkspaceStateInit<Parameters<WindowOverlayHandle<AppTabId>["openOrSelectTab"]>[0]>;
  /** Optional custom localStorage key for workspace persistence. */
  storageKey?: string;
  storage?: SettingsStorage | null;
  locationSearchProvider?: LocationSearchProvider;
  /** Optional live startup progress source mirrored into the Log tab with one-shot auto-minimize. */
  startupProgress?: StartupProgressSource;
  /** Step IDs that must appear and finish before Log auto-minimizes. */
  requiredStartupSteps?: readonly string[];
  /** Auto-open Log during startup on first use or when both docks are empty. Default: true. */
  autoOpenLogOnStartup?: boolean;
  /** Preferred slot for first-use startup Log alongside default tabs. Default: "primary". */
  autoOpenLogSlot?: WindowSlotId;
}

export type WorkspaceTabId = Parameters<WindowOverlayHandle<AppTabId>["openOrSelectTab"]>[0];

export interface GlobeWorkspaceHandle extends GlobeAppWorkspaceHost {
  readonly theme: ReturnType<typeof bindEarthTheme>;
  readonly rootElement: HTMLElement;
  /**
   * Dedicated full-bleed host stacked above `#globeCanvas` and beneath the HUD
   * bar and tabbed overlay, for a temporary pre-3D surface (e.g. stage-3 ocean).
   */
  readonly previewHost: HTMLDivElement;
  /** Imperative tab handle (null until React finishes its initial layout commit). */
  readonly overlayApi: WindowOverlayHandle<AppTabId> | null;
  /** Reactive tab workspace snapshot, safe to subscribe before React's first commit. */
  readonly workspace: WorkspaceSnapshotSource<WorkspaceTabId>;
  /** Subscribe to overlay API readiness (called immediately if already ready). */
  onOverlayReady(listener: (api: WindowOverlayHandle<AppTabId> | null) => void): () => void;
  /** Subscribe to stock Location tab apply events (before or after 3D attaches). */
  onLocationApply(listener: (location: GeodeticLocation) => void): () => void;
  /** Swap or clear the pre-3D view bridge (e.g. stage-3 ocean globe) before 3D attaches. */
  setViewBridge(bridge: GlobeWorkspaceViewBridge | null): void;
  /** Any location explicitly applied by the user before 3D attached. */
  getPendingLocation(): GeodeticLocation | null;
  /** Latest known camera view (live 3D app, active pre-3D bridge, pending Location, or initial view). */
  getLatestViewState(): GeodeticLocation | null;
  /** Attach the initialized 3D globe app into this workspace in place. */
  attachApp(app: GlobeAppHandle): void;
  /** Detach an attached globe app without unmounting the workspace. */
  detachApp(): void;
  /** Unmount the workspace, release Log and clean up DOM. */
  destroy(): void;
}

const EMPTY_WORKSPACE_SNAPSHOT: WindowWorkspaceSnapshot<WorkspaceTabId> = Object.freeze({
  revision: 0,
  primary: Object.freeze({ tabs: Object.freeze([]), activeTab: null, collapsed: false, contextHidden: Object.freeze([]) }),
  secondary: Object.freeze({ tabs: Object.freeze([]), activeTab: null, collapsed: false, contextHidden: Object.freeze([]) }),
  focusedSide: null,
  compact: false,
  contextActive: false,
});

function resolveBrowserStorage(view: Window): SettingsStorage | null {
  try { return view.localStorage ?? null; } catch { return null; }
}

export function mountGlobeWorkspace(
  rootElement: HTMLElement,
  options: MountGlobeWorkspaceOptions = {},
): GlobeWorkspaceHandle {
  const doc = rootElement.ownerDocument;
  const view = doc.defaultView ?? window;
  if (options.embedded) configureAppSettings({ embedded: true });
  const settings = getAppSettings();
  const hostTabs = validateHostTabs(options.hostTabs, rootElement);
  const dynamicHostTabs = validateHostTabsSource(options.dynamicHostTabs);

  // The workspace owns its theme from the first tab paint through renderer
  // attachment, retries and teardown. Avoid a flash of the stylesheet default.
  const theme = bindEarthTheme(settings, doc);
  const storage = options.storage === undefined ? resolveBrowserStorage(view) : options.storage;
  const workspaceStorageKey = options.storageKey ?? SAVED_WORKSPACE_STORAGE_KEY;
  let hasSavedWorkspace = false;
  try {
    hasSavedWorkspace = Boolean(storage?.getItem(workspaceStorageKey));
  } catch {
    hasSavedWorkspace = false;
  }

  const shellElement = doc.createElement("div");
  shellElement.className = "globe-shell";
  const canvasElement = doc.createElement("canvas");
  canvasElement.id = "globeCanvas";
  canvasElement.className = "globe-canvas";
  canvasElement.setAttribute("aria-label", "3D globe canvas");
  const previewHost = doc.createElement("div");
  previewHost.className = "foss-earth-pre3d-host";
  const overlayRoot = doc.createElement("div");
  overlayRoot.className = "foss-earth-overlay-root";
  shellElement.append(canvasElement, previewHost, overlayRoot);
  rootElement.replaceChildren(shellElement);
  if (dynamicHostTabs) {
    validateDynamicHostTabs(dynamicHostTabs.getSnapshot(), hostTabs, rootElement, overlayRoot);
  }

  const logElement = doc.createElement("div");
  logElement.id = "app-log";
  doc.body.append(logElement);
  const log: GameLog = createGameLog(settings, browserGameLogPorts(logElement, view, {
    onSize: detail => view.dispatchEvent(new CustomEvent(GAME_LOG_SIZE_EVENT, { detail })),
    isCentered: () => doc.documentElement.dataset.dockLayout === "dual",
    resizesWidth: () => doc.documentElement.dataset.dockLayout !== "stacked",
    isRightAligned: () => doc.documentElement.dataset.dockLayout === "single" && doc.documentElement.dataset.dockSide === "left",
  }));

  const overlayApiRef: { current: WindowOverlayHandle<AppTabId> | null } = { current: null };
  const overlayReadyListeners = new Set<(api: WindowOverlayHandle<AppTabId> | null) => void>();
  const workspaceListeners = new Set<() => void>();
  const locationApplyListeners = new Set<(location: GeodeticLocation) => void>();
  if (options.onLocationApply) locationApplyListeners.add(options.onLocationApply);
  let unsubscribeInnerWorkspace: (() => void) | null = null;
  let lastNotifiedApi: WindowOverlayHandle<AppTabId> | null = null;

  const notifyWorkspace = (): void => {
    for (const listener of [...workspaceListeners]) listener();
  };

  const handleLocationApply = (location: GeodeticLocation): void => {
    for (const listener of [...locationApplyListeners]) listener(location);
  };

  const handleOverlayReady = (api: WindowOverlayHandle<AppTabId> | null): void => {
    if (api === lastNotifiedApi) return;
    lastNotifiedApi = api;
    unsubscribeInnerWorkspace?.();
    unsubscribeInnerWorkspace = api ? api.workspace.subscribe(notifyWorkspace) : null;
    for (const listener of [...overlayReadyListeners]) listener(api);
    notifyWorkspace();
  };

  const workspaceSource: WorkspaceSnapshotSource<WorkspaceTabId> = {
    getSnapshot: () => overlayApiRef.current?.workspace.getSnapshot() ?? EMPTY_WORKSPACE_SNAPSHOT,
    subscribe(listener) {
      workspaceListeners.add(listener);
      return () => { workspaceListeners.delete(listener); };
    },
  };

  let attachedApp: GlobeAppHandle | null = null;
  let activeBridge: GlobeWorkspaceViewBridge | null = options.viewBridge ?? null;
  let pendingLocation: GeodeticLocation | null = null;
  let fallbackLocation: GeodeticLocation | null = options.initialViewState ?? null;
  const locationListeners = new Set<() => void>();
  let bridgeStop: (() => void) | null = null;

  const notifyLocation = (): void => {
    for (const listener of [...locationListeners]) listener();
  };

  const subscribeBridge = (): void => {
    bridgeStop?.();
    bridgeStop = activeBridge?.observeLocation?.(notifyLocation) ?? null;
  };
  subscribeBridge();

  const pre3dView: GlobeWorkspaceViewBridge = {
    getViewState: () => activeBridge?.getViewState() ?? pendingLocation ?? fallbackLocation,
    setViewState(location) {
      pendingLocation = location;
      fallbackLocation = location;
      activeBridge?.setViewState(location);
      notifyLocation();
    },
    observeLocation(listener) {
      locationListeners.add(listener);
      return () => { locationListeners.delete(listener); };
    },
  };

  let root: Root | null = createRoot(overlayRoot);
  let destroyed = false;

  const render = (): void => {
    if (destroyed || !root) return;
    root.render(
      <GlobeOverlay
        app={attachedApp}
        overlayApi={overlayApiRef}
        hostTabs={hostTabs}
        dynamicHostTabs={dynamicHostTabs}
        onHostTabClose={options.onHostTabClose}
        hostTabsRoot={rootElement}
        hostTabsAdoptedContainer={overlayRoot}
        locationLead={options.locationLead}
        accountTab={options.accountTab}
        pre3dView={pre3dView}
        onLocationApply={handleLocationApply}
        defaultWorkspace={options.defaultWorkspace}
        storageKey={options.storageKey}
        storage={options.storage}
        locationSearchProvider={options.locationSearchProvider}
        onOverlayReady={handleOverlayReady}
      />,
    );
  };

  render();

  const autoOpenEnabled = options.autoOpenLogOnStartup ?? true;
  const stopStartupProgress = options.startupProgress
    ? connectStartupProgress({
        log,
        source: options.startupProgress,
        getOverlay: () => overlayApiRef.current,
        onOverlayReady: listener => {
          overlayReadyListeners.add(listener);
          if (overlayApiRef.current) listener(overlayApiRef.current);
          return () => { overlayReadyListeners.delete(listener); };
        },
        autoOpenWhenEmpty: autoOpenEnabled,
        autoOpenOnFirstUse: autoOpenEnabled && !hasSavedWorkspace,
        autoOpenSlot: options.autoOpenLogSlot ?? "primary",
        requiredSteps: options.requiredStartupSteps,
      })
    : null;

  return {
    rootElement,
    shellElement,
    canvasElement,
    previewHost,
    overlayRoot,
    log,
    theme,
    overlayApiRef,
    hostTabs,
    ...(dynamicHostTabs ? { dynamicHostTabs } : {}),
    workspace: workspaceSource,
    onOverlayReady(listener) {
      overlayReadyListeners.add(listener);
      if (overlayApiRef.current) listener(overlayApiRef.current);
      return () => { overlayReadyListeners.delete(listener); };
    },
    onLocationApply(listener) {
      locationApplyListeners.add(listener);
      return () => { locationApplyListeners.delete(listener); };
    },
    get overlayApi() {
      return overlayApiRef.current;
    },
    setViewBridge(bridge) {
      if (destroyed) return;
      activeBridge = bridge;
      subscribeBridge();
      if (bridge && pendingLocation) bridge.setViewState(pendingLocation);
      notifyLocation();
    },
    getPendingLocation() {
      return pendingLocation;
    },
    getLatestViewState() {
      if (attachedApp) return attachedApp.getViewState();
      return activeBridge?.getViewState() ?? pendingLocation ?? fallbackLocation;
    },
    attachApp(app) {
      if (destroyed) return;
      attachedApp = app;
      const handoff = activeBridge?.getViewState() ?? pendingLocation;
      if (handoff) app.setViewState(handoff);
      render();
    },
    detachApp() {
      if (destroyed || !attachedApp) return;
      attachedApp = null;
      render();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      const errors: unknown[] = [];
      for (const step of [
        () => stopStartupProgress?.(),
        () => unsubscribeInnerWorkspace?.(),
        () => bridgeStop?.(),
        () => { root?.unmount(); root = null; },
        () => {
          for (const tab of hostTabs) {
            if (shellElement.contains(tab.element)) tab.element.remove();
          }
        },
        () => {
          if (!dynamicHostTabs) return;
          for (const tab of dynamicHostTabs.getSnapshot()) {
            if (shellElement.contains(tab.element)) tab.element.remove();
          }
        },
        () => { overlayApiRef.current = null; lastNotifiedApi = null; },
        () => log.destroy(),
        () => theme.dispose(),
        () => logElement.remove(),
        () => shellElement.remove(),
      ]) {
        try { step(); } catch (error) { errors.push(error); }
      }
      overlayReadyListeners.clear();
      workspaceListeners.clear();
      locationApplyListeners.clear();
      locationListeners.clear();
      attachedApp = null;
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Globe workspace cleanup failed.");
    },
  };
}
