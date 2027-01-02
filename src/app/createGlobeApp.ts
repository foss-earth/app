import { renderPerformanceChips, browserHudBarLayoutPorts, createToolbarInterfaceSection, createPositionInterfaceSection } from "@foss-earth/toolbar/browser";
import { SPHERE_GAMEPAD_ACTIONS, createSphereProfileContribution } from "@foss-earth/sphere-image";
import { createEarthDevHost, type EarthDevContribution, type EarthDevTab } from "./devHost";
import { wantsDev } from "@foss-earth/dev";
import { createMapSourceHud } from "@foss-earth/engine/panels";
import { connectMapDetailLog } from "@foss-earth/engine/panels";
import { createEarthAreaPanel, createEarthAreaStore, type EarthAreaStore } from "@foss-earth/engine/panels";
import { attachRendererActivity } from "@foss-earth/toolbar/browser";
import { createBrowserInputSource } from "@felipegalind0/gamepad-tools/browser";
import { BindingRuntime, createProfileStore, DEFAULT_BINDING_TRANSFORM } from "@felipegalind0/gamepad-tools/core";
import type { BindingEditorHandle } from "@felipegalind0/gamepad-tools/ui";
import "@felipegalind0/gamepad-tools/styles.css";
import { Matrix, Vector3, Viewport } from "@babylonjs/core";
import { attachWorldOcclusion, cameraViewportFromTop, type BabylonRuntime } from "@foss-earth/engine/babylon";
import { createSceneDeviceLocationMarker, type DeviceLocationMarker } from "@foss-earth/engine/sprites";
import type { DeviceLocationFix } from "@foss-earth/engine";
import { createEarthBrowserRuntime } from "./browserRuntime";
import { createEarthBrowserPolicy } from "./browserPolicy";
import { createWasmSections } from "./wasmPanel";
import { earthWasmCores, type WasmCoreReport } from "./wasmReport";
import { earthComputeScheduling } from "./computeReport";
import { createEarthFeatureFramePreparation } from "./framePreparation";
import type { GlobeFramePreparation } from "@foss-earth/engine/babylon";
import { createEarthUiHost } from "./uiHost";
import { attachBootLog, bootStep, createGameLog, type GameLog, type GameLogLine, type GameLogTone } from "@g-ai/tabs-ui/browser";
import { applyRendererChoice, paniniDrawnProjection } from "@foss-earth/renderer/babylon";
import { paniniSourceToOutputNdc } from "@foss-earth/renderer";
import { RASTER_BASE_MAP_SOURCES, resolveRasterBaseMapSource, resolveTerrainSource, type RasterBaseMapSource } from "@foss-earth/engine";
import {
  resolveMapRuntimeConfig,
  setMapSourcePreference,
  setTerrainSourcePreference,
  type GoogleTilesKeyProvider,
} from "@foss-earth/engine/settings";
import { TERRAIN_SOURCES, type TerrainSource } from "@foss-earth/engine";
import { configureAppSettings, getAppSettings } from "../settings/appSettings";
import { openAccountSession } from "./accountSession";
import { INPUT_SENSITIVITY_IDS, PERFORMANCE_HUD_METRICS, POSITION_ALTITUDE_ID, TOOLBAR_EDIT_PRIORITIES_ID, TOOLBAR_PRIORITIES, toolbarPriorityParameterId } from "../settings/catalogue";
import { createParameterControl, type ParameterControlHandle } from "@g-ai/tabs-ui/browser";
import { createParameterSection, type ParameterSectionHandle } from "@g-ai/tabs-ui/browser";
import { createThemeControl } from "@g-ai/tabs-ui/browser";
import { attachResetButton } from "@g-ai/tabs-ui/browser";
import { createPresetsSection } from "@g-ai/tabs-ui/browser";
import { createSavedSettingsSection } from "@g-ai/tabs-ui/browser";
import { createAppFilesSection, describeAppFiles, describeIsolation } from "@g-ai/tabs-ui/browser";
import { createDiagnosticsSection } from "@g-ai/tabs-ui/browser";
import { createBugReportPanel } from "@g-ai/tabs-ui/browser";
import { createBrowserDataPanel } from "@g-ai/tabs-ui/browser";
import { stepKind } from "@g-ai/tabs-ui/diagnostics";
import { WORLD_EDGES_ID } from "@g-ai/tabs-ui/settings";
import { reportSecrets, startAppDiagnostics, type AppDiagnostics } from "./appDiagnostics";
import { issueReporterFromBuild } from "./issueReporting";
import type { IssueReporterConfig } from "@g-ai/tabs-ui/diagnostics";
import type { TestProvider, TestFeedbackSession } from "@g-ai/tabs-ui/diagnostics";
import { createTestFeedbackPanel } from "@g-ai/tabs-ui/browser";
import { keepAppFiles } from "./appFiles";
import { getAppIdentity } from "./appIdentity";
import { createNavigationCurvePreview } from "./navigationCurvePreview";
import { validateDynamicHostTabs, validateHostTabs, validateHostTabsSource, type GlobeAppHostTab, type HostTabId, type HostTabsSource } from "./hostTabs";
import { createAboutPanel } from "../shell/aboutPanel";
import { describePublishedVersion, watchPublishedVersion, type PublishedVersionWatch } from "./publishedVersion";
import type {
  GlobeHandle,
  GlobeLayerContext,
  GlobeViewState,
} from "@foss-earth/engine";
import { browserGameLogPorts, createBrowserClipboard, browserReportDownloads, GAME_LOG_SIZE_EVENT, createExternalLinkIcon } from "@g-ai/tabs-ui/browser";
import { createPoiTracking } from "@foss-earth/engine/layers";
import { createLayerRegistry } from "@foss-earth/engine/layers";
import { MAX_PITCH_DEG } from "@foss-earth/engine";
import { ecefToGeodetic, RAD_TO_DEG } from "@foss-earth/engine";
import { createStatusHud, type CameraAltitude, type StatusHudHandle } from "@foss-earth/toolbar/browser";
import { surfaceHeightDatum } from "@foss-earth/engine";
import {
  PERFORMANCE_METRIC_DEFINITIONS, MAP_SOURCE_HUD_LAYOUT_ID, MAP_SOURCE_JOIN_ID, TOOLBAR_ACTIVITY_OUTLINE_ID, TOOLBAR_BOTTOM_CLEARANCE_ID, hudBarEndPlace, type PerformanceMetricId,
} from "@foss-earth/toolbar";
import { createNorthButton, type NorthButtonHandle } from "@foss-earth/toolbar/browser";
import { createHelpModal, type HelpModalHandle } from "@foss-earth/toolbar/browser";
import { HUD_BUTTON_IDS, hudButtonParameterId, type HudButtonId } from "@foss-earth/toolbar";
import type { PanelSection } from "@g-ai/tabs-ui/react";
import type { WindowOverlayHandle } from "../shell/WindowOverlay";
import { createLayersPanel, createMapSourcePanel, createOceanPanel, createOverviewMap, createRetiredSourceDialog, displayedBasemapName } from "@foss-earth/engine/panels";
import { createMapDetailController, type MapDetailController } from "@foss-earth/engine/settings";
import { connectMapDetailRuntime } from "@foss-earth/engine/settings";
import { createRendererPanel, getRendererLabel } from "@foss-earth/renderer/panel";
import { reportRendererStart } from "./rendererAdviceLog";
import { markBoot, markBootOnFrame, markBootSettled } from "./bootMarks";
import { defineLazyFeature, setLazyFeatureLog, startIdlePrefetch, watchTabIntent } from "./lazyFeature";
import { createEarthPanel, createSkyPanel } from "@foss-earth/sky/panels";
import { createDateTimePanel } from "@foss-earth/sky/panels";
import { createFrameBudgetPanel } from "@foss-earth/renderer/panel";
import { FRAME_PROFILING_IDS, frameProfilingParameters } from "@foss-earth/renderer/settings";
import { COMPASS_SCALE_SETTING_IDS, createOrbitCompass, orbitCompassScaleFromSettings, type OrbitCompassHandle } from "@foss-earth/engine/compass";
import { createHemisphereCulling } from "@foss-earth/engine/visualization";
import { createPerformanceMetrics, type PerformanceSnapshot } from "@foss-earth/renderer/diagnostics";
import { createAnchorHeightResolver } from "@foss-earth/engine/babylon";
import { createPoiSpriteSizeTuner } from "@foss-earth/engine/visualization-tuners";
import { createCompassScaleTuner } from "@foss-earth/engine/visualization-tuners";
import { createInputModeHud, type InputModeHudHandle } from "@foss-earth/engine/panels";
import { createNavigationAnchorPinSection } from "@foss-earth/engine/panels";
import { loadInputSensitivityPreference } from "@foss-earth/engine/settings";
import {
  createGlobeGamepadAdapter,
  createStandardGlobeProfile,
  STANDARD_GLOBE_PROFILE_NAME,
  withStickDeadzone,
} from "@foss-earth/engine/gamepad";
import { createHudBar } from "@foss-earth/toolbar/browser";
import { fitHudBar, type HudBarFitItem } from "@foss-earth/toolbar/browser";
import { attachFullscreenButton, browserFullscreenPort } from "@foss-earth/toolbar/browser";
import { createBrowserPositionSeaLevelPort } from "./positionSeaLevel";
import { createSceneHud, attachMapDownloadSpeed, setMapSourceLabel, attachTileStreamingActivity } from "@foss-earth/toolbar/browser";
import type { ViewerTabs as SphereTabs } from "@foss-earth/sphere-image/panels";
import { connectSceneLog } from "@foss-earth/scenes/browser";
import type { SceneController, SceneExample } from "@foss-earth/scenes/browser";
import { SCENE_EXAMPLES } from "../scenes/examples";
import { MIB, type ImageSessionBroker, type MediaStore } from "@foss-earth/images";
import { createRectangleSurfaceRenderer, type RectangleSurfaceDraw } from "@foss-earth/sphere-image/babylon";
import { isSafariGestureSupported, type TerrainDecodeWorkers } from "@foss-earth/engine/browser";
import { observeSurfaceGeometry } from "@g-ai/tabs-ui/browser";
import { createGlobePhotos, type GlobePhotos } from "./addImage/globePhotos";
import { IMAGES_TAB, type ImageTabId } from "../imageTabs/imageDocuments";
import { createRectangleImageSourceLoader } from "../imageTabs/imageSources";
import { createImageSurfaceHost, type ImageSurfaceHost } from "../imageTabs/imageSurfaceHost";
import { textureReadiness } from "./textureReadiness";
import { randomId } from "./randomId";
import { createEarthSceneHost } from "./sceneHost";
import { createLiveShare } from "../share";
import { createCameraRecorder, RECORD_TAB_ID, type RecorderHudStatus } from "../record";
import { createGmocHost, GMOC_TAB_ID } from "../gmoc";
import { createHeadsetPanel } from "./immersive/headsetPanel";
import type { CameraPanelHandle } from "./cameraPanel";
import type { HeadsetSession } from "./immersive/headsetSession";
import { attemptEarthCleanup } from "./nativeResources";
import { attachShellWorldViewport } from "./worldViewport";
import { bindEarthTheme } from "../theme/theme";
import { effectiveOrbRadius, type SphereRenderer } from "@foss-earth/sphere-image/babylon";
import * as sphereMath from "@foss-earth/sphere-image";
import type { SettledPublishedImageViewer } from "@foss-earth/sphere-image";
import type { PoiSpriteSizeParams } from "@foss-earth/engine/visualization-tuners";
import type { OrbitCompassScaleParams } from "@foss-earth/engine/compass";

declare global {
  interface Window {
    /** Test only, with `?panoramaTest=1`: what scripts/validation/panorama-campus.mjs drives and reads. */
    __fossEarthPanoramaTest?: {
      runtime: BabylonRuntime;
      scenes: SceneController;
      readonly renderer: SphereRenderer | null;
      /** The app's settings: the check resets automatic map detail before it times frames. */
      settings: ReturnType<typeof getAppSettings>;
      /** The CPU reference the check holds the GPU's output against. */
      math: typeof sphereMath & { effectiveOrbRadius: typeof effectiveOrbRadius };
      /** The images kept between visits: scripts/validation/scene-revisit.mjs reads and clears them. */
      media: MediaStore;
      /** The visit's trail and report: scripts/validation/diagnostics.mjs reads them. */
      diagnostics: AppDiagnostics;
      /** Whether this page is the published one: scripts/validation/published-version.mjs reads it. */
      publishedVersion: PublishedVersionWatch;
      /** The Component execution tab's report: what each converted core was asked to run and ran. */
      wasmCores?: () => WasmCoreReport[];
      /** The VR headset session: scripts/validation/headset-emulator.mjs reads it. */
      headset: HeadsetSession;
      /** Image tabs, for the browser checks of docs/proposals/shared-image-viewer-implementation.md §11. */
      images: { host: ImageSurfaceHost; photos: GlobePhotos; broker: ImageSessionBroker; readonly overlay: WindowOverlayHandle<"dev" | ImageTabId | HostTabId> | null;
        /** What the image surface draws this frame: its framebuffer rectangle, camera and wipe. */
        draw(): RectangleSurfaceDraw | null };
      /** Elevation decode workers and tiles decoded on the page: the perf bench reads them. Null without workers. */
      terrainDecode(): ReturnType<TerrainDecodeWorkers["stats"]> | null;
    };
  }
}

export interface GlobeAppHandle extends GlobeHandle {
  runtime: BabylonRuntime;
  /** Draws or hides the blue device-position dot and its accuracy disc. */
  showDeviceLocation(fix: DeviceLocationFix | null): void;
  inputModeHud: InputModeHudHandle | null;
  /** Shows the host's Controls tab, where the controller bindings live. */
  openControllerBindings(): void;
  /** The globe's input and controller settings, for the host's Controls tab. */
  controlsSections: readonly PanelSection[];
  /** Toolbar, position and log, for the host's UI tab. Theme, text and window controls are interfaceLead. */
  interfaceSections: readonly PanelSection[];
  /** Theme, text and window controls, above the UI tab's sections. */
  interfaceLead: HTMLElement;
  /** Place-lookup limits, shown at the bottom of the Location tab. */
  locationSearchSection: PanelSection;
  /** Presets, saved settings, the app's files and diagnostics, for the host's Settings tab. */
  settingsSections: readonly PanelSection[];
  /** The startup WASM selection and what each converted core actually ran, for the host's Component execution tab. */
  wasmSections: readonly PanelSection[];
  /** Which version runs and what it is built from, for the host's About tab. */
  aboutTab: HTMLElement;
  /** The report form's one home, prepared when this tab is first shown. */
  bugReportTab: HTMLElement;
  testFeedbackTab?: HTMLElement;
  testFeedback?: TestFeedbackSession;
  /** Sign in, and the signed-in account's Google 3D Tiles budget. Omitted in embedded hosts. */
  accountTab?: HTMLElement;
  /** Review and clear this site's browser data, keeping API keys by default. */
  browserDataTab: HTMLElement;
  onBugReportShow(): void;
  /** A flat top-down map of the camera, for the host's Map tab. */
  mapTab: HTMLElement;
  /** The basemap and elevation choice, for the host's Basemap tab. */
  basemapTab: HTMLElement;
  layersTab: HTMLElement;
  layerTabs: ReturnType<typeof createLayersPanel>["tabs"];
  oceanTab: HTMLElement;
  /** Corners and an optional height for areas of the earth, for the host's Select area tab. */
  areaTab: HTMLElement;
  /** The areas drawn on the earth and edited in Select area. */
  earthAreas: EarthAreaStore;
  /** The GPU renderer choice, for the host's Renderer tab. */
  rendererTab: HTMLElement;
  /** Exposure and lens controls, for the host's Camera tab. */
  cameraTab: HTMLElement;
  /** Street lights and Earth-surface controls, for the host's Earth tab. */
  earthTab: HTMLElement;
  /** Where the Sun is, the atmosphere, the ground under it and exposure, for the host's Sky tab. */
  skyTab: HTMLElement;
  /** The dials that set the time the Sun is placed for, for the host's Date and time tab. */
  timeTab: HTMLElement;
  /** Scenes to load and their spheres, for the host's Scenes tab. */
  scenesTab: HTMLElement;
  /** Entering a VR headset session, for the host's VR tab. */
  headsetTab: HTMLElement;
  /** The VR headset session: whether one can start, and starting it. */
  headset: HeadsetSession;
  /** The sphere's own tab and 360 image settings, for the window overlay's `sphereTabs`. */
  sphereTabs: SphereTabs;
  /** Image tabs: their documents, surface and window contents, for the window overlay. */
  imageTabs: ImageSurfaceHost;
  photos: GlobePhotos;
  /** The mounted scene, if any, and loading another. */
  scenes: SceneController;
  /** Existing configured key, read only when the person opens Google's panorama viewer. */
  googleMapsApiKey?(): string | null;
  /** Host content is rendered by the same native window tabs as the application's own UI. */
  hostTabs?: readonly GlobeAppHostTab[];
  /** Optional reactive source of dynamic host tabs added, updated, or removed at runtime. */
  dynamicHostTabs?: HostTabsSource;
  readonly devTab: EarthDevTab | null;
  whenDevSettled(): Promise<void>;
  onTabVisibility(tabId: string, visible: boolean): void;
}

export interface GlobeAppWorkspaceHost {
  /** A pre-mounted workspace keeps this controller alive when 3D detaches. */
  readonly theme?: ReturnType<typeof bindEarthTheme>;
  readonly shellElement: HTMLElement;
  readonly canvasElement: HTMLCanvasElement;
  readonly overlayRoot: HTMLElement;
  readonly log: GameLog;
  readonly overlayApiRef: { current: WindowOverlayHandle<"dev" | ImageTabId | HostTabId> | null };
  readonly hostTabs?: readonly GlobeAppHostTab[];
  readonly dynamicHostTabs?: HostTabsSource;
}

export interface GlobeAppOptions {
  /** The host owns these optional rows at the top of Map Layers. */
  hostLayerRows?: HTMLElement;
  /** Visible app name shown in agent approval prompts (defaults to "FOSS Earth"). */
  appName?: string;
  /**
   * Embedded host mode: leave host authentication, URLs/history, service workers,
   * page auto-reload and standalone query parameters alone.
   */
  embedded?: boolean;
  /** Pre-mounted workspace shell (`mountGlobeWorkspace`) to attach into without remounting tabs. */
  workspace?: GlobeAppWorkspaceHost;
  /** Additional native window tabs. IDs use host: to keep built-in and image tabs independent. */
  hostTabs?: readonly GlobeAppHostTab[];
  /** Optional reactive source of dynamic host tabs added, updated, or removed at runtime. */
  dynamicHostTabs?: HostTabsSource;
  /** Explicit extra observations available to custom test links. */
  testProviders?: Readonly<Record<string, TestProvider>>;
  /** Download full diagnostics and open an issue draft in this GitHub repository. */
  issueReporter?: IssueReporterConfig;
  googleApiKey?: string | null;
  /** Host-owned credential provider for Google 3D Tiles (never stored in settings or URLs). */
  googleCredential?: GoogleTilesKeyProvider;
  baseMap?: string | RasterBaseMapSource | null;
  preferGoogleTiles?: boolean;
  getSurfaceHeightMeters?: (latDeg: number, lonDeg: number) => number | null;
  terrainSource?: string | TerrainSource | null;
  /** Optional base URL for static `foss-earth/ocean-data` coastline & bathymetry supertiles. */
  oceanDataBaseUrl?: string;
  /** @deprecated Ignored: terrain detail is `map.detail.terrain.*`, adjusted by `map.auto.*`. */
  rasterQuality?: unknown;
  onPoiSpriteSizeChange?: (params: PoiSpriteSizeParams) => void;
  onCompassScaleChange?: (params: OrbitCompassScaleParams) => void;
  /** A detail controller the host configured; the app creates one otherwise. */
  mapDetail?: MapDetailController;
  /**
   * The scenes this app offers: listed in Scenes → Content, and the only ones
   * `?scene=<id>` opens. Their URLs resolve against the app's base URL.
   * Default: FOSS Earth's example scenes.
   */
  scenes?: readonly SceneExample[];
  /** The id of one of `scenes` to open at start, when the address names none with `?scene=`. */
  initialScene?: string;
  /** Filename prefix for photograph-placement exports. The default is `foss-earth-poses`. */
  poseExportPrefix?: string;
  /** Filename prefix for indoor and outdoor layer exports. The default is `foss-earth-layers`. */
  layerExportPrefix?: string;
  /** Filename prefix for image-link exports. The default is `foss-earth-links`. */
  linkExportPrefix?: string;
  /** Host-owned observations mounted only through the optional shared Dev tab. */
  devContributions?: readonly EarthDevContribution[];
  /**
   * The host's tab overlay, filled once it mounts. The toolbar buttons toggle
   * its tabs: \u2699 Settings, input method Controls, the position Location,
   * and the renderer and map chips their own tabs.
   */
  overlayApiRef?: { current: WindowOverlayHandle<"dev" | ImageTabId | HostTabId> | null };
}

/** Pixel offset from the projected orb centre to the top-right exit button. */
const POI_EXIT_BTN_OFFSET_PX = 22;
/** The Controls tab's controller bindings editor, fetched when the pointer reaches the tab. */
const gamepadEditorFeature = defineLazyFeature({
  id: "gamepad-editor",
  label: "the controller bindings editor",
  prefetch: "intent",
  tabs: ["controls"],
  load: () => import("@felipegalind0/gamepad-tools/ui"),
});
/** Live sharing (src/share), fetched when the pointer reaches the Share tab or a share's link opens the page. */
const liveShareFeature = defineLazyFeature({
  id: "live-share",
  label: "live sharing",
  prefetch: "intent",
  tabs: ["host:share"],
  load: () => import("../share/feature"),
});
/** Camera recording, playback, and frame/video capture (src/record), fetched when the pointer reaches the Record tab. */
const cameraRecorderFeature = defineLazyFeature({
  id: "camera-recorder",
  label: "camera recording",
  prefetch: "intent",
  tabs: ["host:record"],
  load: () => import("../record/feature"),
});
/** Multi-depth 3D GMOC / AMOC ocean currents (@foss-earth/gmoc), fetched strictly on demand when the GMOC tab opens or gmoc.enabled=1. */
const gmocFeature = defineLazyFeature({
  id: "gmoc",
  label: "GMOC ocean currents",
  prefetch: "intent",
  tabs: [GMOC_TAB_ID],
  load: () => import("../gmoc/feature"),
});
/** The site's GitHub repository, whose latest deploy About names. */

export { getAppIdentity, getLoadedBundleName } from "./appIdentity";

function readVisiblePerformanceMetrics(): Set<PerformanceMetricId> {
  return new Set(PERFORMANCE_METRIC_DEFINITIONS
    .filter((metric) => readHudPreference(`interface.performanceHud.${metric.id}`).wanted)
    .map((metric) => metric.id));
}

function readHudPreference(id: string): { wanted: boolean; pinned: boolean } {
  const mode = getAppSettings().get(id);
  return { wanted: mode === "on" || mode === "auto", pinned: mode === "on" };
}

/**
 * Dev-only test source pointed at the retired USGS Imagery Topo service so
 * local testing can exercise real HTTP 404 tiles + ArcGIS sentinel probing
 * without re-adding the retired service to the public catalog.
 */
const DEV_RETIRED_USGS_IMAGERY_TOPO_SOURCE: RasterBaseMapSource = {
  id: "usgs-imagery-topo",
  label: "USGS Imagery Topo (retired test)",
  provider: "U.S. Geological Survey",
  protocol: "arcgis-tile",
  urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer/tile/{z}/{y}/{x}",
  attribution: "Imagery courtesy of the U.S. Geological Survey",
  attributionUrl: "https://apps.nationalmap.gov/services/",
  kind: "cartographic",
  version: "retired-test-1",
  minZoom: 0,
  maxZoom: 16,
  oceanColor: [0.06, 0.13, 0.24],
};

function resolveDevRetiredTestBaseMap(): RasterBaseMapSource | null {
  if (!import.meta.env.DEV || typeof window === "undefined") return null;
  const requested = new URLSearchParams(window.location.search).get("testRetiredSource")?.trim().toLowerCase();
  if (requested === "usgs-imagery-topo" || requested === "1" || requested === "true") {
    return DEV_RETIRED_USGS_IMAGERY_TOPO_SOURCE;
  }
  return null;
}

function getFallbackNoticeMessage(status: BabylonRuntime["status"], embedded = false): string {
  if (status.lastError?.includes("paused until the budget") || status.lastError?.includes("Sign in again")) {
    return status.lastError;
  }
  if (!status.googleApiKeyProvided) {
    if (embedded) return status.lastError || "Flat maps are showing.";
    return "Flat maps are showing. Sign in from Account to use Google Photorealistic 3D Tiles, or append ?gkey=YOUR_GOOGLE_MAPS_API_KEY.";
  }

  if (status.lastError) {
    return embedded
      ? status.lastError
      : `Fallback mode active because Google 3D tiles failed: ${status.lastError} Verify the key is valid, the Maps Tiles API is enabled, and localhost is allowed in key restrictions.`;
  }

  return "Fallback mode active.";
}

function getGoogleWarningMessage(status: BabylonRuntime["status"]): string {
  if (status.lastError) {
    return `Google tiles reported an error: ${status.lastError}`;
  }

  return "Google mode is active, but tiles may still be loading.";
}

function getRasterWarningMessage(status: BabylonRuntime["status"]): string {
  const source = status.rasterBaseMap;
  if (status.lastError) {
    return `${source?.label ?? "Raster basemap"} is active, but some tiles failed to load: ${status.lastError}`;
  }

  return `${source?.label ?? "Raster basemap"} is active. Attribution: ${source?.attribution ?? "see provider terms"}.`;
}

/** A single-color bug, so the toolbar mark does not carry the emoji's palette. */
function createBugIcon(document: Document): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  for (const d of [
    "M8 2.5 9.8 4.3",
    "M14.2 4.3 16 2.5",
    "M9 7.2V6a3 3 0 0 1 6 0v1.2",
    "M12 20.5c-3.3 0-6-2.6-6-5.8v-3.2A3.5 3.5 0 0 1 9.5 8h5A3.5 3.5 0 0 1 18 11.5v3.2c0 3.2-2.7 5.8-6 5.8Z",
    "M12 20.5V11",
    "M6.6 9.2C4.8 9 3.2 7.4 3.2 5.4",
    "M6 13.2H2.2",
    "M3.4 20.8c0-2 1.6-3.7 3.6-3.8",
    "M17.4 9.2c1.8-.2 3.4-1.8 3.4-3.8",
    "M18 13.2h3.8",
    "M17 17c2 .1 3.6 1.8 3.6 3.8",
  ]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.8");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
  }
  return svg;
}

export async function createGlobeApp(
  rootElement: HTMLElement,
  options: GlobeAppOptions = {},
): Promise<GlobeAppHandle> {
  const embedded = Boolean(options.embedded);
  const workspaceHost = options.workspace ?? null;
  const overlayApiRef = options.overlayApiRef ?? workspaceHost?.overlayApiRef;
  if (embedded) configureAppSettings({ embedded: true });
  const hostTabs = [...validateHostTabs(options.hostTabs ?? workspaceHost?.hostTabs, rootElement, workspaceHost?.overlayRoot)];
  const dynamicHostTabs = validateHostTabsSource(options.dynamicHostTabs ?? workspaceHost?.dynamicHostTabs);
  if (dynamicHostTabs) {
    validateDynamicHostTabs(dynamicHostTabs.getSnapshot(), hostTabs, rootElement, workspaceHost?.overlayRoot);
  }
  // Every module of the startup graph has been fetched and run by now.
  markBoot("boot:modules");
  bootStep("modules", "Starting the app", 0);
  const insertedChrome: Element[] = [];
  const cleanup: (() => void)[] = [() => {
    if (workspaceHost) {
      for (const node of insertedChrome) node.remove();
      insertedChrome.length = 0;
    } else {
      rootElement.replaceChildren();
    }
  }];
  let disposed = false;
  const disposeApp = () => {
    if (disposed) return;
    disposed = true;
    attemptEarthCleanup([...cleanup].reverse(), "Earth application cleanup failed.");
  };
  try {
  const chromeMarkup = `
      <div id="hudBarRoot"></div>

      <div id="helpModal" class="modal-overlay" hidden aria-modal="true" role="dialog"
        aria-labelledby="helpModalTitle">
        <div class="modal-card">
          <h2 id="helpModalTitle" class="modal-title">Controls</h2>
          <div class="help-axes">
            <div class="help-axis">
              <div class="help-axis-title">Pan</div>
              <div class="help-axis-triggers">
                <span class="help-trigger">Left drag</span>
                <span class="help-trigger">2-finger swipe</span>
                <span class="help-trigger">1-finger <small>(mobile)</small></span>
                <span class="help-trigger">Left stick <small>(controller)</small></span>
              </div>
              <div class="help-axis-note">Changes Lat\u202F/\u202FLon</div>
            </div>
            <div class="help-axis">
              <div class="help-axis-title">Orbit</div>
              <div class="help-axis-triggers">
                <span class="help-trigger">Right drag</span>
                <span class="help-trigger">\u21E7\u202F+\u202F2-finger swipe</span>
                <span class="help-trigger">2-finger <small>(mobile)</small></span>
                <span class="help-trigger">Right stick <small>(controller)</small></span>
              </div>
              <div class="help-axis-note">Changes Heading\u202F/\u202FPitch</div>
            </div>
          </div>
          <p class="help-zoom">Zoom \u2014 +\u2009/\u2009\u2212\u00B7Scroll wheel\u00B7Pinch\u00B7Triggers <small>(controller)</small></p>
          <p class="help-zoom">Right drag and two-finger drag tilt around the compass. Wheel and pinch zoom toward the ground under the pointer or fingers, or toward the compass when Zoom center is View center, in Controls \u2192 Orbit.</p>
          <p class="help-zoom">Controller \u2014 top face button resets north-up\u00B7Change bindings in Controls \u2192 Controller</p>
          <button id="helpModalDismiss" class="modal-dismiss" type="button">Got it</button>
        </div>
      </div>

      <div id="settingsSectionsHolder" hidden>
        <div id="controlsInputMethodSection" class="settings-section-content"></div>
        <div id="controlsControllerSection" class="settings-section-content"></div>
      </div>

      <button id="poiExitBtn" class="poi-exit-btn" hidden
        type="button" aria-label="Exit point of interest view">&#x2715;</button>

      <div id="extraPanelsGrid" class="extra-panels-grid"></div>
  `;
  if (workspaceHost) {
    const template = document.createElement("template");
    template.innerHTML = chromeMarkup;
    for (const child of [...template.content.children]) {
      insertedChrome.push(child);
      workspaceHost.shellElement.insertBefore(child, workspaceHost.overlayRoot);
    }
  } else {
    rootElement.innerHTML = `
    <div class="globe-shell">
      <canvas id="globeCanvas" class="globe-canvas" aria-label="3D globe canvas"></canvas>
      ${chromeMarkup}
    </div>
  `;
  }

  const hudBarRoot = rootElement.querySelector<HTMLElement>("#hudBarRoot");
  if (!hudBarRoot) {
    throw new Error("Expected to find the HUD bar root.");
  }
  const hudBar = createHudBar(hudBarRoot, {
    document,
    observeHeight(element, changed) { const observer = new ResizeObserver(changed); observer.observe(element); return () => observer.disconnect(); },
    ariaLabel: "Map indicators",
    items: [
      {
        kind: "button",
        id: "northButton",
        title: "Reset to north-up",
        ariaLabel: "Reset camera to north-up",
        className: "north-button",
        content: () => {
          const template = document.createElement("template");
          template.innerHTML = `<svg id="northButtonSvg" viewBox="0 0 36 36" width="26" height="26" aria-hidden="true"><polygon points="18,5 14,14 22,14" fill="#ef4444"></polygon><text x="18" y="27" text-anchor="middle" fill="currentColor" font-family="system-ui,-apple-system,sans-serif" font-weight="700" font-size="13">N</text></svg>`;
          return template.content.firstElementChild ?? document.createElement("span");
        },
      },
      { kind: "button", id: "helpButton", title: "Controls help", ariaLabel: "Controls help", text: "?" },
      { kind: "slot", id: "perfMetricsPill", className: "hud-chip-group perf-chip-group", ariaLabel: "Performance metrics" },
      { kind: "button", id: "rendererModePill", title: "GPU renderer API. Click to show or hide the Renderer tab.", ariaLabel: "GPU renderer API", appearance: "chip", className: "hud-chip-button hud-chip--gpu", text: "GPU" },
      {
        kind: "button",
        id: "themeButton",
        title: "Toggle theme",
        ariaLabel: "Toggle theme",
        className: "theme-button",
        content: () => {
          const icon = document.createElement("span");
          icon.className = "theme-button-icon";
          icon.setAttribute("aria-hidden", "true");
          icon.textContent = "☾";
          return icon;
        },
      },
      { kind: "button", id: "settingsButton", title: "Settings", ariaLabel: "Settings", className: "settings-button", text: "⚙" },
      { kind: "button", id: "bugReportButton", title: "Show or close the Bug report tab", ariaLabel: "Bug report", className: "bug-report-button", content: () => createBugIcon(document) },
      { kind: "button", id: "fullscreenButton", title: "Enter fullscreen", ariaLabel: "Enter fullscreen", text: "⛶" },
      { kind: "button", id: "hudStatus", appearance: "chip", className: "hud-chip-button hud-status-text", ariaLive: "polite", ariaLabel: "Position readout", title: "Latitude and longitude of the point looked at, the camera's altitude, heading, pitch and zoom distance. Click to show or hide the Location tab." },
      { kind: "slot", id: "mapSourceSlot", className: "hud-bar-end map-source-hud-slot" },
    ],
  });

  const canvas = workspaceHost?.canvasElement ?? rootElement.querySelector<HTMLCanvasElement>("#globeCanvas");
  cleanup.push(() => hudBar.destroy());
  if (!canvas) {
    throw new Error('Expected to find a canvas element with id "globeCanvas".');
  }

  const rendererModePill = rootElement.querySelector<HTMLButtonElement>("#rendererModePill");
  const perfMetricsPill = rootElement.querySelector<HTMLElement>("#perfMetricsPill");

  // One registry for the page: the map source, renderer and every other
  // parameter below are read from it and follow it.
  const settings = getAppSettings();
  const applyBottomClearance = (): void => {
    if (settings.get(TOOLBAR_BOTTOM_CLEARANCE_ID) === true) document.documentElement.dataset.hudHomeClearance = "true";
    else delete document.documentElement.dataset.hudHomeClearance;
  };
  applyBottomClearance();
  // A still outline spares the page restyling and repainting the busy chips every frame.
  const applyActivityOutline = (): void => {
    if (settings.get(TOOLBAR_ACTIVITY_OUTLINE_ID) === "still") document.documentElement.dataset.hudActivity = "still";
    else delete document.documentElement.dataset.hudActivity;
  };
  applyActivityOutline();
  cleanup.push(() => {
    delete document.documentElement.dataset.hudHomeClearance;
    delete document.documentElement.dataset.hudActivity;
  });
  if (!settings.has(FRAME_PROFILING_IDS.enabled)) settings.register(frameProfilingParameters({ tab: "renderer", section: "performance" }));
  const ui = createEarthUiHost(settings, document);
  cleanup.push(() => ui.dispose());
  const theme = workspaceHost?.theme ?? bindEarthTheme(settings, document);
  if (!workspaceHost?.theme) cleanup.push(() => theme.dispose());
  const { getTheme, setTheme, onThemeChange, toggleTheme } = theme;
  const copy = createBrowserClipboard(document, navigator);
  let log: GameLog;
  if (workspaceHost) {
    log = workspaceHost.log;
  } else {
    const logElement = document.createElement("div");
    logElement.id = "app-log";
    document.body.append(logElement);
    cleanup.push(() => logElement.remove());
    log = createGameLog(settings, browserGameLogPorts(logElement, window, {
      onSize: detail => window.dispatchEvent(new CustomEvent(GAME_LOG_SIZE_EVENT, { detail })),
      isCentered: () => document.documentElement.dataset.dockLayout === "dual",
      resizesWidth: () => document.documentElement.dataset.dockLayout !== "stacked",
      isRightAligned: () => document.documentElement.dataset.dockLayout === "single" && document.documentElement.dataset.dockSide === "left",
    }));
    // Every line of the log is a step of the visit's trail, which Settings → Diagnostics copies as a report.
    cleanup.push(() => log.destroy());
  }
  const diagnostics = startAppDiagnostics({
    log,
    settings,
    identity: getAppIdentity(),
  });
  const gameLog = diagnostics.log;
  cleanup.push(() => diagnostics.destroy());
  // The log's history starts with the boot terminal's lines.
  if (!embedded) attachBootLog(gameLog);
  const showFeatureSizes = !embedded && wantsDev(window.location.search);
  setLazyFeatureLog((text, tone = "info") => {
    if (tone === "error" || showFeatureSizes) gameLog.print({ text, tone });
  });
  cleanup.push(() => setLazyFeatureLog(null));
  // Asked while the renderer starts: a browser may have opened its own copy of an older page, which then reloads before it has shown anything.
  const publishedVersion = embedded ? null : watchPublishedVersion({ settings, log: gameLog });
  if (publishedVersion) {
    cleanup.push(() => publishedVersion.dispose());
    diagnostics.addState(() => `Published: ${describePublishedVersion(publishedVersion.state(), publishedVersion.now())}`);
  }
  let lastLoggedStatus: string | null = null;
  const statusLines = new Map<string, GameLogLine>();
  /** The map's trouble now, or null for none: a line stays only while its trouble does. */
  const logStatus = (text: string | null, tone: GameLogTone = "warning"): void => {
    if (text === lastLoggedStatus) return;
    lastLoggedStatus = text;
    // The same trouble with another tile's address is the same line with its latest wording, not a line for every tile.
    const kind = text === null ? null : `${tone} ${stepKind(text)}`;
    for (const [other, line] of statusLines) {
      if (other === kind) continue;
      line.remove();
      statusLines.delete(other);
    }
    if (text === null || kind === null) return;
    const line = statusLines.get(kind);
    if (line) line.update({ text, tone });
    else statusLines.set(kind, gameLog.print({ text, tone }));
  };

  let onMapStatus: ((status: BabylonRuntime["status"]) => void) | null = null;
  const applyRuntimeStatus = (status: BabylonRuntime["status"]): void => {
    onMapStatus?.(status);
    // With a 2D basemap, the runtime starts in fallback mode only until that map is up.
    if (status.mode === "fallback" && (!status.rasterBaseMap || status.lastError)) logStatus(getFallbackNoticeMessage(status, embedded));
    else if (status.mode === "raster-basemap" && status.googleFallbackReason) {
      logStatus(`Showing ${displayedBasemapName(status)} instead of Google 3D Tiles. ${status.googleFallbackReason}`);
    } else if (status.mode === "raster-basemap" && status.lastError) logStatus(getRasterWarningMessage(status));
    else if (status.mode !== "raster-basemap" && status.lastError) logStatus(getGoogleWarningMessage(status));
    else logStatus(null);
  };

  const account = embedded ? null : await openAccountSession(rootElement.ownerDocument);
  if (account) cleanup.push(() => account.destroy());
  const providerCredential = options.googleCredential?.kind === "provider" ? options.googleCredential : null;
  const explicitGoogleKey = providerCredential ? false : Boolean(options.googleApiKey?.trim()) || Boolean(account?.visitLocked);
  if (!providerCredential && !explicitGoogleKey && account?.hosted) {
    settings.setHostDefault("map.source.basemap", "google", "the signed-in account includes Google 3D Tiles");
  }
  const mapConfig = resolveMapRuntimeConfig({
    googleApiKey: explicitGoogleKey ? options.googleApiKey : null,
    googleCredential: options.googleCredential,
    ignoreSavedGoogleKey: Boolean(providerCredential) || (!explicitGoogleKey && Boolean(account?.hosted)),
    baseMap: options.baseMap,
    preferGoogleTiles: options.preferGoogleTiles,
    terrainSource: options.terrainSource,
    settings,
  });

  let prepareSceneFrame: ((frame: GlobeFramePreparation) => void) | null = null;
  const browserPolicy = createEarthBrowserPolicy(settings);
  const devRetiredTestBaseMap = embedded ? null : resolveDevRetiredTestBaseMap();
  const browser = await createEarthBrowserRuntime(canvas, {
    ...browserPolicy,
    onFrameError: diagnostics.frameFailed,
    framePreparation: { prepare: frame => prepareSceneFrame?.(frame) },
    googleApiKey: mapConfig.googleApiKey,
    googleCredential: options.googleCredential ?? (explicitGoogleKey ? null : account?.hosted ?? null),
    preferGoogleTiles: devRetiredTestBaseMap ? false : mapConfig.preferGoogleTiles,
    rasterBaseMap: devRetiredTestBaseMap ?? mapConfig.rasterBaseMap,
    terrainSource: mapConfig.terrainSource,
    oceanDataBaseUrl: options.oceanDataBaseUrl,
    rasterImagery: mapConfig.rasterImagery,
    getSurfaceHeightMeters: options.getSurfaceHeightMeters,
    onStatusChange: applyRuntimeStatus,
    settings,
  });
  const runtime = browser.runtime;
  cleanup.push(() => runtime.destroy());
  // The canvas fills the shell; the world is drawn where the overlay leaves it.
  cleanup.push(attachShellWorldViewport(canvas, document.documentElement, runtime.requestRender));
  const worldOcclusion = attachWorldOcclusion(runtime.scene, canvas);
  cleanup.push(() => worldOcclusion.dispose());
  const afterFrameUi = runtime.scene.onAfterRenderObservable.add(ui.emit);
  cleanup.push(() => { runtime.scene.onAfterRenderObservable.remove(afterFrameUi); });
  const offResourceUi = browser.broker.pools.subscribeAvailable(ui.emit);
  cleanup.push(offResourceUi);
  diagnostics.attachRuntime(runtime);
  const compassHeightOffset = (): number => {
    const value = settings.get("visualization.compass.heightOffset");
    return typeof value === "number" ? value : 0;
  };
  const layerContext: GlobeLayerContext = {
    scene: runtime.scene,
    engine: runtime.engine,
  };
  const poiTracking = createPoiTracking(runtime.scene, () => runtime.geospatialCamera, {
    dragThresholdPx: () => settings.get<number>("input.mouse.dragThreshold"),
    // Tracking eases the view onto a point at the pace a glide slows by, drawing each frame until it is there.
    entryKeepPerFrame: () => runtime.getCameraHandling().glideKeepPerFrame,
    requestRender: () => runtime.requestRender(),
  });
  cleanup.push(() => poiTracking.destroy());
  const culling = createHemisphereCulling(() => runtime.geospatialCamera?.globalPosition ?? null);
  cleanup.push(() => culling.destroy());
  const resolveSurfaceHeightMeters = (latDeg: number, lonDeg: number): number | null => (
    options.getSurfaceHeightMeters?.(latDeg, lonDeg) ?? runtime.surface?.sample(latDeg, lonDeg)?.heightMeters ?? null
  );
  // The compass follows the ground as the orbit target does: `camera.surfaceFollowSpeed` and `camera.surfaceRetry`.
  const anchorTuning = () => ({
    maxVerticalSpeedMetersPerSecond: settings.get<number>("camera.surfaceFollowSpeed"),
    providerMissRetryMs: settings.get<number>("camera.surfaceRetry"),
  });
  const anchorHeights = createAnchorHeightResolver({
    nowMs: browser.clock.nowMs,
    provider: resolveSurfaceHeightMeters,
    cacheProviderSamples: false,
    surfaceRevision: () => runtime.surface?.revision?.() ?? 0,
    heightOffsetMeters: compassHeightOffset(),
    ...anchorTuning(),
  });
  // Null where no ground is loaded yet: the runtime puts the orbit target on the ground once it is.
  runtime.configureOrbitTargetHeight({
    resolveSurfaceHeightMeters: anchorHeights.knownHeight,
    initialOffsetMeters: compassHeightOffset(),
  });
  const registry = createLayerRegistry(layerContext, poiTracking, culling, anchorHeights);
  cleanup.push(() => registry.destroy());
  // Layer add/remove mutates scene contents (meshes, sprites); wrap so the
  // change becomes visible on the next animation frame in render-on-demand mode.
  const addLayer: typeof registry.addLayer = (layer) => {
    registry.addLayer(layer);
    runtime.requestRender();
  };
  const removeLayer: typeof registry.removeLayer = (layerId) => {
    registry.removeLayer(layerId);
    runtime.requestRender();
  };
  const orbitCompass: OrbitCompassHandle = createOrbitCompass(runtime.scene, { device: browser.native.canvasDevice, requestRender: () => runtime.requestRender() });
  cleanup.push(() => orbitCompass.destroy());
  let deviceLocationMarker: DeviceLocationMarker | null = null;
  const showDeviceLocation = (fix: DeviceLocationFix | null): void => {
    if (!fix) { deviceLocationMarker?.show(null); return; }
    deviceLocationMarker ??= createSceneDeviceLocationMarker(runtime, browser.native.canvasDevice);
    deviceLocationMarker.show(fix);
  };
  cleanup.push(() => { deviceLocationMarker?.destroy(); deviceLocationMarker = null; });
  const performanceMetrics = createPerformanceMetrics({
    now: () => performance.now(), memoryBytes: () => { const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory; return memory?.usedJSHeapSize ?? null; },
    engine: runtime.engine,
    scene: runtime.scene,
    getTileMetrics: () => runtime.getTileMetrics(),
    getCullingStats: () => culling.getStats(),
  });

  if (rendererModePill) {
    const rendererLabel = getRendererLabel(runtime.renderer.mode);
    const forceFailed =
      runtime.renderer.requested !== "auto" && runtime.renderer.requested !== runtime.renderer.mode;
    rendererModePill.textContent = forceFailed ? `${rendererLabel}*` : rendererLabel;
  }
  // A start on WebGL says why in the log, where a visitor on a phone sees it, not only in the Renderer tab,
  // with how to get WebGPU where it can be had (docs/proposals/startup-loading.md, section 3).
  const rendererStorage = { getItem: (key: string) => window.localStorage.getItem(key), setItem: (key: string, value: string) => window.localStorage.setItem(key, value), removeItem: (key: string) => window.localStorage.removeItem(key) };
  const rendererAdvice = reportRendererStart(gameLog, runtime.renderer, runtime.engine, window, rendererStorage);
  const toggleTab = (tabId: Parameters<WindowOverlayHandle<"dev">["toggleTab"]>[0]): void => {
    overlayApiRef?.current?.toggleTab(tabId);
  };
  // One detail controller: the HUD rail and the Map tab's Detail group both
  // observe it, and it is the only writer of the renderer's detail target.
  const mapDetail: MapDetailController = options.mapDetail ?? createMapDetailController({ settings, deviceHints: () => { const hints = settings.getDeviceContext(); return { hardwareConcurrency: hints.hardwareConcurrency ?? undefined, deviceMemory: hints.deviceMemoryGiB ?? undefined }; } });
  cleanup.push(() => { if (!options.mapDetail) mapDetail.dispose(); });
  const disconnectMapDetail = connectMapDetailRuntime(mapDetail, runtime);
  cleanup.push(disconnectMapDetail);
  const globeShell = rootElement.querySelector<HTMLElement>(".globe-shell") ?? rootElement;
  const retiredSourceDialog = createRetiredSourceDialog(globeShell, {
    document,
    onSwitch: (retired) => {
      const replacementId = retired.replacementId;
      if (!replacementId) return;
      if (retired.kind === "basemap") {
        setMapSourcePreference(replacementId, settings);
        runtime.setMapSource(resolveRasterBaseMapSource(replacementId));
      } else if (retired.kind === "elevation") {
        setTerrainSourcePreference(replacementId, settings);
        runtime.setTerrainSource(resolveTerrainSource(replacementId));
      } else {
        if (settings.has("vector.provider")) settings.set("vector.provider", replacementId);
        runtime.setVectorProvider?.(replacementId);
      }
      gameLog.print({
        text: `Switched ${retired.kind} from ${retired.sourceLabel} to ${retired.replacementLabel ?? replacementId}.`,
        tone: "info",
      });
    },
  });
  cleanup.push(() => retiredSourceDialog.destroy());
  cleanup.push(settings.subscribe((changed) => {
    if (changed.has("map.source.basemap")) {
      const next = settings.get("map.source.basemap");
      if (typeof next === "string" && next !== "google") retiredSourceDialog.clearDismissal("basemap", next);
    }
    if (changed.has("map.source.terrain")) {
      const next = settings.get("map.source.terrain");
      if (typeof next === "string") retiredSourceDialog.clearDismissal("elevation", next);
    }
    if (changed.has("vector.provider") || changed.has("map.vector.provider")) {
      const next = settings.has("map.vector.provider") ? settings.get("map.vector.provider") : settings.get("vector.provider");
      if (typeof next === "string") retiredSourceDialog.clearDismissal("vector", next);
    }
  }));
  const mapPanel = createMapSourcePanel({
    document, InputElement: HTMLInputElement, ui: ui.publicUi, refresh: ui.refresh, panelStorage: ui.storage,
    cache: { inspect: browser.cache.inspect, clear: browser.cache.clear, nowMs: () => performance.now(), refreshIntervalMs: () => settings.get<number>("map.cache.inspectInterval"), rowLimit: () => settings.get<number>("map.cache.rowsShown") },
    detailPanel: { createTrack: ui.createTrack, idSuffix: randomId },
    detail: mapDetail,
    rasterSources: RASTER_BASE_MAP_SOURCES,
    terrainSources: TERRAIN_SOURCES,
    settings,
    // The runtime follows map.source.*: saving the choice switches the map.
    onMapSourceChange: (selected) => {
      if (selected !== "google") retiredSourceDialog.clearDismissal("basemap", selected);
      setMapSourcePreference(selected, settings);
    },
    onTerrainSourceChange: (selected) => {
      retiredSourceDialog.clearDismissal("elevation", selected);
      setTerrainSourcePreference(selected, settings);
    },
  });

  // The map source sits at the bar's right end: the basemap's name and credit
  cleanup.push(() => mapPanel.destroy());
  const layersPanel = createLayersPanel({
    document, settings, hostLayers: options.hostLayerRows,
    openTab: overlayApiRef ? id => overlayApiRef.current?.openOrSelectTab(id) : undefined,
  });
  cleanup.push(() => layersPanel.destroy());
  const oceanPanel = createOceanPanel({ document, ui: ui.publicUi, refresh: ui.refresh, panelStorage: ui.storage, settings });
  cleanup.push(() => oceanPanel.destroy());
  const overviewMap = createOverviewMap({
    document, sources: RASTER_BASE_MAP_SOURCES, settings,
    basemap: () => ({ mode: runtime.status.mode, source: runtime.status.mode === "raster-basemap" ? runtime.status.rasterBaseMap : null }),
    subscribeBasemap: listener => runtime.subscribeStatus(() => listener()),
    view: () => runtime.getViewState(),
    frames: { subscribe(listener) {
      const observer = runtime.scene.onAfterRenderObservable.add(listener);
      return () => { runtime.scene.onAfterRenderObservable.remove(observer); };
    } },
  });
  cleanup.push(() => overviewMap.destroy());
  let areaStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null = null;
  try { areaStorage = window.localStorage; } catch { areaStorage = null; }
  const earthAreas = createEarthAreaStore({
    storage: areaStorage,
    groundAt: client => runtime.groundAtClient(client),
  });
  const areaPanel = createEarthAreaPanel({
    document, store: earthAreas, anchors: runtime.navigationAnchors ?? null,
    createIconButton: ui.publicUi.createIconButton, createHelpTooltip: ui.publicUi.createHelpTooltip,
  });
  runtime.setMapClickPicker(earthAreas.picker);
  let areasSampledRevision = -1;
  let areasSampledAt = 0;
  const redrawAreas = (): void => {
    const snap = earthAreas.snapshot();
    runtime.showEarthAreas(snap.areas.flatMap((area, index) => area.points.length === 0 ? [] : [{
      area, active: index === snap.active,
      groundMeters: area.points.map(point => runtime.surface.sample(point.latDeg, point.lonDeg)?.heightMeters ?? 0),
    }]));
    areasSampledRevision = runtime.surface.revision?.() ?? areasSampledRevision;
    areasSampledAt = performance.now();
  };
  const stopAreas = earthAreas.subscribe(redrawAreas);
  redrawAreas();
  cleanup.push(() => {
    stopAreas();
    areaPanel.destroy();
    runtime.setMapClickPicker(null);
  });
  // link, the download speed, and a detail rail for Google 3D Tiles.
  const mapSourceSlot = rootElement.querySelector<HTMLElement>("#mapSourceSlot");
  const mapSourceHud = mapSourceSlot
    ? createMapSourceHud(mapSourceSlot, {
        layout: settings.get(MAP_SOURCE_HUD_LAYOUT_ID) === "expanded" ? "expanded" : "compact",
        document, ui: { createExternalLinkIcon, attachMapDownloadSpeed, setMapSourceLabel, attachTileStreamingActivity },
        activity: runtime,
        onProviderClick: () => toggleTab("basemap"),
        noticeHost: globeShell,
        retryGoogle: () => runtime.setMapSource("google"),
        detail: { controller: mapDetail, document },
        detailPlacement: !settings.has(WORLD_EDGES_ID) || settings.get<boolean>(WORLD_EDGES_ID) ? "inside" : "beside",
      })
    : null;
  onMapStatus = (status) => {
    mapPanel.update(status);
    layersPanel.setBasemap(displayedBasemapName(status));
    mapSourceHud?.update(status);
    retiredSourceDialog.update(status.retiredSource ?? null);
  };
  cleanup.push(() => { onMapStatus = null; mapSourceHud?.destroy(); });
  applyRuntimeStatus(runtime.status);

  // ── HUD setup ────────────────────────────────────────────────────
  const hudStatusEl = rootElement.querySelector<HTMLElement>("#hudStatus");
  const northBtnEl = rootElement.querySelector<HTMLButtonElement>("#northButton");
  const northBtnSvgEl = rootElement.querySelector<SVGElement>("#northButtonSvg");
  const helpBtnEl = rootElement.querySelector<HTMLButtonElement>("#helpButton");
  const helpModalEl = rootElement.querySelector<HTMLElement>("#helpModal");
  const settingsBtnEl = rootElement.querySelector<HTMLButtonElement>("#settingsButton");
  const bugReportBtnEl = rootElement.querySelector<HTMLButtonElement>("#bugReportButton");
  const themeBtnEl = rootElement.querySelector<HTMLButtonElement>("#themeButton");
  const fullscreenBtnEl = rootElement.querySelector<HTMLButtonElement>("#fullscreenButton");
  const detachFullscreen = fullscreenBtnEl ? attachFullscreenButton(fullscreenBtnEl, browserFullscreenPort) : null;
  cleanup.push(() => detachFullscreen?.());
  const themeBtnIconEl = themeBtnEl?.querySelector<HTMLElement>(".theme-button-icon") ?? null;
  const poiExitBtnEl = rootElement.querySelector<HTMLButtonElement>("#poiExitBtn");
  const extraPanelsGridEl = rootElement.querySelector<HTMLElement>("#extraPanelsGrid");

  const positionSeaLevel = createBrowserPositionSeaLevelPort();
  cleanup.push(() => positionSeaLevel.dispose());
  let locationTabOpen = false;
  const statusHud: StatusHudHandle | null = hudStatusEl ? createStatusHud(hudStatusEl, settings, {
    document,
    seaLevel: positionSeaLevel,
    onCommit(commit) {
      if (commit.part === "altitude") {
        if (commit.reference && settings.get(POSITION_ALTITUDE_ID) !== commit.reference) settings.set(POSITION_ALTITUDE_ID, commit.reference);
        if (commit.value !== undefined) runtime.setViewState({ zoomMeters: commit.value });
        return;
      }
      if (commit.value === undefined) return;
      runtime.setViewState(commit.part === "latitude" ? { latDeg: commit.value } : { lonDeg: commit.value });
    },
  }) : null;
  cleanup.push(() => statusHud?.destroy());
  const globePositionTitle = hudStatusEl?.title ?? "";
  let pictureTab: "panorama" | typeof IMAGES_TAB | null = null;
  const syncPositionEditing = (): void => {
    statusHud?.setEditable(locationTabOpen && !pictureTab);
  };
  const showPositionContext = (tab: typeof pictureTab): void => {
    if (tab === pictureTab) return;
    pictureTab = tab;
    syncPositionEditing();
    if (!hudStatusEl) return;
    hudStatusEl.setAttribute("aria-label", tab ? "Picture position and view" : "Position readout");
    hudStatusEl.title = tab === IMAGES_TAB
      ? "The photo's location, heading, pitch and projection angle. Click to show Images."
      : tab ? "The picture's latitude, longitude and capture height, current heading, pitch and vertical field of view. Click to show the panorama tab."
        : globePositionTitle;
  };
  // The readout's altitude is the camera's own, not the height of what it looks at.
  const cameraAltitude = (): CameraAltitude | null => {
    const eye = runtime.geospatialCamera?.position;
    if (!eye || !statusHud) return null;
    const { latRad, lonRad, altMeters } = ecefToGeodetic(eye.x, eye.y, eye.z);
    return {
      altitudeMeters: altMeters,
      groundHeightMeters: statusHud.needsGroundHeight() ? resolveSurfaceHeightMeters(latRad * RAD_TO_DEG, lonRad * RAD_TO_DEG) : null,
      heightDatum: surfaceHeightDatum(runtime.status.mode) === "ellipsoid" && (runtime.hasGoogleSurface?.() ?? true)
        ? "ellipsoid"
        : "geoid",
    };
  };
  const northButton: NorthButtonHandle | null = northBtnSvgEl ? createNorthButton(northBtnSvgEl) : null;
  cleanup.push(() => northButton?.destroy());
  const helpModal: HelpModalHandle | null = helpModalEl ? createHelpModal(helpModalEl) : null;
  cleanup.push(() => helpModal?.destroy());

  let visiblePerformanceMetrics = readVisiblePerformanceMetrics();
  let lastPerfSnapshot: PerformanceSnapshot | null = null;

  // ── Debug panels ──────────────────────────────────────────────
  const spriteTuner = extraPanelsGridEl
    ? createPoiSpriteSizeTuner(extraPanelsGridEl, (params) => {
        options.onPoiSpriteSizeChange?.(params);
        runtime.requestRender();
      }, { document, settings, createIconButton: ui.publicUi.createIconButton })
    : null;
  cleanup.push(() => spriteTuner?.destroy());
  const compassScaleTuner = extraPanelsGridEl
    ? createCompassScaleTuner(extraPanelsGridEl, (params) => {
        orbitCompass.setScaleParams(params);
        options.onCompassScaleChange?.(params);
        runtime.requestRender();
      }, { document, settings, createIconButton: ui.publicUi.createIconButton })
    : null;
  cleanup.push(() => compassScaleTuner?.destroy());
  const showTuners = (): void => {
    if (disposed) return;
    if (settings.get("interface.poiSpriteTuner") === true) spriteTuner?.show(); else spriteTuner?.hide();
    if (settings.get("interface.compassScaleTuner") === true) compassScaleTuner?.show(); else compassScaleTuner?.hide();
  };
  showTuners();

  const inputModeHud: InputModeHudHandle | null = rendererModePill
    ? createInputModeHud(rootElement, rendererModePill, {
        document, settings, log: console, ui: ui.publicUi,
        // The per-event wheel log is for developer pages.
        showDebug: !embedded && wantsDev(window.location.search),
        deviceHints: { platform: navigator.platform, maxTouchPoints: navigator.maxTouchPoints, coarsePointer: matchMedia("(pointer: coarse)").matches, finePointer: matchMedia("(pointer: fine)").matches },
        onModeChange: (mode) => runtime.setInputMode?.(mode),
        onSensitivityChange: (sensitivity) => runtime.setInputSensitivity?.(sensitivity),
        onToggle: () => toggleTab("controls"),
      })
    : null;

  const onRendererPillClick = (): void => toggleTab("renderer");
  cleanup.push(() => inputModeHud?.destroy());
  const onStatusClick = (): void => {
    if (pictureTab) overlayApiRef?.current?.openOrSelectTab(pictureTab);
    else toggleTab("location");
  };
  const onBugReportClick = (): void => toggleTab("bug-report");
  rendererModePill?.addEventListener("click", onRendererPillClick);
  hudStatusEl?.addEventListener("click", onStatusClick);
  bugReportBtnEl?.addEventListener("click", onBugReportClick);
  cleanup.push(() => rendererModePill?.removeEventListener("click", onRendererPillClick),
    () => hudStatusEl?.removeEventListener("click", onStatusClick),
    () => bugReportBtnEl?.removeEventListener("click", onBugReportClick));

  // The app follows its parameters wherever they are changed: their sections,
  // Show all parameters, an import or another tab.
  const hudButtonElements: Record<HudButtonId, HTMLElement | null> = {
    help: helpBtnEl,
    renderer: rendererModePill,
    settings: settingsBtnEl,
    bugReport: bugReportBtnEl,
    theme: themeBtnEl,
    inputMode: rootElement.querySelector<HTMLElement>(".input-mode-control"),
    position: hudStatusEl,
    fullscreen: fullscreenBtnEl,
  };
  // Setting visibility and scene visibility are independent of automatic fit.
  const applyHudButtonVisibility = (): void => {
    for (const id of HUD_BUTTON_IDS) {
      const element = hudButtonElements[id];
      if (element) element.toggleAttribute("data-hud-choice-hidden", !readHudPreference(hudButtonParameterId(id)).wanted);
    }
  };
  applyHudButtonVisibility();
  const fittingIds = new Set([
    MAP_SOURCE_HUD_LAYOUT_ID,
    MAP_SOURCE_JOIN_ID,
    TOOLBAR_EDIT_PRIORITIES_ID,
    ...HUD_BUTTON_IDS.map(hudButtonParameterId),
    ...PERFORMANCE_HUD_METRICS.map(([metric]) => `interface.performanceHud.${metric}`),
    ...TOOLBAR_PRIORITIES.map(([item]) => toolbarPriorityParameterId(item)),
  ]);
  const hudFit = mapSourceSlot ? fitHudBar(hudBar.element, mapSourceSlot, () => {
    const customPriorities = settings.get(TOOLBAR_EDIT_PRIORITIES_ID) === true;
    const items = TOOLBAR_PRIORITIES.flatMap(([item, , defaultPriority]): HudBarFitItem[] => {
      const priority = customPriorities ? settings.get<number>(toolbarPriorityParameterId(item)) : defaultPriority;
      if (item === "north") return northBtnEl ? [{ element: northBtnEl, priority, keepVisible: true, reserveSpace: true, essential: true }] : [];
      const button = HUD_BUTTON_IDS.find(id => id === item);
      const element = button ? hudButtonElements[button]
        : perfMetricsPill?.querySelector<HTMLElement>(`[data-perf-metric="${item}"]`);
      const id = button ? hudButtonParameterId(button) : `interface.performanceHud.${item}`;
      const { wanted, pinned } = readHudPreference(id);
      return element && wanted ? [{ element, priority, keepVisible: pinned }] : [];
    });
    // Reserve the first two available controls after North (Help and Input by
    // default). Pinning one keeps the same core; Custom priorities change it.
    const core = items.filter(item => !item.reserveSpace && !item.element.closest("[hidden]"))
      .sort((a, b) => a.priority - b.priority);
    for (const item of core.slice(0, 2)) item.reserveSpace = true;
    return items;
  }, browserHudBarLayoutPorts(window), {
    endPlace: () => hudBarEndPlace(settings.has(MAP_SOURCE_JOIN_ID) ? settings.get(MAP_SOURCE_JOIN_ID) : "off"),
  }) : null;
  const applyCompassHeight = (): void => {
    const meters = compassHeightOffset();
    anchorHeights.setHeightOffset(meters);
    runtime.configureOrbitTargetHeight({
      resolveSurfaceHeightMeters: anchorHeights.knownHeight,
      initialOffsetMeters: meters,
    });
  };
  cleanup.push(() => hudFit?.destroy());
  const stopWatchingSettings: (() => void)[] = [];
  cleanup.push(() => attemptEarthCleanup(stopWatchingSettings, "Earth settings subscriptions cleanup failed."));
  // Register each successful subscription before constructing the next one.
  const retainSettingsRelease = (release: () => void): void => { stopWatchingSettings.push(release); };
  // The last adjustment is a live reading beside the goal it responds to.
  // Only map faults belong in the visit's log.
  const adjustment = document.createElement("span");
  adjustment.className = "foss-earth-parameter__reading";
  adjustment.dataset.role = "detail-adjustment";
  adjustment.hidden = true;
  const automatic = mapPanel.element.querySelector('[data-settings-section="basemap/auto"]');
  automatic?.prepend(adjustment);
  retainSettingsRelease(runtime.onDetailAdjusted(({ from, to, meanFrameMs, goalMs }) => {
    if (from === to) return;
    const direction = to > from ? "coarser" : "finer";
    adjustment.textContent = `Last adjustment · ${Math.abs(to - from).toFixed(2)} levels ${direction} · ${meanFrameMs.toFixed(1)} ms average / ${goalMs.toFixed(1)} ms goal`;
    adjustment.hidden = false;
  }));
  retainSettingsRelease(settings.watch("map.source.basemap", () => { adjustment.hidden = true; }));
  retainSettingsRelease(connectMapDetailLog(runtime, gameLog, settings));
  retainSettingsRelease(settings.watch(MAP_SOURCE_HUD_LAYOUT_ID, value => {
    mapSourceHud?.setLayout(value === "expanded" ? "expanded" : "compact");
    hudFit?.update();
  }));
  // On the screen's edges the rail is part of the basemap's chip, and the toolbar's buttons meet.
  if (settings.has(WORLD_EDGES_ID)) retainSettingsRelease(settings.watch(WORLD_EDGES_ID, value => {
    mapSourceHud?.setDetailPlacement(value ? "inside" : "beside");
    hudFit?.update();
  }));
  retainSettingsRelease(settings.watch(TOOLBAR_BOTTOM_CLEARANCE_ID, applyBottomClearance));
  retainSettingsRelease(settings.watch(TOOLBAR_ACTIVITY_OUTLINE_ID, applyActivityOutline));
  retainSettingsRelease(settings.subscribe(changed => {
      if (![...changed].some(id => fittingIds.has(id))) return;
      // On pins the chip, Auto fits it by priority, and Off removes it.
      applyHudButtonVisibility();
      visiblePerformanceMetrics = readVisiblePerformanceMetrics();
      if (lastPerfSnapshot && perfMetricsPill) renderPerformanceChips(perfMetricsPill, lastPerfSnapshot, visiblePerformanceMetrics);
      hudFit?.update();
  }));
  retainSettingsRelease(settings.watch("interface.poiSpriteTuner", showTuners));
  retainSettingsRelease(settings.watch("interface.compassScaleTuner", showTuners));
  retainSettingsRelease(settings.watch("visualization.compass.heightOffset", applyCompassHeight));
  const applyCompassScale = (): void => {
    orbitCompass.setScaleParams(orbitCompassScaleFromSettings(id => settings.get(id)));
  };
  applyCompassScale();
  for (const id of COMPASS_SCALE_SETTING_IDS) retainSettingsRelease(settings.watch(id, applyCompassScale));
  const compassMode = (): "horizon" | "legacy" => settings.get("visualization.compass.mode") === "legacy" ? "legacy" : "horizon";
  orbitCompass.setMode(compassMode());
  retainSettingsRelease(settings.watch("visualization.compass.mode", () => orbitCompass.setMode(compassMode())));
  for (const id of ["camera.surfaceFollowSpeed", "camera.surfaceRetry"]) {
    retainSettingsRelease(settings.watch(id, () => anchorHeights.setTuning(anchorTuning())));
  }
  retainSettingsRelease(settings.watch("input.globeAnchorRotation", value => runtime.setGlobeAnchorRotation?.(value === true)));
  for (const id of INPUT_SENSITIVITY_IDS) {
    retainSettingsRelease(settings.watch(id, () => runtime.setInputSensitivity?.(loadInputSensitivityPreference(settings))));
  }

  // Assigned when the scene host is built, which is after this handler is registered.
  let sphereViewer: Pick<SettledPublishedImageViewer, "status" | "face"> | null = null;
  let photoLayer: GlobePhotos | undefined;
  const resetNorth = (): void => {
    if (photoLayer?.active()) return;
    const viewer = sphereViewer;
    const phase = viewer?.status().phase;
    // The sphere lease owns the camera, so a globe heading change is invisible there.
    if (viewer && (phase === "immersive" || phase === "entering" || phase === "exiting")) {
      if (phase === "immersive") viewer.face({ headingDeg: 0, pitchDeg: 0 });
      return;
    }
    poiTracking.exitTracking();
    runtime.setViewState({ headingDeg: 0, pitchDeg: MAX_PITCH_DEG });
  };
  northBtnEl?.addEventListener("click", resetNorth);
  cleanup.push(() => northBtnEl?.removeEventListener("click", resetNorth));

  const gamepadSource = createBrowserInputSource({ target: window });
  cleanup.push(() => gamepadSource.dispose());
  // A navigation lease, such as an entered sphere, selects its own controller context.
  const gamepadAdapter = createGlobeGamepadAdapter(runtime, {
    onResetNorth: resetNorth,
    featureActions: SPHERE_GAMEPAD_ACTIONS,
    getContext: () => runtime.getNavigationState()?.inputContext ?? "globe",
  });
  // The lease owns the camera: a tracked point must not move it meanwhile.
  const offNavigationChange = runtime.onNavigationChange(state => poiTracking.setSuspended(state !== null));
  cleanup.push(offNavigationChange);
  const selectedGamepadSlot = (): number => gamepadSource.getSelectedDevice()?.slot ?? 0;
  const stickDeadzone = (): number => settings.get<number>("input.gamepad.deadzone");
  const sphereProfile = createSphereProfileContribution(DEFAULT_BINDING_TRANSFORM);
  const gamepadRuntime = new BindingRuntime({
    adapter: gamepadAdapter,
    profile: createStandardGlobeProfile(selectedGamepadSlot(), stickDeadzone(), sphereProfile),
  });
  // Every stick bound to a navigation rate, the standard one or the user's own, takes the deadzone.
  cleanup.push(() => gamepadRuntime.dispose());
  stopWatchingSettings.push(settings.watch("input.gamepad.deadzone", () => {
    gamepadRuntime.setProfile(withStickDeadzone(gamepadRuntime.getProfile(), stickDeadzone()));
  }));
  const gamepadStore = createProfileStore();
  const offGamepadFrame = gamepadSource.subscribe((frame) => gamepadRuntime.dispatch(frame));
  cleanup.push(offGamepadFrame);
  const stopGamepadSource = gamepadSource.start({ intervalMs: 33 });
  cleanup.push(stopGamepadSource);
  // Controller bindings live in the Controls tab, mounted when it is first
  // shown and kept, so a rebinding in progress survives closing the tab.
  const controllerSectionEl = rootElement.querySelector<HTMLElement>("#controlsControllerSection");
  let gamepadEditor: BindingEditorHandle | null = null;
  let gamepadEditorWanted = false;
  const showGamepadEditor = (): void => {
    if (!controllerSectionEl || gamepadEditorWanted) return;
    gamepadEditorWanted = true;
    void gamepadEditorFeature.load().then(({ mountBindingEditor }) => {
      if (disposed) return;
      gamepadEditor = mountBindingEditor({
        root: controllerSectionEl,
        runtime: gamepadRuntime,
        source: gamepadSource,
        store: gamepadStore,
        builtInProfiles: [
          {
            id: "standard",
            label: STANDARD_GLOBE_PROFILE_NAME,
            create: () => createStandardGlobeProfile(selectedGamepadSlot(), stickDeadzone(), sphereProfile),
          },
        ],
        // The settings' tiny circular reset, on a control away from its default.
        attachReset: (control, { label, reset }) => { attachResetButton(document, control, { label: () => label, shown: () => true, reset }); },
      });
    }, error => {
      gamepadEditorWanted = false;
      if (!disposed) console.error("Loading the controller bindings failed.", error);
    });
  };
  const openControllerBindings = (): void => overlayApiRef?.current?.openOrSelectTab("controls");
  cleanup.push(() => gamepadEditor?.destroy());

  const inputMethodSectionEl = rootElement.querySelector<HTMLElement>("#controlsInputMethodSection");
  const unmountInlineInputMode = inputMethodSectionEl ? inputModeHud?.mountInline(inputMethodSectionEl) : undefined;
  cleanup.push(() => unmountInlineInputMode?.());

  // ── Settings and Controls tabs ───────────────────────────────
  // Each section draws its parameters' controls and, under Show all
  // parameters, every parameter homed in it.
  const parameterSections: ParameterSectionHandle[] = [];
  const parameterControls: ParameterControlHandle[] = [];
  cleanup.push(() => attemptEarthCleanup(parameterSections.map(section => () => section.destroy()), "Earth parameter sections cleanup failed."),
    () => attemptEarthCleanup(parameterControls.map(control => () => control.destroy()), "Earth parameter controls cleanup failed."));
  const sectionOf = (tab: string, section: string, extra: Omit<Parameters<typeof createParameterSection>[1], "tab" | "section" | "document" | "refresh" | "panelStorage"> = {}): HTMLElement => {
    const handle = ui.parameterSection({ tab, section, ...extra });
    parameterSections.push(handle);
    return handle.element;
  };
  const note = (text: string): HTMLElement => {
    const line = document.createElement("p");
    line.className = "settings-line";
    line.textContent = text;
    return line;
  };
  const navigationCurve = createNavigationCurvePreview(document, settings);
  cleanup.push(() => navigationCurve.destroy());
  hostTabs.push({ id: "host:navigation", label: "Navigation", element: sectionOf("navigation", "main", { main: navigationCurve.element }) });
  // "Extra panels [POI sprite size tuner …] [Compass scale tuner …]": the title first in the row.
  const group = (heading: string, ids: readonly string[]): HTMLElement => {
    const element = document.createElement("div");
    element.className = "settings-metric-menu foss-earth-choices";
    const title = document.createElement("div");
    title.className = "foss-earth-choices__heading foss-earth-choices__heading--inline";
    title.textContent = heading;
    element.append(title);
    for (const id of ids) {
      const control = createParameterControl(settings, id, document);
      parameterControls.push(control);
      element.append(control.element);
    }
    return element;
  };
  const performanceMain = document.createElement("div");
  performanceMain.className = "settings-section-content";
  // The frame budget lives here, the one home of its profiling parameters.
  if (!settings.has(FRAME_PROFILING_IDS.enabled)) settings.register(frameProfilingParameters({ tab: "renderer", section: "performance" }));

  // While measuring, the panel also refreshes on a timer, so its streamgraphs move while the globe is still.
  const profilingTicks = new Set<() => void>();
  let profilingTimer: number | null = null;
  const syncProfilingTimer = () => {
    const wanted = runtime.frameProfile.enabled && profilingTicks.size > 0;
    if (wanted && profilingTimer === null) profilingTimer = window.setInterval(() => { for (const tick of [...profilingTicks]) tick(); }, 250);
    else if (!wanted && profilingTimer !== null) { window.clearInterval(profilingTimer); profilingTimer = null; }
  };
  const offProfilingTimer = runtime.frameProfile.onChange(syncProfilingTimer);
  cleanup.push(() => { offProfilingTimer(); profilingTicks.clear(); syncProfilingTimer(); });
  const frameBudgetRefresh = {
    nowMs: ui.refresh.nowMs,
    subscribe(listener: () => void) {
      const off = ui.refresh.subscribe(listener);
      profilingTicks.add(listener);
      syncProfilingTimer();
      return () => { off(); profilingTicks.delete(listener); syncProfilingTimer(); };
    },
  };
  const frameBudget = createFrameBudgetPanel({
    ui: { document, createParameterControl: ui.control, createIconButton: options => ui.publicUi.createIconButton(document, options) }, refreshPort: frameBudgetRefresh,
    title: "Frame budget",
    actions: { copy, saveJson(name, text) { const url = URL.createObjectURL(new Blob([text], { type: "application/json" })); const link = document.createElement("a"); link.href = url; link.download = name; link.click(); URL.revokeObjectURL(url); }, onError: error => console.error(error) },
    session: runtime.frameProfile,
    settings,
    unmeasured: "work nobody has timed yet, the browser's own, and waiting for the display",
    readings: ["scene.panorama.sourceGpuMiB", "scene.panorama.decodedMiB", "scene.panorama.encodedMiB"],
    traceFileName: "foss-earth-frame-trace",
  });
  cleanup.push(() => frameBudget.destroy());
  performanceMain.append(
    group("Extra panels", ["interface.poiSpriteTuner", "interface.compassScaleTuner"]),
    frameBudget.element,
  );
  const presets = createPresetsSection(settings, document);
  cleanup.push(() => presets.destroy());
  const savedSettings = createSavedSettingsSection(settings, document);
  cleanup.push(() => savedSettings.destroy());
  const browserData = createBrowserDataPanel(document);
  cleanup.push(() => browserData.destroy());
  // The app's own files, kept by its service worker as Settings → App files asks (standalone only).
  const appFiles = embedded ? null : keepAppFiles(settings);
  if (appFiles) cleanup.push(() => appFiles.dispose());
  const appFilesSection = appFiles && publishedVersion ? createAppFilesSection(appFiles, publishedVersion, ui.refresh, document) : null;
  if (appFilesSection) cleanup.push(() => appFilesSection.destroy());
  if (appFiles) diagnostics.addState(async () => `App files: ${describeAppFiles(await appFiles.status())}`);
  // Whether the page is cross-origin isolated, which a threaded core needs, and why not (tabs-ui/src/browser/isolation.ts).
  diagnostics.addState(() => `Isolation: ${describeIsolation(window)}`);
  // Requested and actual backend per core, from each core's own status.
  diagnostics.addState(() => `Component execution: ${JSON.stringify(earthWasmCores(browser.runtime) ?? [])}`);
  diagnostics.addState(() => `Compute scheduling: ${JSON.stringify(earthComputeScheduling(browser.runtime))}`);
  const wasm = createWasmSections({
    document, settings, section: (section, content) => sectionOf("wasm", section, content),
    reload: url => window.location.assign(url),
    report: () => earthWasmCores(browser.runtime) ?? [],
    computeReport: () => earthComputeScheduling(browser.runtime),
    timers: { set: (callback, delayMs) => window.setTimeout(callback, delayMs), clear: handle => window.clearTimeout(handle as number) },
  });
  cleanup.push(() => wasm.destroy());
  const diagnosticsSource = {
    report: () => diagnostics.report({ allSettings: true }),
    previous: () => diagnostics.previous(),
    reportSecrets: () => reportSecrets(settings),
    copy,
  };
  const diagnosticsSection = createDiagnosticsSection(diagnosticsSource, { document });
  cleanup.push(() => diagnosticsSection.destroy());
  const bugReportPanel = createBugReportPanel(diagnosticsSource, { document, now: () => new Date(), downloads: browserReportDownloads(URL), issueReporter: options.issueReporter ?? issueReporterFromBuild() });
  cleanup.push(() => bugReportPanel.destroy());
  let orbitHazeTest: ReturnType<typeof import("./testing/orbitHazeTest").mountOrbitHazeTest> | undefined;
  const testDownloads = browserReportDownloads(URL);
  const testFeedback = embedded ? null : createTestFeedbackPanel({ document, href: window.location.href, now: () => new Date(),
    downloads: testDownloads, secrets: () => reportSecrets(settings), providers: {
      diagnostics: diagnosticsSource.report,
      execution: () => earthWasmCores(browser.runtime) ?? [],
      scheduling: () => earthComputeScheduling(browser.runtime),
      haze: () => orbitHazeTest?.snapshot() ?? null,
      ...options.testProviders,
    } });
  const testSession = testFeedback?.session;
  if (!embedded && import.meta.env.DEV && testSession?.plan.id === "orbit-haze") {
    const { mountOrbitHazeTest } = await import("./testing/orbitHazeTest");
    orbitHazeTest = mountOrbitHazeTest({
      document, session: testSession, downloads: testDownloads, settings, sky: runtime.sky, view: runtime,
      backend: () => runtime.renderer.mode,
    });
  }
  cleanup.push(() => { orbitHazeTest?.destroy(); testFeedback?.destroy(); });
  const inputMethodElement = inputMethodSectionEl
    ? sectionOf("controls", "input-method", { main: inputMethodSectionEl, covers: ["input.mode", ...INPUT_SENSITIVITY_IDS] })
    : null;
  // Its own tab, under +, where someone looking for which version runs looks for it.
  const aboutShown = new Set<() => void>();
  const about = createAboutPanel({ ...(publishedVersion ? { publishedVersion } : {}), site: !embedded && typeof __PAGES_REPOSITORY_SLUG__ === "string" && __PAGES_REPOSITORY_SLUG__ ? __PAGES_REPOSITORY_SLUG__ : undefined,
    document, fetch: window.fetch.bind(window), createAbortController: () => new AbortController(),
    externalLinkIcon: () => createExternalLinkIcon(document),
    whenShown(_element, listener) { aboutShown.add(listener); return () => { aboutShown.delete(listener); }; },
  });
  // The input-method button lands here, so its section starts open.
  cleanup.push(() => about.dispose(), () => aboutShown.clear());
  // The session's pinned point, with Pick point, Pin compass target and Clear pin.
  const pinSection = runtime.navigationAnchors ? createNavigationAnchorPinSection({ document, anchors: runtime.navigationAnchors, createIconButton: ui.publicUi.createIconButton }) : null;
  if (pinSection) cleanup.push(() => pinSection.destroy());
  const controlsSections: PanelSection[] = [
    ...(inputMethodElement ? [{ id: "input-method", title: "Input method", element: inputMethodElement, defaultOpen: true }] : []),
    { id: "camera", title: settings.getSectionTitle("controls", "camera"), element: sectionOf("controls", "camera", {
      footer: note("Tilt: 0\u00B0 looks at the horizon, 90\u00B0 straight down."),
    }), defaultOpen: false },
    { id: "orbit", title: settings.getSectionTitle("controls", "orbit"), element: sectionOf("controls", "orbit", pinSection ? { footer: pinSection.element } : {}), defaultOpen: false },
    { id: "mouse", title: settings.getSectionTitle("controls", "mouse"), element: sectionOf("controls", "mouse"), defaultOpen: false },
    { id: "touch", title: settings.getSectionTitle("controls", "touch"), element: sectionOf("controls", "touch"), defaultOpen: false },
    { id: "controller", title: settings.getSectionTitle("controls", "controller"),
      element: sectionOf("controls", "controller", { main: controllerSectionEl ?? undefined }), defaultOpen: false },
  ];
  const themeControl = createThemeControl(settings, document);
  parameterControls.push(themeControl);
  const interfaceLead = document.createElement("div");
  interfaceLead.append(
    sectionOf("interface", "theme", { main: themeControl.element, covers: ["interface.theme"] }),
    sectionOf("interface", "text"),
    sectionOf("interface", "windows"),
  );
  const toolbarSection = createToolbarInterfaceSection(settings, { document, refresh: ui.refresh, panelStorage: ui.storage, createParameterSection });
  parameterSections.push(toolbarSection);
  const positionSection = createPositionInterfaceSection(settings, { document, refresh: ui.refresh, panelStorage: ui.storage, createParameterSection });
  parameterSections.push(positionSection);
  const interfaceSections: PanelSection[] = [
    { id: "safe-area", title: settings.getSectionTitle("interface", "safe-area"), element: sectionOf("interface", "safe-area"), defaultOpen: false },
    { id: "compass", title: settings.getSectionTitle("interface", "compass"), element: sectionOf("interface", "compass"), defaultOpen: false },
    { id: "toolbar", title: settings.getSectionTitle("interface", "toolbar"), element: toolbarSection.element, defaultOpen: false },
    { id: "position", title: settings.getSectionTitle("interface", "position"), element: positionSection.element, defaultOpen: false },
    { id: "log", title: settings.getSectionTitle("interface", "log"), element: sectionOf("interface", "log"), defaultOpen: false },
  ];
  const locationSearchSection: PanelSection = {
    id: "search", title: settings.getSectionTitle("location", "search"), element: sectionOf("location", "search"), defaultOpen: false,
  };
  const settingsSections: PanelSection[] = [
    { id: "presets", title: "Presets", element: presets.element, defaultOpen: false },
    { id: "saved-settings", title: "Saved settings", element: savedSettings.element, defaultOpen: false },
    ...(appFilesSection ? [{ id: "app-files", title: settings.getSectionTitle("settings", "app-files"), element: sectionOf("settings", "app-files", { footer: appFilesSection.element }), defaultOpen: false }] : []),
    { id: "diagnostics", title: settings.getSectionTitle("settings", "diagnostics"), element: sectionOf("settings", "diagnostics", { footer: diagnosticsSection.element }), defaultOpen: false },
  ];
  // Renderer → Debug is about what the renderer does, so it is the Renderer tab's.
  const rendererPanel = createRendererPanel({
    ui: ui.renderer,
    renderer: runtime.renderer,
    onChange: force => applyRendererChoice(force, settings, window.location, rendererStorage),
    settings,
    advice: rendererAdvice,
    sections: [{
      id: "performance",
      title: settings.getSectionTitle("renderer", "performance"),
      element: sectionOf("renderer", "performance", {
        main: performanceMain,
        covers: ["interface.poiSpriteTuner", "interface.compassScaleTuner", ...Object.values(FRAME_PROFILING_IDS)],
      }),
    }],
  });
  // The sky is seen from the camera once its model is on; until then the Sun and its times of day are the view's place's.
  const skyPlace = () => runtime.sky.getEnvironment()?.illumination.observer ?? runtime.getViewState();
  cleanup.push(() => rendererPanel.destroy());
  const earthExposure = () => { const env = runtime.sky.getEnvironment(); return env ? { ev100: env.ev100, nightLightsEv100: env.nightLightsEv100 } : null; };
  const earthPanel = createEarthPanel({ document, ui: ui.publicUi, refresh: ui.refresh, panelStorage: ui.storage, settings, getExposure: earthExposure });
  cleanup.push(() => earthPanel.destroy());
  const skyExposure = () => { const env = runtime.sky.getEnvironment(); return env ? { ev100: env.ev100, starEv100: env.starEv100 } : null; };
  const skyPanel = createSkyPanel({ document, ui: ui.publicUi, refresh: ui.refresh, panelStorage: ui.storage, now: Date.now, settings, getPlace: skyPlace, getExposure: skyExposure, openDateTime: () => overlayApiRef?.current?.openOrSelectTab("time") });
  cleanup.push(() => skyPanel.destroy());
  const dev = createEarthDevHost(embedded ? "" : window.location.search, { document, runtime, broker: browser.broker, refresh: ui.refresh }, options.devContributions);
  cleanup.push(() => dev.dispose());
  const timePanel = createDateTimePanel({
    document, ui: ui.publicUi, refresh: ui.refresh, panelStorage: ui.storage, now: Date.now,
    settings, getPlace: skyPlace, sky: browser.composition.sky,
  });
  cleanup.push(() => timePanel.destroy());
  // Scenes: one mounted at a time; `?scene=<id>` loads one the app offers, else the host's initial scene.
  const appBaseUrl = new URL(import.meta.env.BASE_URL ?? "/", window.location.href).href;
  const params = new URLSearchParams(window.location.search);
  const sphereTest = !embedded && params.get("panoramaTest") === "1";
  const requestedScene = embedded ? options.initialScene : (params.get("scene") ?? options.initialScene);
  const sceneHost = createEarthSceneHost({
    mapImages: {
      active: () => photoLayer?.active() ?? false,
      pick: (x, y, panorama) => photoLayer?.pick(x, y, panorama) ?? null,
      hover: id => photoLayer?.hover(id),
      enter(id) { photoLayer?.enter(id); },
    },
    browser, settings, canvas, ui, readinessPolicy: browserPolicy.readinessPolicy,
    examples: options.scenes ?? SCENE_EXAMPLES,
    baseUrl: appBaseUrl,
    poseExportPrefix: options.poseExportPrefix,
    layerExportPrefix: options.layerExportPrefix,
    linkExportPrefix: options.linkExportPrefix,
    startupScene: requestedScene,
    useBrowserHistory: !embedded,
    openSettings: () => overlayApiRef?.current?.openOrSelectTab("panorama-settings"),
  });
  sphereViewer = sceneHost.viewer;
  // The globe's Panini warp would bend a 360° image drawn by the same camera.
  const panoramaProjection = runtime.scene.onBeforeRenderObservable.add(() => {
    runtime.setProjectionSuppressed?.(sceneHost.renderer?.immersion.visible === true);
  });
  cleanup.push(() => { runtime.scene.onBeforeRenderObservable.remove(panoramaProjection); });
  const sceneFrame = createEarthFeatureFramePreparation({ viewer: sceneHost.viewer,
    isCurrent: sceneHost.isCurrent, requestRender: runtime.requestRender });
  const frameProfiler = runtime.frameProfile.profiler;
  prepareSceneFrame = frame => {
    const started = frameProfiler.clock();
    try { sceneFrame.prepare(frame); } finally { frameProfiler.add("panoramas", started); }
  };
  cleanup.push(() => { prepareSceneFrame = null; sceneHost.dispose(); });
  const scenes = sceneHost.controller;
  // Record: camera track recording, playback, and strict no-duplicate frame/video capture.
  let recordStorage: Pick<Storage, "getItem" | "setItem"> | null = null;
  try { recordStorage = window.localStorage; } catch { recordStorage = null; }
  let recordHudChip: HTMLButtonElement | null = null;
  const syncRecordHudChip = (status: RecorderHudStatus): void => {
    if (!status.visible) {
      if (recordHudChip) {
        recordHudChip.remove();
        recordHudChip = null;
        hudFit?.update();
      }
      return;
    }
    if (!recordHudChip) {
      const chip = document.createElement("button");
      chip.id = "recordHudChip";
      chip.type = "button";
      chip.className = "hud-chip hud-chip-button hud-chip--record";
      chip.title = "Camera recorder status. Click to open the Record tab.";
      chip.setAttribute("aria-live", "polite");
      chip.addEventListener("click", () => {
        overlayApiRef?.current?.openOrSelectTab(RECORD_TAB_ID);
      });
      if (mapSourceSlot && mapSourceSlot.parentElement === hudBar.element) {
        hudBar.element.insertBefore(chip, mapSourceSlot);
      } else {
        hudBar.element.append(chip);
      }
      recordHudChip = chip;
      hudFit?.update();
    }
    if (recordHudChip.textContent !== status.label) recordHudChip.textContent = status.label;
    const nextState = status.activity === "recording" || status.activity === "recording-paused"
      ? "recording"
      : status.activity === "playing" || status.activity === "playing-paused"
        ? "playing"
        : "idle";
    if (recordHudChip.dataset.recordState !== nextState) recordHudChip.dataset.recordState = nextState;
    recordHudChip.setAttribute("aria-label", `Camera recorder: ${status.label}`);
  };
  const cameraRecorder = createCameraRecorder({
    ports: {
      window,
      settings,
      appBuild: __SOURCE_VERSION__,
      rendererMode: () => runtime.renderer.mode,
      getCanvas: () => runtime.engine.getRenderingCanvas?.() ?? canvas,
      getFps: () => typeof runtime.engine.getFps === "function" ? runtime.engine.getFps() : null,
      isStreamingTiles: () => runtime.isStreamingTiles?.() ?? false,
      captureCamera: () => runtime.captureNavigationSnapshot(),
      restoreCamera: snapshot => runtime.restoreNavigationSnapshot(snapshot),
      getViewState: () => runtime.getViewState(),
      setViewState: partial => runtime.setViewState(partial),
      requestRender: () => runtime.requestRender(),
      getSkyEnvironment: () => runtime.sky?.getEnvironment?.() ?? null,
      subscribeAfterRender(listener) {
        const observer = runtime.scene.onAfterRenderObservable.add(() => listener());
        return () => { runtime.scene.onAfterRenderObservable.remove(observer); };
      },
      subscribeEndFrame(listener) {
        const observable = runtime.engine.onEndFrameObservable;
        if (!observable) {
          const observer = runtime.scene.onAfterRenderObservable.add(() => listener());
          return () => { runtime.scene.onAfterRenderObservable.remove(observer); };
        }
        const observer = observable.add(() => listener());
        return () => { observable.remove(observer); };
      },
      nowMs: () => browser.clock.nowMs(),
      storage: recordStorage,
    },
    load: () => cameraRecorderFeature.load(),
    onHudStatus: syncRecordHudChip,
  });
  cleanup.push(() => {
    cameraRecorder.dispose();
    recordHudChip?.remove();
    recordHudChip = null;
  });
  // Share: someone far away follows this screen, drawn natively on their device.
  const liveShare = createLiveShare({
    app: {
      window, settings, scenes, viewer: sceneHost.viewer, baseUrl: appBaseUrl, build: __SOURCE_VERSION__,
      appName: options.appName,
      camera: {
        capture: () => runtime.captureNavigationSnapshot(),
        restore: snapshot => runtime.restoreNavigationSnapshot(snapshot),
        held: () => runtime.getNavigationState() !== null,
        subscribeFrames(listener) {
          const observer = runtime.scene.onAfterRenderObservable.add(() => listener());
          return () => { runtime.scene.onAfterRenderObservable.remove(observer); };
        },
      },
      overlay: () => overlayApiRef?.current ?? null,
      googleApiKey: () => providerCredential ? null : (options.googleApiKey?.trim() || null),
      agent: { settings, runtime, diagnostics, recorder: cameraRecorder.agent },
    },
    load: () => liveShareFeature.load(),
    followLocationHash: !embedded,
  });
  cleanup.push(() => liveShare.dispose());
  // GMOC: lazy 3D multi-depth ocean currents tab (0 KB JS & 0 KB data while disabled).
  let gmocContinuousHeld = false;
  const setGmocContinuous = (active: boolean): void => {
    if (active === gmocContinuousHeld) return;
    gmocContinuousHeld = active;
    if (active) browser.composition.scheduler.beginContinuous();
    else browser.composition.scheduler.endContinuous();
  };
  const gmoc = createGmocHost({
    ports: {
      document,
      runtime,
      settings,
      setContinuous: setGmocContinuous,
      setViewState: partial => runtime.setViewState(partial),
      onError: text => { gameLog.print({ text, tone: "error" }); },
    },
    load: () => gmocFeature.load(),
  });
  cleanup.push(() => {
    gmoc.dispose();
    setGmocContinuous(false);
  });
  hostTabs.push({ id: GMOC_TAB_ID, label: "GMOC", element: gmoc.element });
  hostTabs.push({ id: "host:share", label: "Share", element: liveShare.element });
  hostTabs.push({ id: RECORD_TAB_ID, label: "Record", element: cameraRecorder.element });
  const scenesPanel = sceneHost.panel;
  const offSceneLog = connectSceneLog(scenes, gameLog);
  cleanup.push(offSceneLog);
  const offSceneTrail = scenes.subscribe(state => diagnostics.sceneChanged(state));
  cleanup.push(offSceneTrail);
  const sphereTabs = sceneHost.tabs;
  const headsetPanel = createHeadsetPanel(document, sceneHost.headset);
  cleanup.push(() => headsetPanel.destroy());
  const cameraTabEl = document.createElement("div");
  cameraTabEl.className = "foss-earth-lazy-panel";
  let cameraPanel: CameraPanelHandle | null = null;
  let cameraPanelLoading = false;
  let cameraTabDisposed = false;
  const ensureCameraPanel = (): void => {
    if (cameraPanel || cameraPanelLoading || cameraTabDisposed) return;
    cameraPanelLoading = true;
    void import("./cameraPanel").then(({ createCameraPanel }) => {
      if (cameraTabDisposed) return;
      cameraPanel = createCameraPanel({
        document,
        ui: ui.publicUi,
        refresh: ui.refresh,
        panelStorage: ui.storage,
        settings,
        getExposureState: () => {
          const env = runtime.sky.getEnvironment();
          if (!env) return null;
          return {
            ev100: env.ev100,
            meteredEv100: env.meteredEv100,
            adaptedEv100: env.adaptedEv100,
            exposureHeld: env.exposureHeld,
            whiteLuminance: env.whiteLuminance,
            lensFlare: env.lensFlare,
            exposure: env.exposure,
          };
        },
        getLensState: () => {
          const activeCamera = runtime.scene.activeCamera ?? runtime.geospatialCamera ?? null;
          const activeFovRad = typeof activeCamera?.fov === "number" && Number.isFinite(activeCamera.fov) ? activeCamera.fov : null;
          const renderWidth = runtime.engine.getRenderWidth();
          const renderHeight = runtime.engine.getRenderHeight();
          let viewportAspect: number | null = null;
          if (renderWidth > 0 && renderHeight > 0) {
            if (activeCamera?.viewport) {
              const vp = cameraViewportFromTop(activeCamera, renderWidth, renderHeight);
              if (vp.width > 0 && vp.height > 0) viewportAspect = vp.width / vp.height;
            }
            if (viewportAspect === null) viewportAspect = renderWidth / renderHeight;
          }
          const nav = runtime.getNavigationState();
          const sceneStatus = scenes.state().status;
          const scenePhase = sceneStatus?.phase;
          const sceneFovDeg = sceneStatus?.view?.verticalFovDeg ?? null;
          let activeFovDeg = activeFovRad !== null ? activeFovRad * RAD_TO_DEG : null;
          let overrideReason: string | null = null;
          if (sceneHost.headset.presenting) {
            overrideReason = "XR headset session";
          } else if (scenePhase === "immersive" || scenePhase === "entering" || scenePhase === "exiting") {
            if (typeof sceneFovDeg === "number" && Number.isFinite(sceneFovDeg)) activeFovDeg = sceneFovDeg;
            overrideReason = "360 panorama view";
          } else if (sceneStatus?.overview && sceneStatus.overview !== "none") {
            overrideReason = "Scene overview";
          } else if (nav?.presenting) {
            overrideReason = `Navigation lease (${nav.owner})`;
          }
          return { activeFovDeg, viewportAspect, overrideReason };
        },
        openSky: () => overlayApiRef?.current?.openOrSelectTab("sky"),
        openControls: () => overlayApiRef?.current?.openOrSelectTab("controls"),
      });
      cameraTabEl.replaceChildren(cameraPanel.element);
    }).catch((error) => {
      cameraPanelLoading = false;
      console.error("[camera-panel] failed to load:", error);
    });
  };
  cleanup.push(() => {
    cameraTabDisposed = true;
    cameraPanel?.destroy();
    cameraPanel = null;
  });
  // Image tabs: rectangle images opened from a window's +, drawn after the world on their tab's body.
  const imageLimits = () => ({ responseBytes: settings.get<number>("scene.panorama.responseMiB") * MIB,
    timeoutMs: settings.get<number>("scene.panorama.requestTimeout") * 1000 });
  const maxTextureSide = () => runtime.engine.getCaps().maxTextureSize;
  const rectangleRenderer = createRectangleSurfaceRenderer(runtime.scene, { requestRender: () => runtime.requestRender(),
    onError: text => { gameLog.print({ text: `Images: ${text}`, tone: "error" }); } });
  cleanup.push(() => rectangleRenderer.dispose());
  // The map image draws in the world viewport, before any inspection or comparison surface.
  const photoSurface = rectangleRenderer.addSurface(() => photoLayer?.draw() ?? null);
  cleanup.push(() => photoSurface.dispose());
  // The last surface read, for the test hook.
  let readSurface: (() => RectangleSurfaceDraw | null) | null = null;
  const imageTabs = createImageSurfaceHost({
    window, canvas,
    renderer: { unavailableReason: rectangleRenderer.unavailableReason, addSurface: read => { readSurface = read; return rectangleRenderer.addSurface(read); } },
    load: createRectangleImageSourceLoader({ window, broker: browser.broker, uploader: browser.native.uploader, limits: imageLimits, maxTextureSide,
      whenReady: textureReadiness(browser.timers, browserPolicy.readinessPolicy) }),
    observeGeometry: element => observeSurfaceGeometry(element, canvas),
    onBeforeRender(callback) {
      const observer = runtime.scene.onBeforeRenderObservable.add(callback);
      return () => { runtime.scene.onBeforeRenderObservable.remove(observer); };
    },
    requestRender: () => runtime.requestRender(),
    nowMs: browser.clock.nowMs,
    inputMode: () => { const mode = runtime.getInputMode(); return mode === "touch" ? "auto" : mode; },
    safariGestures: isSafariGestureSupported({ userAgent: window.navigator.userAgent, hasGestureEvent: "GestureEvent" in window }),
    onDeviceLost: listener => runtime.onDeviceLost(listener),
    onDeviceRestored: listener => runtime.onDeviceRestored(listener),
    keptGpuBytes: settings.get<number>("scene.panorama.keptGpuMiB") * MIB,
    discovery: { broker: browser.broker, limits: imageLimits, fetch: window.fetch.bind(window), maxTextureSide, baseUrl: appBaseUrl },
  });
  cleanup.push(() => imageTabs.dispose());
  const photos = createGlobePhotos({
    canvas, runtime, images: imageTabs, renderer: sceneHost.renderer,
    navigation: sceneHost.navigation, input: sceneHost.input, viewerSettings: sceneHost.viewerSettings,
    onMap: () => !browser.immersive.presenting && sceneHost.viewer.status().phase === "overview",
    reveal() {
      const overlay = overlayApiRef?.current;
      const workspace = overlay?.workspace.getSnapshot();
      if (!overlay || !workspace?.compact) return;
      for (const side of ["primary", "secondary"] as const) {
        if (workspace[side].activeTab === IMAGES_TAB) overlay.setSlotCollapsed(side, true);
      }
    },
    now: browser.clock.nowMs, requestRender: runtime.requestRender,
  });
  photoLayer = photos;
  cleanup.push(() => { photoLayer = undefined; photos.dispose(); });
  // While a sphere is entered, its credit takes the map's place at the bar's right end.
  const sceneHud = mapSourceSlot ? createSceneHud({ controller: scenes, container: mapSourceSlot, mapSource: mapSourceHud?.element, createExternalLinkIcon }) : null;
  cleanup.push(() => sceneHud?.destroy());
  if (requestedScene) void scenes.load(requestedScene, { exampleId: true });
  if (sphereTest && publishedVersion) {
    window.__fossEarthPanoramaTest = {
      runtime,
      scenes,
      get renderer() { return sceneHost.renderer; },
      settings,
      math: { ...sphereMath, effectiveOrbRadius },
      media: sceneHost.media,
      diagnostics,
      publishedVersion,
      headset: sceneHost.headset,
      // Image tabs, their window workspace and the shared pools they charge.
      images: { host: imageTabs, photos, broker: browser.broker, get overlay() { return overlayApiRef?.current ?? null; },
        draw: () => readSurface?.() ?? null },
      terrainDecode: () => browser.bindings.terrainDecodeStats(),
      wasmCores: () => earthWasmCores(browser.runtime) ?? [],
    };
  }
  cleanup.push(() => { if (window.__fossEarthPanoramaTest?.scenes === scenes) delete window.__fossEarthPanoramaTest; });

  void gamepadStore.listProfileIds("foss-earth").then(async (ids) => {
    if (disposed) return;
    const stored = ids.length > 0 ? await gamepadStore.loadProfile("foss-earth", ids[0]) : null;
    if (disposed || !stored || stored.hostNamespace !== "foss-earth") {
      return;
    }
    gamepadRuntime.setProfile(withStickDeadzone(stored, stickDeadzone()));
    if (stored.selectedDeviceSlot !== undefined || stored.selectedDeviceSessionId !== undefined) {
      gamepadSource.selectDevice({
        slot: stored.selectedDeviceSlot,
        sessionId: stored.selectedDeviceSessionId,
      });
    }
  }).catch(error => { if (!disposed) console.error("Loading controller profile failed.", error); });
  helpBtnEl?.addEventListener("click", () => helpModal?.show());
  const onSettingsButtonClick = (): void => toggleTab("settings");
  settingsBtnEl?.addEventListener("click", onSettingsButtonClick);
  cleanup.push(() => settingsBtnEl?.removeEventListener("click", onSettingsButtonClick));

  // ── Theme button ────────────────────────────────────────────
  // Shows sun in dark mode (click to go light), moon in light mode (click to go dark).
  function syncThemeButton(theme: "light" | "dark"): void {
    if (themeBtnIconEl) themeBtnIconEl.textContent = theme === "dark" ? "\u263C" : "\u263E";
    if (themeBtnEl) {
      const nextLabel = theme === "dark" ? "Switch to light theme" : "Switch to dark theme";
      themeBtnEl.title = nextLabel;
      themeBtnEl.setAttribute("aria-label", nextLabel);
    }
  }
  syncThemeButton(getTheme());
  const onThemeButtonClick = (): void => { toggleTheme(); };
  themeBtnEl?.addEventListener("click", onThemeButtonClick);
  cleanup.push(() => themeBtnEl?.removeEventListener("click", onThemeButtonClick));
  // Theme changes can update scene-side colors (fallback clear color, etc.);
  // pump a frame whenever the theme flips for either tab-local or cross-tab events.
  const offThemeChangeForButton = onThemeChange((next) => {
    syncThemeButton(next);
    runtime.requestRender();
  });
  cleanup.push(offThemeChangeForButton);
  poiExitBtnEl?.addEventListener("click", (e) => {
    e.stopPropagation();
    poiTracking.exitTracking();
    runtime.requestRender();
  });
  const onOrbitEscape = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    if (!poiTracking.isTracking()) return;
    poiTracking.exitTracking();
    runtime.setOrbitMode(false);
    runtime.requestRender();
  };
  window.addEventListener("keydown", onOrbitEscape, true);
  cleanup.push(() => window.removeEventListener("keydown", onOrbitEscape, true));

  // Update HUD every frame while the scene is running
  let hudObserver: ReturnType<typeof runtime.scene.onBeforeRenderObservable.add> | null = null;
  // Track last known POI-tracking state so we only call setOrbitMode on
  // transitions, never every frame. Calling setOrbitMode every frame would
  // stomp over external orbit-mode requests (e.g. from PropertyEarthMap's own
  // trackedPoint state), since poiTracking.isTracking() returns false for
  // external trackers and would reset orbitModeActive to false immediately.
  let lastPoiTrackingActive = false;
  // Ground heights settle after the corners are chosen. Sample again when the map changes, not every frame.
  const areaObserver = runtime.scene.onBeforeRenderObservable.add(() => {
    if (!earthAreas.snapshot().areas.some(area => area.points.length > 0)) return;
    const revision = runtime.surface.revision?.() ?? 0;
    if (revision === areasSampledRevision || performance.now() - areasSampledAt < 500) return;
    redrawAreas();
  });
  cleanup.push(() => { runtime.scene.onBeforeRenderObservable.remove(areaObserver); });
  hudObserver = runtime.scene.onBeforeRenderObservable.add(() => {
    const state = runtime.getViewState();
    mapSourceHud?.update(runtime.status);
    const sceneStatus = scenes.state().status;
    const photo = photos.getSnapshot().active?.placement;
    const capture = photo ? { ...photo, heightMeters: photo.heightReference === "ellipsoid" ? photo.heightMeters : null }
      : sceneStatus?.active && sceneStatus.view
      ? sceneStatus.entries.find(entry => entry.id === sceneStatus.active)?.capture
      : null;
    const pictureView = photo ? { headingDeg: photo.headingDeg, pitchDeg: photo.pitchDeg, verticalFovDeg: photo.fovDeg } : sceneStatus?.view;
    showPositionContext(photo ? IMAGES_TAB : capture ? "panorama" : null);
    if (capture && pictureView) {
      // Capture coordinates stay fixed while the viewer's geographic look changes.
      // Marker placement is only a displayed orb position, not a capture height.
      statusHud?.update({
        latDeg: capture.latitudeDeg,
        lonDeg: capture.longitudeDeg,
        ...pictureView,
      }, {
        altitudeMeters: capture.heightMeters,
        groundHeightMeters: capture.heightMeters !== null && statusHud.needsGroundHeight()
          ? resolveSurfaceHeightMeters(capture.latitudeDeg, capture.longitudeDeg) : null,
        heightDatum: "ellipsoid",
        groundHeightDatum: surfaceHeightDatum(runtime.status.mode),
      });
      northButton?.update(pictureView.headingDeg);
    } else if (state) {
      statusHud?.update(state, cameraAltitude());
      northButton?.update(state.headingDeg);
    }
    const camera = runtime.geospatialCamera;
    const compassAnchor = anchorHeights.resolve(poiTracking.getOrbitTarget() ?? camera?.center ?? null);
    orbitCompass.update(compassAnchor, state?.zoomMeters ?? camera?.radius ?? 0, camera?.position ?? null);
    culling.update();
    const poiTrackingActive = poiTracking.isTracking();
    if (poiTrackingActive !== lastPoiTrackingActive) {
      lastPoiTrackingActive = poiTrackingActive;
      runtime.setOrbitMode(poiTrackingActive);
    }

    // ── POI exit button: project orbit target to screen space ─────
    if (poiExitBtnEl) {
      const orbitTarget = poiTracking.getOrbitTarget();
      const poiCamera = runtime.geospatialCamera;
      const poiEngine = runtime.engine;
      const poiCanvas = poiEngine.getRenderingCanvas();
      let shown = false;
      if (orbitTarget && poiCamera && poiCanvas) {
        const txMatrix = runtime.scene.getTransformMatrix();
        // Project measures its viewport from the top, the camera's from the bottom.
        const fromTop = cameraViewportFromTop(poiCamera, poiEngine.getRenderWidth(), poiEngine.getRenderHeight());
        const vp = new Viewport(fromTop.x, fromTop.y, fromTop.width, fromTop.height);
        const sp = Vector3.Project(orbitTarget, Matrix.IdentityReadOnly, txMatrix, vp);
        // Under Panini the picture shows the point somewhere else.
        const panini = paniniDrawnProjection(poiCamera);
        const shownAt = panini ? paniniSourceToOutputNdc(((sp.x - vp.x) / vp.width) * 2 - 1, 1 - ((sp.y - vp.y) / vp.height) * 2, panini) : null;
        if (shownAt) {
          sp.x = vp.x + ((shownAt[0] + 1) / 2) * vp.width;
          sp.y = vp.y + ((1 - shownAt[1]) / 2) * vp.height;
        }
        if (sp.z > 0 && sp.z < 1 && (!panini || shownAt)) {
          const rect = poiCanvas.getBoundingClientRect();
          const scaleX = rect.width / poiEngine.getRenderWidth();
          const scaleY = rect.height / poiEngine.getRenderHeight();
          shown = true;
          poiExitBtnEl.style.left = `${rect.left + sp.x * scaleX + POI_EXIT_BTN_OFFSET_PX}px`;
          poiExitBtnEl.style.top = `${rect.top + sp.y * scaleY - POI_EXIT_BTN_OFFSET_PX}px`;
        }
      }
      // Chrome restyles the page for `hidden = true` even when the button is hidden already, as it is in most frames.
      if (poiExitBtnEl.hidden === shown) poiExitBtnEl.hidden = !shown;
    }
    const perfSnapshot = performanceMetrics.update();
    lastPerfSnapshot = perfSnapshot;
    if (perfMetricsPill) {
      renderPerformanceChips(perfMetricsPill, perfSnapshot, visiblePerformanceMetrics);
    }
  });

  cleanup.push(() => { if (hudObserver) runtime.scene.onBeforeRenderObservable.remove(hudObserver); hudObserver = null; });
  console.info(
    `[app] runtime initialized renderer=${runtime.renderer.mode} mode=${runtime.status.mode} googleApiKeyProvided=${runtime.status.googleApiKeyProvided}`,
  );

  // Visual feedback for render-on-demand state (the map source HUD shows tile
  // streaming itself):
  // - .is-rendering on the renderer chip while the scheduler is pumping frames
  // - .is-active on the perf metrics group at the same time (drives the FPS
  //   chip's green tint)
  const offRendererActivity = rendererModePill ? attachRendererActivity(rendererModePill, runtime) : () => {};
  cleanup.push(offRendererActivity);
  // Once the scene has settled, the page fetches the code of features it may need next.
  cleanup.push(markBootSettled(runtime, { now: () => performance.now(),
    setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => window.clearTimeout(handle) }, startIdlePrefetch));
  cleanup.push(watchTabIntent(document));
  // Without a scene the globe is the content: the opening view, once no tile it needs is loading.
  if (!requestedScene) cleanup.push(markBootOnFrame("boot:content", { onFrame(listener) {
    const observer = runtime.scene.onAfterRenderObservable.add(listener);
    return () => { runtime.scene.onAfterRenderObservable.remove(observer); };
  } }, () => (runtime.getTileMetrics()?.visibleTiles ?? 0) > 0 && !runtime.isStreamingTiles()));
  const offRenderActive = runtime.onActiveRenderChange((active) => {
    perfMetricsPill?.classList.toggle("is-active", active);
  });
  cleanup.push(offRenderActive);
  if (runtime.isRendering()) {
    perfMetricsPill?.classList.add("is-active");
  }

  // The dev agent page is a separate module. It reads this, and only while Vite is serving.
  if (import.meta.env.DEV) {
    const agentHost = { settings, runtime, diagnostics, recorder: cameraRecorder.agent, gmoc };
    const agentRoot = globalThis as { __fossEarthAgentHost?: typeof agentHost };
    agentRoot.__fossEarthAgentHost = agentHost;
    cleanup.push(() => { if (agentRoot.__fossEarthAgentHost === agentHost) delete agentRoot.__fossEarthAgentHost; });
  }

  return {
    runtime,
    inputModeHud,
    openControllerBindings,
    controlsSections,
    interfaceSections,
    interfaceLead,
    locationSearchSection,
    settingsSections,
    wasmSections: wasm.sections,
    aboutTab: about.element,
    bugReportTab: bugReportPanel.element,
    testFeedbackTab: orbitHazeTest?.element ?? testFeedback?.element,
    testFeedback: testFeedback?.session ?? undefined,
    accountTab: account?.panel,
    browserDataTab: browserData.element,
    onBugReportShow: () => bugReportPanel.show(),
    mapTab: overviewMap.element,
    basemapTab: mapPanel.element,
    layersTab: layersPanel.element,
    layerTabs: layersPanel.tabs,
    oceanTab: oceanPanel.element,
    areaTab: areaPanel.element,
    earthAreas,
    rendererTab: rendererPanel.element,
    cameraTab: cameraTabEl,
    earthTab: earthPanel.element,
    skyTab: skyPanel.element,
    timeTab: timePanel.element,
    scenesTab: scenesPanel.element,
    headsetTab: headsetPanel.element,
    headset: sceneHost.headset,
    sphereTabs,
    imageTabs, photos,
    scenes,
    hostTabs,
    ...(dynamicHostTabs ? { dynamicHostTabs } : {}),
    googleMapsApiKey() {
      if (providerCredential) return null;
      const saved = settings.get("map.source.googleKey");
      return options.googleApiKey?.trim() || (typeof saved === "string" ? saved.trim() : "") || null;
    },
    get devTab() { return dev.tab; },
    onTabVisibility(tabId, visible) {
      if (tabId === "dev") dev.tab?.onOpenChange(visible);
      if (tabId === "camera" && visible) ensureCameraPanel();
      if (tabId === "controls" && visible) showGamepadEditor();
      if (tabId === "host:share" && visible) liveShare.shown();
      if (tabId === RECORD_TAB_ID && visible) cameraRecorder.shown();
      if (tabId === GMOC_TAB_ID && visible) gmoc.shown();
      if (tabId === "scenes") scenesPanel.setShown(visible);
      if (tabId === "about" && visible) for (const listener of [...aboutShown]) listener();
      if (tabId === "location") {
        locationTabOpen = visible;
        syncPositionEditing();
      }
      if (tabId === "area" && !visible) earthAreas.cancelPlacement();
    },
    whenDevSettled: () => dev.whenSettled(),
    addLayer,
    removeLayer,
    getViewState(): GlobeViewState | null {
      return runtime.getViewState();
    },
    setViewState(partial: Partial<GlobeViewState>): void {
      runtime.setViewState(partial);
    },
    showDeviceLocation,
    getTheme,
    setTheme,
    onThemeChange,
    requestRender(): void {
      runtime.requestRender();
    },
    destroy: disposeApp,
  };
  } catch (error) {
    try { disposeApp(); }
    catch (release) { throw new AggregateError([error, release], "Earth application startup failed."); }
    throw error;
  }
}
