/** Earth tab composition. Shared UI owns docking, persistence and context lifecycle. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { WindowOverlay as SharedWindowOverlay, AdoptedElement, SectionsPanel, type PanelSection } from "@g-ai/tabs-ui/react";
import { createLogLayout } from "./logLayout";
import { createTabPresetSave } from "@g-ai/tabs-ui/browser";
import { SAVED_WORKSPACE_STORAGE_KEY } from "@g-ai/tabs-ui/windowing";
import type { WindowSearchEntry, WindowTabDefinition, WindowOverlayLogSize, WindowSlotId, WindowWorkspaceStateInit, WorkspaceSnapshotSource } from "@g-ai/tabs-ui/windowing";
import type { SettingsRegistry, SettingsStorage } from "@g-ai/tabs-ui/settings";
import type { DeviceLocationFix, LocationDraftStore, GeodeticLocation, LocationSearchProvider, LocationHostDataCodec } from "@foss-earth/engine";
import { browserDeviceLocation, createLocationDraftStore, LOCATION_PLACE_DRAFT_KEY, LocationPanel, type LocationPanelContribution } from "@foss-earth/engine/react";
import { LAYER_TAB_IDS, LAYER_TAB_LABELS, type LayerTabId } from "@foss-earth/engine/settings";
import { bindEarthLocationServices, createEarthLocationServices } from "../app/locationServices";
import { getAppSettings } from "../settings/appSettings";
import { POSITION_ALTITUDE_ID, type AltitudeReference } from "../settings/catalogue";
import { TAB_PICKER_ID, WINDOWS_PRESENTATION_ID, WORLD_EDGES_ID, WORLD_RESIZE_ID } from "@g-ai/tabs-ui/settings";
import { poseEditTitle, requestPoseEditStop, subscribePoseEditTitle } from "../app/poseEditor/poseEditTab";
type WorldPresentationChoice = "auto" | "overlay" | "split";
type WorldResize = "live" | "release";
import { revealGameLogErrors } from "@g-ai/tabs-ui/browser";
import type { ViewerTabs as SphereTabs, ViewerTabsSnapshot as SphereTabsSnapshot } from "@foss-earth/sphere-image/panels";

type SectionTabId = "controls" | "interface" | "settings" | "wasm";
type ElementTabId = "map" | "basemap" | "layers" | LayerTabId | "ocean" | "area" | "renderer" | "camera" | "earth" | "sky" | "time" | "scenes" | "vr" | "about" | "bug-report" | "test-feedback" | "account" | "browser-data" | "panorama" | "panorama-settings";
type BuiltInTabId = "location" | SectionTabId | ElementTabId;
const HIDDEN_IN_SPHERE: ReadonlySet<string> = new Set(["basemap", "layers", ...LAYER_TAB_IDS, "ocean", "host:gmoc", "area", "earth", "sky", "time"]);
// Put the map controls and transportation destinations first in the picker.
// Restoring, opening or moving tabs continues to use their original IDs.
const EARTH_PICKER_SECTIONS: readonly [string, readonly string[]][] = [
  ["Transportation", LAYER_TAB_IDS.filter(id => id !== "other-layers")],
  ["View & navigation", ["camera", "controls", "host:navigation", "earth", "sky", "time", "vr"]],
  ["Media & sharing", ["images", "host:share", "host:record", "scenes", "panorama", "panorama-settings"]],
  ["Settings & tools", ["interface", "settings", "renderer", "wasm", "log", "account", "browser-data", "bug-report", "test-feedback", "about", "dev"]],
];
const EARTH_PICKER_GROUPS = new Map(EARTH_PICKER_SECTIONS.flatMap(([name, ids], order) =>
  ids.map(id => [id, { name, order }] as const)));
const SPHERE_ONLY: ReadonlySet<string> = new Set(["panorama", "panorama-settings"]);
/** On the map, editing a photograph shows its tab and keeps 360 image settings hidden. */
const SPHERE_SETTINGS_ONLY: ReadonlySet<string> = new Set(["panorama-settings"]);
const OUTSIDE_SPHERE: SphereTabsSnapshot = { title: null, onScreen: false };
const DEFAULT_LOCATION: GeodeticLocation = { latDeg: 44.977753, lonDeg: -93.265011 };

function subscribePositionReadout(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  const observe = (): void => {
    observer.disconnect();
    const chip = document.querySelector("#hudStatus");
    const bar = chip?.closest(".hud-bar") ?? document.querySelector(".hud-bar");
    if (chip) observer.observe(chip, { attributes: true, attributeFilter: ["hidden", "class", "style", "data-hud-overflow-hidden", "data-hud-choice-hidden"] });
    if (bar) observer.observe(bar, { attributes: true, attributeFilter: ["class", "hidden"] });
  };
  observe();
  window.addEventListener("resize", onChange);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", onChange);
  };
}

function subscribeLogTab(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-log-visible"] });
  return () => observer.disconnect();
}
/** History remains a tab unless a separate log was requested and fits. Wait for initial layout before auto-opening on errors. */
function logTabShown(): boolean {
  return document.documentElement.dataset.logVisible === "false";
}

function positionReadoutShown(): boolean {
  const chip = document.querySelector<HTMLElement>("#hudStatus");
  if (!chip || chip.hidden || chip.hasAttribute("data-hud-choice-hidden") || chip.hasAttribute("data-hud-overflow-hidden")) return false;
  const style = getComputedStyle(chip);
  return style.display !== "none" && style.visibility !== "hidden";
}

function currentLocation(getViewState: () => GeodeticLocation | null): GeodeticLocation {
  const view = getViewState();
  return view ? {
    latDeg: view.latDeg,
    lonDeg: view.lonDeg,
    ...(view.zoomMeters === undefined ? {} : { zoomMeters: view.zoomMeters }),
    ...(view.altMeters === undefined ? {} : { altMeters: view.altMeters }),
    ...(view.altitudeAboveGroundMeters === undefined ? {} : { altitudeAboveGroundMeters: view.altitudeAboveGroundMeters }),
  } : DEFAULT_LOCATION;
}
function browserStorage(): SettingsStorage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
}
function TabPresetSave({ settings, tab, what }: { settings: SettingsRegistry; tab: string; what: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const save = createTabPresetSave(settings, tab, what, document);
    host.current?.replaceChildren(save.element);
    return () => save.destroy();
  }, [settings, tab, what]);
  return <div ref={host} className="foss-earth-tab-preset-host" />;
}

export interface WindowOverlayHandle<TabId extends string = never> {
  openOrSelectTab(tabId: BuiltInTabId | TabId | "log"): void;
  /**
   * What a toolbar button does: shows the tab, or closes it when it is already
   * the one showing.
   */
  toggleTab(tabId: BuiltInTabId | TabId | "log"): void;
  closeTab(tabId: BuiltInTabId | TabId | "log"): void;
  /**
   * Opens a tab on `slotId`'s side and selects it there, such as a document
   * opened from that side's +; a tab already open is selected where it is. A
   * tab added to `additionalTabs` in the same update opens once it arrives.
   */
  openTabInSlot(tabId: BuiltInTabId | TabId | "log", slotId: WindowSlotId): void;
  /** Minimizes (`true`) or expands (`false`) a window slot. */
  setSlotCollapsed(slotId: WindowSlotId, collapsed: boolean): void;
  /** What each side holds and shows, and the side the person last used. */
  readonly workspace: WorkspaceSnapshotSource<BuiltInTabId | TabId | "log">;
}

export interface WindowOverlayProps<TabId extends string = never> {
  getViewState: () => GeodeticLocation | null;
  setViewState: (location: GeodeticLocation) => void;
  /** Hosts supply tab contents; the shared overlay owns both window slots. */
  additionalTabs?: readonly WindowTabDefinition<TabId>[];
  /** Search labels and text from custom panels that are not in the settings registry. */
  searchEntries?: readonly WindowSearchEntry<BuiltInTabId | TabId | "log">[];
  renderAdditionalTab?: (tabId: TabId) => ReactNode;
  /**
   * The one body for two selected tabs of the same `surface.joinGroup`, one in
   * each window. It spans both columns and the space between them, under the
   * tab strips. While they are joined the log is a tab.
   */
  renderJoinedTabs?: (tabs: { left: TabId; right: TabId }) => ReactNode;
  /**
   * Adds the shared Controls tab, built from these collapsible sections. A host
   * that already supplies its own `controls` tab leaves this out.
   */
  controlsSections?: readonly PanelSection[];
  /** Adds the shared Settings tab, the same way. */
  settingsSections?: readonly PanelSection[];
  /** Adds the Component execution tab: the startup WASM selection and what each converted core actually ran. */
  wasmSections?: readonly PanelSection[];
  /** The toolbar, theme, type and what the UI shows, in a UI tab. */
  interfaceSections?: readonly PanelSection[];
  /** Theme, text and window controls, drawn above the UI tab's sections. */
  interfaceLead?: HTMLElement;
  /** Place-lookup limits, drawn under the Location form. */
  locationSearchSection?: PanelSection;
  locationLead?: HTMLElement;
  /** Adds the Map tab: a flat top-down view of the camera, from `createOverviewMap`. */
  mapTab?: HTMLElement;
  /** Adds the Basemap tab showing this element, from `createMapSourcePanel`. */
  basemapTab?: HTMLElement;
  /** Map Layers and the detailed controls supplied by `createLayersPanel`. */
  layersTab?: HTMLElement;
  layerTabs?: Partial<Record<LayerTabId, HTMLElement>>;
  /** Adds the Ocean tab showing this element, from `createOceanPanel`. */
  oceanTab?: HTMLElement;
  /** Adds the Select area tab showing this element, from `createEarthAreaPanel`. */
  areaTab?: HTMLElement;
  /** Adds the shared Renderer tab showing this element, from `createRendererPanel`. */
  rendererTab?: HTMLElement;
  /** Adds the shared Camera tab showing this element, from `createCameraPanel`: exposure and lens controls. */
  cameraTab?: HTMLElement;
  /** Adds the shared Earth tab showing this element, from `createEarthPanel`: street lights. */
  earthTab?: HTMLElement;
  /** Adds the shared Sky tab showing this element, from `createSkyPanel`: where the Sun is, the atmosphere, the ground under it and exposure. */
  skyTab?: HTMLElement;
  /** Adds the shared Date and time tab showing this element, from `createDateTimePanel`: the dials that set the time the Sun is placed for. */
  timeTab?: HTMLElement;
  /** Adds the shared Scenes tab showing this element, from `createScenesPanel`. */
  scenesTab?: HTMLElement;
  /** Adds the VR tab showing this element: entering a headset session and its controls. */
  headsetTab?: HTMLElement;
  /** Adds the shared About tab showing this element, from `createAboutPanel`: which version runs, and what it is built from. */
  aboutTab?: HTMLElement;
  /** The one Bug report tab, from `createBugReportPanel`; also available under +. */
  bugReportTab?: HTMLElement;
  /** Present only for a custom test link; automatically opens once on arrival. */
  testFeedbackTab?: HTMLElement;
  /** Sign in, and the signed-in account's Google 3D Tiles budget. */
  accountTab?: HTMLElement;
  /** Review and clear the site's stored data, keeping API keys by default. */
  browserDataTab?: HTMLElement;
  /** Prepare a report when its tab becomes visible; hidden or minimized tabs do not call it. */
  onBugReportShow?: () => void;
  /**
   * A sphere's tabs, from `createSphereTabs`. Entering a sphere opens its
   * tab, titled with the image's title and marked with a sphere, when no tabs
   * remain on arrival. Existing tabs stay open during the flight; closing
   * that tab leaves it. Editing a photograph from the map opens the same tab
   * there, and closing it leaves editing. Tabs already open keep their
   * selection inside; the + menu offers 360 image settings and omits map-only
   * tabs until the map returns.
   */
  sphereTabs?: SphereTabs;
  leavePhoto?: () => void;
  locationSearchProvider?: LocationSearchProvider;
  /** A device fix while GPS is on, or null when it stops. The host draws the blue dot and accuracy disc. */
  onDeviceLocation?(fix: DeviceLocationFix | null): void;
  /** @deprecated The flight host supplies its own Location contribution. */
  enableAirportPresets?: boolean;
  locationContribution?: LocationPanelContribution;
  locationHostDataCodec?: LocationHostDataCodec;
  locationDraft?: LocationDraftStore;
  /** Existing host scene/view notification; mountGlobeApp supplies its one rendered-frame event. */
  observeLocation?: (listener: () => void) => () => void;
  /** Preserve registered tabs and saved selections until the renderer is attached. */
  starting?: boolean;
  /** Default workspace layout used only when storage has no saved workspace yet. */
  defaultWorkspace?: WindowWorkspaceStateInit<BuiltInTabId | TabId | "log">;
  /** Optional storage key for saved workspace state (defaults to SAVED_WORKSPACE_STORAGE_KEY). */
  storageKey?: string;
  settings?: SettingsRegistry;
  storage?: SettingsStorage | null;
  overlayApiRef?: { current: WindowOverlayHandle<TabId> | null };
  /** Return `false` to keep the tab open. */
  onBeforeCloseTab?: (tabId: BuiltInTabId | TabId | "log") => boolean | void;
  /** Called when a tab is closed by the user or `closeTab`/`toggleTab` (after `onBeforeCloseTab` allows it). */
  onCloseTab?: (tabId: BuiltInTabId | TabId | "log") => void;
  onTabVisibility?: (tabId: BuiltInTabId | TabId | "log", visible: boolean) => void;
}


export function WindowOverlay<TabId extends string = never>({
  getViewState, setViewState, additionalTabs = [], renderAdditionalTab, renderJoinedTabs,
  searchEntries = [],
  controlsSections, interfaceSections, interfaceLead, settingsSections, wasmSections, locationSearchSection, locationLead,
  mapTab, basemapTab, layersTab, layerTabs, oceanTab, areaTab, rendererTab, cameraTab, earthTab, skyTab, timeTab, scenesTab, headsetTab, aboutTab, bugReportTab, testFeedbackTab, accountTab, browserDataTab,
  onBugReportShow, sphereTabs, leavePhoto, locationSearchProvider, onDeviceLocation,
  enableAirportPresets = false, locationContribution, locationHostDataCodec,
  starting = false, defaultWorkspace, storageKey, locationDraft, observeLocation, settings: suppliedSettings, storage: suppliedStorage,
  overlayApiRef: suppliedOverlayApiRef, onBeforeCloseTab, onCloseTab, onTabVisibility,
}: WindowOverlayProps<TabId>) {
  type OverlayTabId = BuiltInTabId | TabId | "log";
  const localOverlayApiRef = useRef<WindowOverlayHandle<TabId> | null>(null);
  const overlayApiRef = suppliedOverlayApiRef ?? localOverlayApiRef;
  if (enableAirportPresets && !locationContribution) {
    throw new Error("Airport presets require the flight host's Location contribution.");
  }
  const storage = useMemo(() => suppliedStorage === undefined ? browserStorage() : suppliedStorage, [suppliedStorage]);
  // The workspace parser deduplicates across both windows after the two former tabs merge.
  const workspaceStorage = useMemo(() => {
    const keyName = storageKey ?? SAVED_WORKSPACE_STORAGE_KEY;
    const fallback = defaultWorkspace ? JSON.stringify({
      primary: { tabs: [], activeTab: null, collapsed: false, width: null, height: null, ...defaultWorkspace.primary },
      secondary: { tabs: [], activeTab: null, collapsed: false, width: null, height: null, ...defaultWorkspace.secondary },
    }) : null;
    if (!storage && !fallback) return null;
    return {
      getItem(key: string) {
        if (key !== SAVED_WORKSPACE_STORAGE_KEY) return storage?.getItem(key) ?? null;
        const raw = storage?.getItem(keyName) ?? null;
        if (raw) return raw.replace(/"(?:open-image|add-image)"/g, '"images"');
        return fallback;
      },
      setItem(key: string, value: string) {
        storage?.setItem(key === SAVED_WORKSPACE_STORAGE_KEY ? keyName : key, value);
      },
    };
  }, [storage, storageKey, defaultWorkspace]);
  const settings = suppliedSettings ?? getAppSettings();
  const getSearchMetadataSnapshot = useCallback(() => settings.list().map(spec => {
    const visibility = spec.visibleWhen && settings.has(spec.visibleWhen.id)
      ? JSON.stringify(settings.get(spec.visibleWhen.id)) : "";
    return [spec.id, spec.label, spec.description, spec.home.tab, spec.home.section,
      ...(spec.alsoIn ?? []).flatMap(home => [home.tab, home.section]), visibility].join("/");
  }).join("\0"), [settings]);
  useSyncExternalStore(
    useCallback(listener => settings.subscribe(() => listener()), [settings]),
    getSearchMetadataSnapshot,
    getSearchMetadataSnapshot,
  );
  const lookup = useMemo(() => locationSearchProvider ? null : createEarthLocationServices(suppliedSettings ?? getAppSettings(), {
    storage, fetch: (url, init) => window.fetch(url, init), nowMs: Date.now,
    createAbortController: () => new AbortController(),
    timers: { setTimeout: (callback, delay) => window.setTimeout(callback, delay), clearTimeout: handle => window.clearTimeout(handle as number) },
  }), [locationSearchProvider, suppliedSettings, storage]);
  useEffect(() => {
    if (!lookup) return;
    const unbind = bindEarthLocationServices(lookup);
    return () => { unbind(); lookup.dispose(); };
  }, [lookup]);
  const draft = useMemo(() => locationDraft ?? createLocationDraftStore({ storage, key: LOCATION_PLACE_DRAFT_KEY, hostDataCodec: locationHostDataCodec }), [locationDraft, storage, locationHostDataCodec]);
  const deviceLocation = useMemo(() => browserDeviceLocation(typeof navigator === "undefined" ? null : navigator.geolocation), []);
  const readoutShown = useSyncExternalStore(subscribePositionReadout, positionReadoutShown, () => false);
  const presentationChoice = useSyncExternalStore(
    (listener) => settings.has(WINDOWS_PRESENTATION_ID) ? settings.watch(WINDOWS_PRESENTATION_ID, () => listener()) : () => {},
    (): WorldPresentationChoice => settings.has(WINDOWS_PRESENTATION_ID) ? settings.get(WINDOWS_PRESENTATION_ID) : "overlay",
    (): WorldPresentationChoice => "overlay",
  );
  const worldResize = useSyncExternalStore(
    (listener) => settings.has(WORLD_RESIZE_ID) ? settings.watch(WORLD_RESIZE_ID, () => listener()) : () => {},
    (): WorldResize => settings.has(WORLD_RESIZE_ID) ? settings.get(WORLD_RESIZE_ID) : "release",
    (): WorldResize => "release",
  );
  const flushEdges = useSyncExternalStore(
    (listener) => settings.has(WORLD_EDGES_ID) ? settings.watch(WORLD_EDGES_ID, () => listener()) : () => {},
    () => settings.has(WORLD_EDGES_ID) ? settings.get<boolean>(WORLD_EDGES_ID) : true,
    () => true,
  );
  const tabPicker = useSyncExternalStore(
    (listener) => settings.has(TAB_PICKER_ID) ? settings.watch(TAB_PICKER_ID, () => listener()) : () => {},
    (): "tab" | "dropdown" => settings.has(TAB_PICKER_ID) ? settings.get(TAB_PICKER_ID) : "tab",
    (): "tab" | "dropdown" => "tab",
  );
  const [unreadError, setUnreadError] = useState(false);
  const logIsTab = useSyncExternalStore(subscribeLogTab, logTabShown, () => false);
  const altitudeReference = useSyncExternalStore<AltitudeReference>(
    (listener) => settings.has(POSITION_ALTITUDE_ID) ? settings.watch(POSITION_ALTITUDE_ID, () => listener()) : () => {},
    () => settings.has(POSITION_ALTITUDE_ID) ? settings.get<AltitudeReference>(POSITION_ALTITUDE_ID) : "asl",
    () => "asl",
  );
  const observe = useCallback((listener: () => void) => {
    if (observeLocation) return observeLocation(listener);
    // Temporary old-signature compatibility. The Earth app supplies its frame event.
    const timer = window.setInterval(listener, 100);
    return () => window.clearInterval(timer);
  }, [observeLocation]);
  const subscribeSphere = useCallback((listener: () => void) => sphereTabs?.subscribe(listener) ?? (() => {}), [sphereTabs]);
  const getSphere = useCallback(() => sphereTabs?.getSnapshot() ?? OUTSIDE_SPHERE, [sphereTabs]);
  const sphere = useSyncExternalStore(subscribeSphere, getSphere, getSphere);
  const poseTitle = useSyncExternalStore(subscribePoseEditTitle, poseEditTitle, () => null);
  const insideSphere = sphere.title !== null;
  const editingOnMap = poseTitle !== null && !insideSphere;
  useEffect(() => {
    const api = overlayApiRef?.current;
    if (!api) return;
    if (editingOnMap) api.openOrSelectTab("panorama");
    else if (!insideSphere) api.closeTab("panorama");
  }, [editingOnMap, insideSphere, overlayApiRef]);
  useEffect(() => {
    if (testFeedbackTab) overlayApiRef?.current?.openOrSelectTab("test-feedback");
  }, [testFeedbackTab, overlayApiRef]);
  useEffect(() => {
    if (!logIsTab) { setUnreadError(false); return; }
    const log = document.getElementById("app-log");
    if (log) return revealGameLogErrors(log, () => {
      const api = overlayApiRef.current;
      const state = api?.workspace.getSnapshot();
      if (state && !state.primary.tabs.length && !state.secondary.tabs.length) api?.openOrSelectTab("log");
      else if (!log.closest(".foss-earth-log-tab")) setUnreadError(true);
    });
  }, [logIsTab, overlayApiRef]);
  const sectionTabs: Partial<Record<SectionTabId, readonly PanelSection[]>> = {
    ...(controlsSections ? { controls: controlsSections } : {}),
    ...(interfaceSections ? { interface: interfaceSections } : {}),
    ...(settingsSections ? { settings: settingsSections } : {}),
    ...(wasmSections ? { wasm: wasmSections } : {}),
  };
  const elementTabs: Partial<Record<ElementTabId, HTMLElement>> = {
    ...layerTabs,
    ...(mapTab ? { map: mapTab } : {}),
    ...(basemapTab ? { basemap: basemapTab } : {}), ...(layersTab ? { layers: layersTab } : {}), ...(oceanTab ? { ocean: oceanTab } : {}), ...(areaTab ? { area: areaTab } : {}), ...(rendererTab ? { renderer: rendererTab } : {}),
    ...(cameraTab ? { camera: cameraTab } : {}), ...(earthTab ? { earth: earthTab } : {}), ...(skyTab ? { sky: skyTab } : {}), ...(timeTab ? { time: timeTab } : {}),
    ...(scenesTab ? { scenes: scenesTab } : {}), ...(headsetTab ? { vr: headsetTab } : {}), ...(aboutTab ? { about: aboutTab } : {}),
    ...(bugReportTab ? { "bug-report": bugReportTab } : {}),
    ...(testFeedbackTab ? { "test-feedback": testFeedbackTab } : {}),
    ...(accountTab ? { account: accountTab } : {}),
    ...(browserDataTab ? { "browser-data": browserDataTab } : {}),
    ...(sphereTabs ? { "panorama": sphereTabs.sphere, "panorama-settings": sphereTabs.settings } : {}),
  };
  const sectionLabels: Record<SectionTabId, string> = {
    controls: "Controls",
    interface: "UI",
    settings: "Settings",
    wasm: "Component execution",
  };
  const elementLabels: Record<ElementTabId, string> = {
    map: "Map",
    basemap: "Basemap",
    layers: "Map Layers",
    ...LAYER_TAB_LABELS,
    ocean: "Ocean",
    area: "Select area",
    renderer: "Renderer",
    camera: "Camera",
    earth: "Earth",
    sky: "Sky",
    time: "Date and time",
    scenes: "Scenes",
    vr: "VR",
    about: "About",
    "bug-report": "Bug report",
    "test-feedback": "Test",
    account: "Account",
    "browser-data": "Browser data",
    "panorama": sphere.title ?? poseTitle ?? "360",
    "panorama-settings": "360 image settings",
  };
  const sectionIds = (Object.keys(sectionLabels) as SectionTabId[]).filter(id => starting || sectionTabs[id]);
  const elementIds = (Object.keys(elementLabels) as ElementTabId[]).filter(id => elementTabs[id] || (starting && !SPHERE_ONLY.has(id) && id !== "test-feedback"));
  const builtIn = new Set<string>(["location", ...sectionIds, ...elementIds]);
  const choices: readonly WindowTabDefinition<OverlayTabId>[] = [
    { id: "location", label: "Location" },
    { id: "log", label: unreadError ? "Log (!)" : "Log" },
    ...sectionIds.map(id => ({ id, label: sectionLabels[id] })),
    ...additionalTabs.filter(tab => !builtIn.has(tab.id)),
    // The 360 photograph's tab takes the world's place, as an image tab does.
    ...elementIds.map(id => ({ id, label: elementLabels[id], ...(id === "panorama" ? { icon: "sphere" as const } : {}) })),
  ];
  // An embedded app can name its own tools. Native extensions such as Navigation,
  // Share and Record belong to the stock group, too.
  const tabDefinitions = [
    ...choices.filter(tab => tab.pickerGroup),
    ...choices.filter(tab => !tab.pickerGroup)
      .sort((a, b) => (EARTH_PICKER_GROUPS.get(a.id)?.order ?? -1) - (EARTH_PICKER_GROUPS.get(b.id)?.order ?? -1))
      .map(tab => ({ ...tab, pickerGroup: "FOSS Earth", pickerSubgroup: EARTH_PICKER_GROUPS.get(tab.id)?.name })),
  ];
  const searchableSettings = settings.list().filter(spec => !spec.sensitive && (!spec.visibleWhen
    || settings.has(spec.visibleWhen.id) && Object.is(settings.get(spec.visibleWhen.id), spec.visibleWhen.value)));
  const registeredSearchEntries = searchableSettings.flatMap(spec =>
    [spec.home, ...(spec.alsoIn ?? [])].flatMap(home => {
      if (!tabDefinitions.some(tab => tab.id === home.tab && tab.available !== false)) return [];
      return [{
        id: `setting:${spec.id}:${home.tab}/${home.section}`,
        tabId: home.tab as OverlayTabId,
        title: spec.label,
        section: settings.getSectionTitle(home.tab, home.section),
        sectionId: `${home.tab}/${home.section}`,
        text: spec.description,
        keywords: [spec.id, ...(spec.choices ?? []).flatMap(choice => [choice.label, choice.description ?? ""]),
          ...(spec.named ?? []).flatMap(choice => [choice.label, choice.description ?? ""])],
        target: { type: "parameter" as const, id: spec.id },
      }];
    }));
  const sectionSearchEntries = Object.entries(sectionTabs).flatMap(([tabId, sections]) =>
    sections?.map(section => ({
      id: `section:${tabId}/${section.id}`,
      tabId: tabId as OverlayTabId,
      title: section.title,
      section: section.title,
      sectionId: section.id,
      target: { type: "section" as const, id: section.id },
    })) ?? []);
  const registrySectionSearchEntries = tabDefinitions.flatMap(tab =>
    settings.sections(tab.id).flatMap(sectionId => {
      const sectionHasSearchableSetting = searchableSettings.some(spec =>
        [spec.home, ...(spec.alsoIn ?? [])].some(home => home.tab === tab.id && home.section === sectionId));
      return sectionHasSearchableSetting ? [{
        id: `section:${tab.id}/${sectionId}`,
        tabId: tab.id,
        title: settings.getSectionTitle(tab.id, sectionId),
        section: settings.getSectionTitle(tab.id, sectionId),
        sectionId: `${tab.id}.${sectionId}`,
        target: { type: "section" as const, id: `${tab.id}.${sectionId}` },
      }] : [];
    }));
  const existingSectionNames = new Set(sectionSearchEntries.map(entry => `${entry.tabId}/${entry.title.toLocaleLowerCase()}`));
  const allSearchEntries = [...searchEntries, ...registeredSearchEntries, ...sectionSearchEntries,
    ...registrySectionSearchEntries.filter(entry => !existingSectionNames.has(`${entry.tabId}/${entry.title.toLocaleLowerCase()}`))];
  // A registered host may need to restore its selection asynchronously. Keep
  // those dock positions even when its picker entries are temporarily hidden.
  const restorable = new Set(tabDefinitions.filter(tab => !SPHERE_ONLY.has(tab.id)
    && (tab.available !== false || tab.id.startsWith("host:"))).map(tab => tab.id));
  const { geometry, layout } = useMemo(() => createLogLayout(settings, window), [settings]);
  // A separate log can use spare space. Its preferred size never resizes the windows.
  const logSize = useMemo<WindowOverlayLogSize>(() => ({
    getWidth: () => null, subscribe: () => () => {},
  }), []);
  return <><SharedWindowOverlay<OverlayTabId>
    tabPicker={tabPicker}
    onTabPickerChange={mode => { if (settings.has(TAB_PICKER_ID)) settings.set(TAB_PICKER_ID, mode); }}
    tabDefinitions={tabDefinitions}
    searchEntries={allSearchEntries}
    storage={workspaceStorage}
    geometry={geometry}
    logSize={logSize}
    layoutPort={layout}
    restorableTabs={restorable}
    context={{ active: insideSphere, ready: sphere.onScreen, baseOnlyTabs: HIDDEN_IN_SPHERE as ReadonlySet<OverlayTabId>, contextOnlyTabs: (editingOnMap ? SPHERE_SETTINGS_ONLY : SPHERE_ONLY) as ReadonlySet<OverlayTabId>, entryTabId: "panorama", preserveOpenTabs: true }}
    overlayApiRef={overlayApiRef}
    surfaces={renderJoinedTabs ? { renderJoined: ({ left, right }) => renderJoinedTabs({ left: left as TabId, right: right as TabId }), logTab: "log" } : undefined}
    onBeforeCloseTab={onBeforeCloseTab}
    focus={{ onClose(tabId) {
      if (tabId === "panorama") {
        const inside = (sphereTabs?.getSnapshot().title ?? null) !== null;
        requestPoseEditStop();
        if (inside) sphereTabs?.leave();
      }
      onCloseTab?.(tabId);
    } }}
    presentation={{
      choice: presentationChoice,
      onChoice: (choice) => { if (settings.has(WINDOWS_PRESENTATION_ID)) settings.set(WINDOWS_PRESENTATION_ID, choice); },
      worldResize,
      edges: flushEdges ? "flush" : "inset",
    }}
    onTabVisibility={(tabId, visible) => {
      if (tabId === "log" && visible) setUnreadError(false);
      if (visible && tabId === "bug-report") onBugReportShow?.();
      onTabVisibility?.(tabId, visible);
    }}
    renderTabContent={tabId => {
      if (tabId === "log") {
        const logElement = document.getElementById("app-log");
        return logElement ? <AdoptedElement element={logElement} className="foss-earth-log-tab" /> : null;
      }
      const definition = tabDefinitions.find(tab => tab.id === tabId);
      // A surface fills its body; it has no settings footer to save.
      // The Map tab keeps Save as preset in its own menu, so the map can fill the tab.
      // Select area keeps its corners itself; a settings preset would have nothing of them to save.
      const save = tabId.startsWith("host:") || tabId === "map" || tabId === "images" || tabId === "area" || tabId === "settings" || tabId === "account" || tabId === "browser-data" || tabId === "vr" || definition?.surface ? null : <TabPresetSave settings={settings} tab={tabId} what={definition?.label ?? tabId} />;
      const sections = sectionTabs[tabId as SectionTabId];
      if (sections) return <SectionsPanel sections={sections} storage={storage} leading={tabId === "interface" ? interfaceLead : undefined} footer={save} />;
      const element = elementTabs[tabId as ElementTabId];
      if (element) return <><AdoptedElement element={element} className="foss-earth-element-tab" />{save}</>;
      if (starting && tabId !== "location" && builtIn.has(tabId)) return <p role="status">{definition?.label} will be available when the globe starts.</p>;
      if (tabId !== "location") {
        const extra = renderAdditionalTab?.(tabId as TabId) ?? null;
        return <>{extra}{save}</>;
      }
      return <>
        {locationLead && <AdoptedElement element={locationLead} />}
        <LocationPanel initialLocation={currentLocation(getViewState)} getCurrentLocation={getViewState} onApply={setViewState}
          deviceLocation={deviceLocation} onDeviceLocation={onDeviceLocation}
          showCoordinates={!readoutShown} altitudeReference={altitudeReference}
          onAltitudeReferenceChange={(reference) => { if (settings.has(POSITION_ALTITUDE_ID)) settings.set(POSITION_ALTITUDE_ID, reference); }}
          searchProvider={locationSearchProvider ?? lookup?.searchLocations} observeLocation={observe} draft={draft}
          hostDataCodec={locationHostDataCodec} contribution={locationContribution} createAbortController={() => new AbortController()}
          searchAttribution={<span>Places: <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap contributors</a>; airports: <a href="https://www.freeairportdb.com/" target="_blank" rel="noreferrer">FreeAirportDB</a></span>} />
        {locationSearchSection ? <SectionsPanel sections={[locationSearchSection]} storage={storage} /> : null}
        {save}
      </>;
    }}
  />
    {(sphere.onScreen || leavePhoto) && <button type="button" className="hud-chip hud-chip-button foss-earth-sphere-return" onClick={leavePhoto ?? (() => sphereTabs?.leave())}>Return to map</button>}
  </>;
}
