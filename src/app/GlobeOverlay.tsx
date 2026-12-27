import { AdoptedElement } from "@g-ai/tabs-ui/react";
import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { WindowOverlay, type WindowOverlayHandle } from "../shell/WindowOverlay";
import { imageTabDefinitions, isImageInstanceTab, IMAGES_TAB, type ImageTabId } from "../imageTabs/imageDocuments";
import { ImageSurfaceBody } from "../imageTabs/ImageTabs";
import { useImageDocuments } from "../imageTabs/useImageTabs";
import type { GlobeAppHandle } from "./createGlobeApp";
import { offerHeadsetTab } from "./immersive/headsetPanel";
import { ImagesTab } from "./addImage/ImagesTab";
import type { HostTabId } from "./hostTabs";

export type AppTabId = "dev" | ImageTabId | HostTabId;

/** The window overlay with the app's own tabs: Dev, Images and one per open image. */
export function GlobeOverlay({ app, overlayApi }: { app: GlobeAppHandle; overlayApi: { current: WindowOverlayHandle<AppTabId> | null } }) {
  const images = app.imageTabs;
  const documents = useImageDocuments(images);
  const insidePhoto = useSyncExternalStore(app.photos.subscribe, app.photos.active);
  const tabs = useMemo(() => [...(app.hostTabs ?? []).map(({ id, label }) => ({ id, label })), ...(app.devTab ? [{ id: "dev" as const, label: app.devTab.title }] : []), ...imageTabDefinitions(documents)], [app, documents]);
  // The overlay's handle is set in its own layout effect, which runs before this one.
  useLayoutEffect(() => {
    const handle = overlayApi.current;
    if (!handle) return;
    return images.bindWorkspace({ workspace: handle.workspace,
      openTabInSlot: (tabId, slotId) => overlayApi.current?.openTabInSlot(tabId as AppTabId, slotId) });
  }, [images, overlayApi]);
  useEffect(() => {
    let storage: Storage | null = null;
    try { storage = window.localStorage; } catch { /* Then the tab is not opened by itself. */ }
    return offerHeadsetTab(app.headset, () => overlayApi.current?.openOrSelectTab("vr"), storage);
  }, [app, overlayApi]);
  return <WindowOverlay<AppTabId>
    additionalTabs={tabs}
    renderAdditionalTab={tabId => {
      const hostTab = app.hostTabs?.find(tab => tab.id === tabId);
      if (hostTab) return <AdoptedElement element={hostTab.element} />;
      if (tabId === IMAGES_TAB) return <ImagesTab app={app} />;
      if (isImageInstanceTab(tabId)) return <ImageSurfaceBody host={images} tabId={tabId} />;
      return app.devTab ? <AdoptedElement element={app.devTab.element} /> : null;
    }}
    renderJoinedTabs={() => <ImageSurfaceBody host={images} tabId={null} />}
    onTabVisibility={(id, visible) => app.onTabVisibility(id, visible)}
    getViewState={app.getViewState}
    setViewState={(location) => app.setViewState(location)}
    onDeviceLocation={(fix) => app.showDeviceLocation(fix)}
    observeLocation={(listener) => {
      const observer = app.runtime.scene.onAfterRenderObservable.add(listener);
      return () => { app.runtime.scene.onAfterRenderObservable.remove(observer); };
    }}
    controlsSections={app.controlsSections}
    interfaceSections={app.interfaceSections}
    interfaceLead={app.interfaceLead}
    locationSearchSection={app.locationSearchSection}
    settingsSections={app.settingsSections}
    wasmSections={app.wasmSections}
    mapTab={app.mapTab}
    basemapTab={app.basemapTab}
    layersTab={app.layersTab}
    oceanTab={app.oceanTab}
    areaTab={app.areaTab}
    rendererTab={app.rendererTab}
    cameraTab={app.cameraTab}
    earthTab={app.earthTab}
    skyTab={app.skyTab}
    timeTab={app.timeTab}
    scenesTab={app.scenesTab}
    headsetTab={app.headsetTab}
    aboutTab={app.aboutTab}
    bugReportTab={app.bugReportTab}
    testFeedbackTab={app.testFeedbackTab}
    accountTab={app.accountTab}
    browserDataTab={app.browserDataTab}
    onBugReportShow={app.onBugReportShow}
    sphereTabs={app.sphereTabs}
    leavePhoto={insidePhoto ? app.photos.exit : undefined}
    overlayApiRef={overlayApi}
  />;
}
