/**
 * FOSS Earth's whole app in one call: the globe with its HUD bar and toolbar,
 * the docked tab overlay the toolbar toggles, and the page's viewport insets.
 * FOSS Earth's own page is this call. An application that shows the globe as
 * it is, with its own scenes, makes the same call with its options.
 */
import "../styles/globe.css";
import "@g-ai/tabs-ui/windowing.css";
import "@foss-earth/dev/panel.css";
import type { Root } from "react-dom/client";
import type { GeodeticLocation, LocationSearchProvider } from "@foss-earth/engine";
import type { SettingsStorage } from "@g-ai/tabs-ui/settings";
import type { WindowWorkspaceStateInit } from "@g-ai/tabs-ui/windowing";
import type { WindowOverlayHandle } from "../shell/WindowOverlay";
import type { GlobeWorkspaceHandle } from "../shell/mountWorkspace";
import type { StartupProgressSource } from "../shell/startupLog";
import type { AppTabId } from "./GlobeOverlay";
import { trackPageViewport, markBrowserAppReady, whenIsolationSettled } from "@g-ai/tabs-ui/browser";
import { configureAppSettings, getAppSettings } from "../settings/appSettings";
import { createGlobeApp, getAppIdentity, type GlobeAppHandle, type GlobeAppOptions } from "./createGlobeApp";
import { showReportOnly, wantsReportOnly } from "./reportOnly";

export interface MountGlobeAppOptions extends Omit<GlobeAppOptions, "overlayApiRef" | "workspace"> {
  /** Pre-mounted workspace (`mountGlobeWorkspace`) to attach into without a second overlay root. */
  workspace?: GlobeWorkspaceHandle;
  /** Called whenever the user applies a location from the stock Location tab. */
  onLocationApply?: (location: GeodeticLocation) => void;
  /** Default workspace layout used only when storage has no saved workspace yet. */
  defaultWorkspace?: WindowWorkspaceStateInit<Parameters<WindowOverlayHandle<AppTabId>["openOrSelectTab"]>[0]>;
  /** Optional custom localStorage key for workspace persistence. */
  storageKey?: string;
  storage?: SettingsStorage | null;
  locationSearchProvider?: LocationSearchProvider;
  /** Optional live startup progress source mirrored into the Log tab. */
  startupProgress?: StartupProgressSource;
  requiredStartupSteps?: readonly string[];
  autoOpenLogOnStartup?: boolean;
  /** Whether to track viewport bottom insets (standalone enables cameraPinch too). */
  trackViewport?: boolean;
}

export async function mountGlobeApp(rootElement: HTMLElement, options: MountGlobeAppOptions = {}): Promise<GlobeAppHandle> {
  const embedded = Boolean(options.embedded);
  if (embedded) configureAppSettings({ embedded: true });
  // `?report`: the diagnostics report and nothing else, for an app that stops before its settings can be reached. The app never starts.
  if (!embedded && wantsReportOnly(window.location.search)) {
    showReportOnly(rootElement, { settings: getAppSettings(), identity: getAppIdentity(), issueReporter: options.issueReporter });
    markBrowserAppReady(rootElement.ownerDocument);
    return new Promise<GlobeAppHandle>(() => {});
  }

  const existingWorkspace = options.workspace ?? null;
  // React and the tabs' views, which the first frame does not need: they download while the globe starts.
  const overlayModules = existingWorkspace
    ? null
    : Promise.all([import("react-dom/client"), import("./GlobeOverlay")]);
  overlayModules?.catch(() => { /* reported where it is awaited, unless the globe failed first */ });

  // Lift the fixed HUD clear of any browser toolbar overlaying the page bottom,
  // and keep the page in view if a stalled trackpad pinch zooms ahead of JS (standalone only).
  const viewport = options.trackViewport === false || embedded
    ? null
    : trackPageViewport(window, { cameraPinch: true });

  // Filled once the overlay mounts; the toolbar buttons read it when clicked.
  const overlayApi: { current: WindowOverlayHandle<AppTabId> | null } = existingWorkspace?.overlayApiRef ?? { current: null };
  let globeApp: GlobeAppHandle | null = null;
  let overlay: Root | null = null;
  let overlayRoot: HTMLElement | null = null;
  let released = false;
  const release = (destroyApp: () => void): unknown[] => {
    if (released) return [];
    released = true;
    const errors: unknown[] = [];
    // React releases feature subscriptions before the app removes their DOM.
    for (const cleanup of [
      () => { if (existingWorkspace) existingWorkspace.detachApp(); },
      () => overlay?.unmount(),
      () => viewport?.dispose(),
      destroyApp,
      () => {
        if (!existingWorkspace) {
          overlayApi.current = null;
          overlayRoot?.remove();
        }
      },
    ]) {
      try { cleanup(); } catch (error) { errors.push(error); }
    }
    return errors;
  };
  try {
    // A first visit may reload once so the app's worker isolates the page (Settings → App files): the globe starts after that is settled.
    if (!embedded) await whenIsolationSettled(window);
    const app = await createGlobeApp(rootElement, {
      ...options,
      workspace: existingWorkspace ?? undefined,
      overlayApiRef: overlayApi,
    });
    globeApp = app;
    if (existingWorkspace) {
      existingWorkspace.attachApp(app);
    } else if (overlayModules) {
      const [{ createRoot }, { GlobeOverlay }] = await overlayModules;
      overlayRoot = document.createElement("div");
      overlayRoot.className = "foss-earth-overlay-root";
      rootElement.querySelector(".globe-shell")?.append(overlayRoot);
      overlay = createRoot(overlayRoot);
      overlay.render(
        <GlobeOverlay
          app={app}
          overlayApi={overlayApi}
          hostTabsRoot={rootElement}
          hostTabsAdoptedContainer={overlayRoot}
          onLocationApply={options.onLocationApply}
          defaultWorkspace={options.defaultWorkspace}
          storageKey={options.storageKey}
          storage={options.storage}
          locationSearchProvider={options.locationSearchProvider}
        />,
      );
    }
    const destroyApp = app.destroy.bind(app);
    app.destroy = () => {
      const errors = release(destroyApp);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Mounted globe cleanup failed");
    };
    return app;
  } catch (error) {
    const cleanupErrors = release(() => globeApp?.destroy());
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], "Mounted globe startup and cleanup failed");
    throw error;
  }
}
