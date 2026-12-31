import { AdoptedElement } from "@g-ai/tabs-ui/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { GeodeticLocation, LocationSearchProvider } from "@foss-earth/engine";
import type { SettingsStorage } from "@g-ai/tabs-ui/settings";
import type { WindowWorkspaceStateInit } from "@g-ai/tabs-ui/windowing";
import { WindowOverlay, type WindowOverlayHandle } from "../shell/WindowOverlay";
import { imageTabDefinitions, isImageInstanceTab, IMAGES_TAB, type ImageDocumentsSnapshot, type ImageTabId } from "../imageTabs/imageDocuments";
import { ImageSurfaceBody } from "../imageTabs/ImageTabs";
import type { GlobeAppHandle } from "./createGlobeApp";
import { offerHeadsetTab } from "./immersive/headsetPanel";
import { ImagesTab } from "./addImage/ImagesTab";
import type { GlobeAppHostTab, HostTabId } from "./hostTabs";

export type AppTabId = "dev" | ImageTabId | HostTabId;

export interface GlobeWorkspaceViewBridge {
  getViewState(): GeodeticLocation | null;
  setViewState(location: GeodeticLocation): void;
  observeLocation?(listener: () => void): () => void;
}

export interface GlobeOverlayProps {
  /** Null while mounting the real workspace ahead of 3D; swaps in place once the app attaches. */
  app: GlobeAppHandle | null;
  overlayApi: { current: WindowOverlayHandle<AppTabId> | null };
  /** Host tabs supplied ahead of 3D; once `app` attaches, `app.hostTabs` takes over. */
  hostTabs?: readonly GlobeAppHostTab[];
  locationLead?: HTMLElement;
  accountTab?: HTMLElement;
  /** View bridge used before `app` attaches (e.g., saved camera or lightweight stage-3 globe). */
  pre3dView?: GlobeWorkspaceViewBridge;
  /** Called whenever the user applies a location from the stock Location tab. */
  onLocationApply?: (location: GeodeticLocation) => void;
  defaultWorkspace?: WindowWorkspaceStateInit<Parameters<WindowOverlayHandle<AppTabId>["openOrSelectTab"]>[0]>;
  storageKey?: string;
  storage?: SettingsStorage | null;
  locationSearchProvider?: LocationSearchProvider;
  /** Called when the imperative overlay API mounts or unmounts. */
  onOverlayReady?: (api: WindowOverlayHandle<AppTabId> | null) => void;
}

const EMPTY_DOCUMENTS: ImageDocumentsSnapshot = { revision: 0, documents: new Map(), placed: new Set(), tabs: [] };
// Preserve native extension tabs in the saved workspace before their panels attach.
const STARTING_TABS = [
  { id: "host:navigation", label: "Navigation" },
  { id: "host:share", label: "Share" },
  { id: "host:record", label: "Record" },
  { id: "host:gmoc", label: "GMOC" },
  { id: IMAGES_TAB, label: "Images" },
] as const;

const NOOP_SUBSCRIBE = () => () => {};
const FALSE_SNAPSHOT = () => false;

/** The window overlay with the app's own tabs: Dev, Images and one per open image. */
export function GlobeOverlay({
  app,
  overlayApi,
  hostTabs: pre3dHostTabs,
  locationLead,
  accountTab,
  pre3dView,
  onLocationApply,
  defaultWorkspace,
  storageKey,
  storage,
  locationSearchProvider,
  onOverlayReady,
}: GlobeOverlayProps) {
  const images = app?.imageTabs ?? null;
  const subscribeDocuments = useCallback((listener: () => void) => (
    images ? images.registry.subscribe(listener) : () => {}
  ), [images]);
  const getDocuments = useCallback((): ImageDocumentsSnapshot => (
    images ? images.registry.getSnapshot() : EMPTY_DOCUMENTS
  ), [images]);
  const documents = useSyncExternalStore(subscribeDocuments, getDocuments, getDocuments);
  const insidePhoto = useSyncExternalStore(
    app?.photos.subscribe ?? NOOP_SUBSCRIBE,
    app?.photos.active ?? FALSE_SNAPSHOT,
    FALSE_SNAPSHOT,
  );
  const activeHostTabs = app?.hostTabs ?? pre3dHostTabs ?? [];
  const subscribeAvailability = useCallback((listener: () => void) => {
    const sources = new Set(activeHostTabs.map(tab => tab.availability));
    const releases = Array.from(sources, source => source?.subscribe(listener));
    return () => { for (const release of releases) release?.(); };
  }, [activeHostTabs]);
  const readAvailability = useCallback(() => activeHostTabs
    .map(tab => tab.availability?.getSnapshot() === false ? "0" : "1").join(""), [activeHostTabs]);
  const availability = useSyncExternalStore(subscribeAvailability, readAvailability, readAvailability);
  const subscribeLabels = useCallback((listener: () => void) => {
    const sources = new Set(activeHostTabs.map(tab => tab.labelSource));
    const releases = Array.from(sources, source => source?.subscribe(listener));
    return () => { for (const release of releases) release?.(); };
  }, [activeHostTabs]);
  const readLabels = useCallback(() => JSON.stringify(activeHostTabs.map(tab => {
    const raw = tab.labelSource?.getSnapshot();
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed || tab.label;
  })), [activeHostTabs]);
  const labelSnapshot = useSyncExternalStore(subscribeLabels, readLabels, readLabels);
  const resolvedLabels = useMemo<string[]>(() => JSON.parse(labelSnapshot) as string[], [labelSnapshot]);
  const tabs = useMemo(() => [
    ...activeHostTabs.map(({ id, label, conflictGroup, pickerGroup }, index) => ({
      available: availability[index] === "1",
      id,
      label: resolvedLabels[index] || label,
      ...(conflictGroup ? { conflictGroup } : {}),
      ...(pickerGroup ? { pickerGroup } : {}),
    })),
    ...(!app ? STARTING_TABS : []),
    ...(app?.devTab ? [{ id: "dev" as const, label: app.devTab.title }] : []),
    ...(images ? imageTabDefinitions(documents) : []),
  ], [activeHostTabs, availability, resolvedLabels, app, images, documents]);

  // Notify workspace hosts once WindowOverlay has published its imperative handle.
  useLayoutEffect(() => {
    onOverlayReady?.(overlayApi.current);
    return () => { onOverlayReady?.(null); };
  }, [overlayApi, onOverlayReady]);

  // The overlay's handle is set in its own layout effect, which runs before this one.
  useLayoutEffect(() => {
    const handle = overlayApi.current;
    if (!handle || !images) return;
    return images.bindWorkspace({
      workspace: handle.workspace,
      openTabInSlot: (tabId, slotId) => overlayApi.current?.openTabInSlot(tabId as AppTabId, slotId),
    });
  }, [images, overlayApi]);

  useEffect(() => {
    if (!app) return;
    let local: Storage | null = null;
    try { local = window.localStorage; } catch { /* Then the tab is not opened by itself. */ }
    return offerHeadsetTab(app.headset, () => overlayApi.current?.openOrSelectTab("vr"), local);
  }, [app, overlayApi]);

  const getViewState = useCallback((): GeodeticLocation | null => (
    app ? app.getViewState() : (pre3dView?.getViewState() ?? null)
  ), [app, pre3dView]);

  const setViewState = useCallback((location: GeodeticLocation): void => {
    onLocationApply?.(location);
    if (app) app.setViewState(location);
    else pre3dView?.setViewState(location);
  }, [app, pre3dView, onLocationApply]);

  const observeLocation = useCallback((listener: () => void): (() => void) => {
    if (app) {
      const observer = app.runtime.scene.onAfterRenderObservable.add(listener);
      return () => { app.runtime.scene.onAfterRenderObservable.remove(observer); };
    }
    return pre3dView?.observeLocation?.(listener) ?? (() => {});
  }, [app, pre3dView]);

  return <WindowOverlay<AppTabId>
    starting={!app}
    additionalTabs={tabs}
    defaultWorkspace={defaultWorkspace}
    storageKey={storageKey}
    storage={storage}
    locationSearchProvider={locationSearchProvider}
    renderAdditionalTab={tabId => {
      const hostTab = activeHostTabs.find(tab => tab.id === tabId);
      if (hostTab) return <AdoptedElement element={hostTab.element} className="foss-earth-host-tab" />;
      if (!app) {
        const pending = STARTING_TABS.find(tab => tab.id === tabId);
        return pending ? <p role="status">Loading {pending.label}…</p> : null;
      }
      if (!images) return null;
      if (tabId === IMAGES_TAB) return <ImagesTab app={app} />;
      if (isImageInstanceTab(tabId)) return <ImageSurfaceBody host={images} tabId={tabId} />;
      return app.devTab ? <AdoptedElement element={app.devTab.element} /> : null;
    }}
    renderJoinedTabs={images ? () => <ImageSurfaceBody host={images} tabId={null} /> : undefined}
    onTabVisibility={(id, visible) => app?.onTabVisibility(id, visible)}
    getViewState={getViewState}
    setViewState={setViewState}
    onDeviceLocation={app ? (fix) => app.showDeviceLocation(fix) : undefined}
    observeLocation={observeLocation}
    controlsSections={app?.controlsSections}
    interfaceSections={app?.interfaceSections}
    interfaceLead={app?.interfaceLead}
    locationSearchSection={app?.locationSearchSection}
    locationLead={locationLead}
    settingsSections={app?.settingsSections}
    wasmSections={app?.wasmSections}
    mapTab={app?.mapTab}
    basemapTab={app?.basemapTab}
    layersTab={app?.layersTab}
    oceanTab={app?.oceanTab}
    areaTab={app?.areaTab}
    rendererTab={app?.rendererTab}
    cameraTab={app?.cameraTab}
    earthTab={app?.earthTab}
    skyTab={app?.skyTab}
    timeTab={app?.timeTab}
    scenesTab={app?.scenesTab}
    headsetTab={app?.headsetTab}
    aboutTab={app?.aboutTab}
    bugReportTab={app?.bugReportTab}
    testFeedbackTab={app?.testFeedbackTab}
    accountTab={accountTab ?? app?.accountTab}
    browserDataTab={app?.browserDataTab}
    onBugReportShow={app?.onBugReportShow}
    sphereTabs={app?.sphereTabs}
    leavePhoto={app && insidePhoto ? app.photos.exit : undefined}
    overlayApiRef={overlayApi}
  />;
}
