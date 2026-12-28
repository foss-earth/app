// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobeViewState } from "@foss-earth/engine";
import type { SceneStatus } from "@foss-earth/scenes/browser";
import { createFrameProfileSession } from "@foss-earth/renderer/babylon";
import { PERFORMANCE_METRIC_DEFINITIONS } from "@foss-earth/toolbar";
import { WORLD_EDGES_ID } from "@g-ai/tabs-ui/settings";

// Node 26+ ships an experimental localStorage global that is undefined when
// --localStorage-file is not provided, shadowing jsdom's own implementation.
// Replacing it with an in-memory Map lets beforeEach call .clear() safely.
const _lsStore = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => _lsStore.get(k) ?? null,
  setItem: (k: string, v: string) => { _lsStore.set(k, String(v)); },
  removeItem: (k: string) => { _lsStore.delete(k); },
  clear: () => { _lsStore.clear(); },
  key: (i: number) => Array.from(_lsStore.keys())[i] ?? null,
  get length() { return _lsStore.size; },
});

const mockState = vi.hoisted(() => ({
  frameCallback: null as (() => void) | null,
  removeObserver: vi.fn(),
  createEarthBrowserRuntime: vi.fn(),
  runtimeDestroy: vi.fn(),
  getViewState: vi.fn(),
  setViewState: vi.fn(),
  setOrbitMode: vi.fn(),
  setInputMode: vi.fn(),
  setInputSensitivity: vi.fn(),
  configureOrbitTargetHeight: vi.fn(),
  runtimeGetTileMetrics: vi.fn(),
  poiExitTracking: vi.fn(),
  poiGetOrbitTarget: vi.fn(),
  poiDestroy: vi.fn(),
  registryAddLayer: vi.fn(),
  registryRemoveLayer: vi.fn(),
  registryDestroy: vi.fn(),
  compassUpdate: vi.fn(),
  compassSetMode: vi.fn(),
  compassDestroy: vi.fn(),
  cullingUpdate: vi.fn(),
  cullingGetStats: vi.fn(),
  cullingDestroy: vi.fn(),
  compassSetScaleParams: vi.fn(),
  spherePhase: "overview" as string,
  sphereOrient: vi.fn(() => true),
  perfUpdate: vi.fn(),
  perfFormat: vi.fn(),
  resolveAnchorHeight: vi.fn(),
  resolveAnchorHeightMeters: vi.fn(),
  knownAnchorHeightMeters: vi.fn(),
  clearAnchorHeights: vi.fn(),
}));

vi.mock("./browserRuntime", () => ({
  createEarthBrowserRuntime: mockState.createEarthBrowserRuntime,
}));

// The host assembly smoke test borrows public owner behavior. Only GPU/world
// construction is replaced: provider implementations remain qualified by owners.
vi.mock("@foss-earth/engine/layers", async importOriginal => ({
  ...await importOriginal<typeof import("@foss-earth/engine/layers")>(),
  createPoiTracking: () => ({
    setPois: vi.fn(), setSuspended: vi.fn(), enterTracking: vi.fn(),
    exitTracking: mockState.poiExitTracking, isTracking: vi.fn(() => false),
    getOrbitTarget: mockState.poiGetOrbitTarget, destroy: mockState.poiDestroy,
  }),
  createLayerRegistry: () => ({
    addLayer: mockState.registryAddLayer, removeLayer: mockState.registryRemoveLayer,
    destroy: mockState.registryDestroy,
  }),
}));

vi.mock("@foss-earth/engine/compass", async importOriginal => ({
  ...await importOriginal<typeof import("@foss-earth/engine/compass")>(),
  createOrbitCompass: () => ({
    update: mockState.compassUpdate, setMode: mockState.compassSetMode, setScaleParams: mockState.compassSetScaleParams,
    isMesh: vi.fn(() => false), destroy: mockState.compassDestroy,
  }),
}));

vi.mock("@foss-earth/engine/visualization", async importOriginal => ({
  ...await importOriginal<typeof import("@foss-earth/engine/visualization")>(),
  createHemisphereCulling: () => ({
    setCullables: vi.fn(), update: mockState.cullingUpdate,
    getStats: mockState.cullingGetStats, destroy: mockState.cullingDestroy,
  }),
}));

vi.mock("@foss-earth/renderer/diagnostics", async importOriginal => ({
  ...await importOriginal<typeof import("@foss-earth/renderer/diagnostics")>(),
  createPerformanceMetrics: () => ({
    update: mockState.perfUpdate, getSnapshot: vi.fn(), format: mockState.perfFormat,
  }),
}));

vi.mock("@foss-earth/engine/babylon", async importOriginal => ({
  ...await importOriginal<typeof import("@foss-earth/engine/babylon")>(),
  createAnchorHeightResolver: () => ({
    resolve: mockState.resolveAnchorHeight, resolveHeight: mockState.resolveAnchorHeightMeters, knownHeight: mockState.knownAnchorHeightMeters,
    setSample: vi.fn(), getCachedHeight: vi.fn(() => null), clear: mockState.clearAnchorHeights,
    setHeightOffset: vi.fn(), setTuning: vi.fn(),
  }),
}));

// The rectangle image pass draws on a real engine; image tabs have their own tests.
vi.mock("@foss-earth/sphere-image/babylon", async importOriginal => ({
  ...await importOriginal<typeof import("@foss-earth/sphere-image/babylon")>(),
  createRectangleSurfaceRenderer: () => ({ available: true, unavailableReason: null, addSurface: () => ({ dispose() {} }), dispose() {} }),
}));
vi.mock("./positionSeaLevel", () => ({
  createBrowserPositionSeaLevelPort: () => ({
    read: () => ({ baseMeters: 0 }), subscribe: () => () => {}, dispose: () => {},
  }),
}));

// Scene URL choice and loading-state publication use the actual public
// controller. The native image/mesh session has its own composition fixtures.
vi.mock("./sceneHost", async () => {
  const { createSceneController } = await import("@foss-earth/scenes/browser");
  return { createEarthSceneHost(options: import("./sceneHost").EarthSceneHostOptions) {
    const controller = createSceneController({ examples: options.examples, baseUrl: options.baseUrl,
      canvas: options.canvas, dragThresholdPx: () => 3,
      async load(url, callbacks) {
        const response = await fetch(url, { signal: callbacks.signal });
        await response.json();
        return { ok: false as const, errors: [{ path: "$", message: "The smoke fixture has no native viewer." }] };
      },
    });
    return { controller, panel: { element: document.createElement("div") },
      tabs: { sphere: document.createElement("div"), settings: document.createElement("div") },
      viewer: {
        onFrame: () => false,
        status: () => ({ phase: mockState.spherePhase }),
        face: (view: { headingDeg?: number; pitchDeg?: number }) => mockState.sphereOrient(view),
      }, renderer: null, media: null,
      headset: { state: "unavailable" as const, reason: "No headset in the smoke fixture.", presenting: false,
        subscribe: () => () => {}, enter: async () => {}, exit: async () => {}, viewport: () => null, dispose: () => {} },
      isCurrent: () => true, dispose: () => controller.destroy(),
    };
  } };
});

const viewState: GlobeViewState = {
  latDeg: 44.977753,
  lonDeg: -93.265011,
  headingDeg: 17,
  pitchDeg: 71,
  zoomMeters: 600,
};

/** A parameter's input inside a tab section's element. */
function parameterInput(section: HTMLElement | undefined, id: string): HTMLInputElement {
  const input = section?.querySelector<HTMLInputElement>(`[data-parameter="${id}"] input`);
  if (!input) throw new Error(`No control for ${id}`);
  return input;
}

function hudChoice(section: HTMLElement, id: string, mode: "on" | "auto" | "off"): HTMLInputElement {
  const input = section.querySelector<HTMLInputElement>(`[data-parameter="${id}"] input[value="${mode}"]`);
  if (!input) throw new Error(`No ${mode} choice for ${id}`);
  return input;
}

/** Debug, a section of the Renderer tab. */
function performanceSection(app: { rendererTab: HTMLElement }): HTMLElement {
  const element = app.rendererTab.querySelector<HTMLElement>('[data-section="renderer.performance"]');
  if (!element) throw new Error("No Debug section in the Renderer tab");
  return element;
}

function sectionElement(sections: readonly { id: string; element?: HTMLElement }[], id: string): HTMLElement {
  const element = sections.find(section => section.id === id)?.element;
  if (!element) throw new Error(`No section ${id}`);
  return element;
}

/** Stands in for the WindowOverlay the host mounts, recording what the toolbar asks of it. */
function fakeOverlay() {
  return { current: { openOrSelectTab: vi.fn(), toggleTab: vi.fn() } };
}

const activeApps = new Set<import("./createGlobeApp").GlobeAppHandle>();
afterEach(() => { for (const app of activeApps) app.destroy(); activeApps.clear(); });

async function createAppUnderTest(options: import("./createGlobeApp").GlobeAppOptions = {}) {
  const { createGlobeApp } = await import("./createGlobeApp");
  const root = document.createElement("div");
  document.body.append(root);
  const app = await createGlobeApp(root, options);
  activeApps.add(app);
  return { app, root };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.frameCallback = null;
  mockState.spherePhase = "overview";
  document.body.replaceChildren();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  // jsdom has no layout observer. Keep this host port explicit while the
  // shared toolbar observes the application-provided height callbacks.
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", vi.fn((media: string) => ({
    media, matches: media === "(pointer: fine)", onchange: null,
    addListener() {}, removeListener() {},
    addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true,
  })));
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ object: { sha: "8b0ab4ed380c4c57f87a1f0da8830e19e305df70" } }),
  })));

  mockState.getViewState.mockReturnValue(viewState);
  mockState.runtimeGetTileMetrics.mockReturnValue({ visibleTiles: 3, activeTiles: 5 });
  mockState.poiGetOrbitTarget.mockReturnValue(null);
  mockState.cullingUpdate.mockReturnValue({ total: 4, visible: 3, hidden: 1 });
  mockState.cullingGetStats.mockReturnValue({ total: 4, visible: 3, hidden: 1 });
  mockState.perfUpdate.mockReturnValue({
    fps: 60,
    frameMs: 16.7,
    p95FrameMs: 18.2,
    activeMeshes: 42,
    drawCalls: null,
    memoryMb: 43,
    tiles: { visibleTiles: 3, activeTiles: 5 },
    culling: { total: 4, visible: 3, hidden: 1 },
  });
  mockState.perfFormat.mockReturnValue("unused");
  mockState.resolveAnchorHeight.mockReturnValue({ x: 9, y: 0, z: 0 });
  mockState.resolveAnchorHeightMeters.mockReturnValue(264);
  mockState.knownAnchorHeightMeters.mockReturnValue(264);
  const runtime = {
    engine: {
      getFps: () => 60,
      getRenderingCanvas: () => null,
      getRenderWidth: () => 800,
      getRenderHeight: () => 600,
    },
    scene: {
      onAfterRenderObservable: { add: vi.fn(() => ({ id: "after-render" })), remove: vi.fn() },
      onBeforeRenderObservable: {
        add: vi.fn((callback: () => void) => {
          mockState.frameCallback = callback;
          return { id: "before-render" };
        }),
        remove: mockState.removeObserver,
      },
    },
    renderer: { mode: "webgl", requested: "auto", engine: { getInfo: () => ({ vendor: "mock", renderer: "gpu", version: "" }) } },
    onDeviceLost: () => () => {},
    onDeviceRestored: () => () => {},
    status: {
      mode: "raster-basemap",
      message: "USGS Imagery raster basemap active.",
      googleApiKeyProvided: false,
      rasterBaseMap: {
        id: "usgs-imagery",
        label: "USGS Imagery",
        provider: "USGS The National Map",
        protocol: "arcgis-tile",
        urlTemplate: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}",
        attribution: "USGS The National Map",
        attributionUrl: "https://www.usgs.gov/information-policies-and-instructions/acknowledging-or-crediting-usgs",
      },
      lastError: null,
    },
    geospatialCamera: {
      center: { x: 1, y: 0, z: 0 },
      globalPosition: { x: 2, y: 0, z: 0 },
      // On the equator, 600 m above the WGS84 ellipsoid.
      position: { x: 6_378_737, y: 0, z: 0 },
      radius: 600,
    },
    getViewState: mockState.getViewState,
    setViewState: mockState.setViewState,
    setOrbitMode: mockState.setOrbitMode,
    onNavigationChange: vi.fn(() => vi.fn()),
    getNavigationState: vi.fn(() => null),
    // Off, a session attaches nothing to the scene.
    frameProfile: createFrameProfileSession({ scene: {} as never, engine: { getCaps: () => ({}) } as never }),
    sky: { getEnvironment: () => null, subscribe: () => () => {} },
    setInputMode: mockState.setInputMode,
    setInputSensitivity: mockState.setInputSensitivity,
    configureOrbitTargetHeight: mockState.configureOrbitTargetHeight,
    getTileMetrics: mockState.runtimeGetTileMetrics,
    requestRender: vi.fn(),
    surface: { sample: vi.fn(() => null), revision: () => 0 },
    setMapClickPicker: vi.fn(),
    groundAtClient: vi.fn(() => null),
    showEarthAreas: vi.fn(),
    beginContinuous: vi.fn(),
    endContinuous: vi.fn(),
    setPaused: vi.fn(),
    isRendering: vi.fn(() => false),
    onActiveRenderChange: vi.fn(() => vi.fn()),
    getMapDownloadBytesPerSecond: vi.fn(() => 0),
    onMapDownloadRateChange: vi.fn(() => vi.fn()),
    isStreamingTiles: vi.fn(() => false),
    onTilesStreamingChange: vi.fn(() => vi.fn()),
    onDetailAdjusted: vi.fn(() => vi.fn()),
    setMapSource: vi.fn(),
    setTerrainSource: vi.fn(),
    getGoogleTerrainDetailState: vi.fn(() => null),
    setGoogleTerrainDetailTarget: vi.fn(),
    setRasterDetailTarget: vi.fn(),
    getRasterDetailFeedback: vi.fn(() => null),
    onRasterDetailFeedback: vi.fn(() => vi.fn()),
    subscribeStatus: vi.fn(() => vi.fn()),
    getGlobeAnchorRotation: vi.fn(() => true),
    setGlobeAnchorRotation: vi.fn(),
    destroy: mockState.runtimeDestroy,
  };
  mockState.createEarthBrowserRuntime.mockResolvedValue({
    runtime,
    composition: { sky: { setTimePreview: vi.fn(), getPresentedUtcMs: () => null } },
    clock: { nowMs: () => performance.now() },
    native: { canvasDevice: {} },
    broker: { pools: { subscribeAvailable: () => () => {} } },
    cache: { inspect: vi.fn(async () => ({ available: false, entries: [], bytes: 0, maxBytes: 0, hits: 0, browserRequests: [] })), clear: vi.fn(async () => {}) },
  });
});

describe("createGlobeApp smoke behavior", () => {
  it("selects an area from corners of latitude and longitude", async () => {
    const { app } = await createAppUnderTest();
    expect(app.areaTab.querySelector("[data-earth-area=add-corner]")?.getAttribute("aria-label")).toBe("Add corner");
    const lat = app.areaTab.querySelector<HTMLInputElement>("[data-earth-area=lat]")!;
    const lon = app.areaTab.querySelector<HTMLInputElement>("[data-earth-area=lon]")!;
    lat.value = "44.98";
    lon.value = "-93.26";
    app.areaTab.querySelector<HTMLButtonElement>("[data-earth-area=add-typed]")!.click();
    expect(app.earthAreas.snapshot().areas[0]?.points).toEqual([{ latDeg: 44.98, lonDeg: -93.26 }]);
    expect(app.areaTab.textContent).toContain("44.98000°N");
    const height = app.areaTab.querySelector<HTMLInputElement>("[data-earth-area=height]")!;
    height.value = "80";
    height.dispatchEvent(new Event("change"));
    expect(app.earthAreas.snapshot().areas[0]?.heightMeters).toBe(80);
  });

  it("resizes the log from one edge, both while centered between two docks, and keeps its preferred width on a phone", async () => {
    await createAppUnderTest();
    const log = document.getElementById("app-log")!;
    const grip = log.querySelector<HTMLElement>(".game-log__resize")!;
    const originalMode = document.documentElement.dataset.dockLayout;
    log.getBoundingClientRect = () => ({ left: 12, top: 12, width: 240, height: 140, right: 252, bottom: 152, x: 12, y: 12, toJSON() {} });
    try {
      for (const [mode, expectedWidth] of [["dual", 320], ["columns", 280], ["stacked", 280], [undefined, 280]] as const) {
        if (mode === undefined) delete document.documentElement.dataset.dockLayout;
        else document.documentElement.dataset.dockLayout = mode;
        grip.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: 252, clientY: 152, pointerId: 1 }));
        grip.dispatchEvent(new PointerEvent("pointermove", { button: 0, clientX: 292, clientY: 152, pointerId: 1 }));
        grip.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: 292, clientY: 152, pointerId: 1 }));
        expect(log.style.width).toBe(`${expectedWidth}px`);
      }
    } finally {
      if (originalMode === undefined) delete document.documentElement.dataset.dockLayout;
      else document.documentElement.dataset.dockLayout = originalMode;
    }
  });

  it("gives Bug report one tab and a toolbar toggle while Diagnostics retains only its report tools", async () => {
    const overlay = fakeOverlay();
    const { app, root } = await createAppUnderTest({ overlayApiRef: overlay, issueReporter: { repository: "foss-earth/foss-earth.github.io" } });
    const bugButton = root.querySelector<HTMLButtonElement>("#bugReportButton")!;
    expect(bugButton.querySelector("svg")).not.toBeNull();
    expect(bugButton.textContent).not.toContain("🐞");
    try {
      const diagnostics = sectionElement(app.settingsSections, "diagnostics");
      expect(diagnostics.textContent).toContain("Copy report");
      expect(diagnostics.querySelector('[name="title"]')).toBeNull();
      expect(diagnostics.textContent).not.toContain("Report bug");
      expect(app.bugReportTab.querySelector('[name="title"]')).not.toBeNull();
      expect(app.bugReportTab.querySelector(".foss-earth-issue-report")).toBeNull();
      const description = app.bugReportTab.querySelector<HTMLTextAreaElement>('[name="description"]')!;
      expect(description.value).toBe("");
      bugButton.click();
      expect(overlay.current.toggleTab).toHaveBeenCalledWith("bug-report");
      app.onBugReportShow();
      await vi.waitFor(() => expect(app.bugReportTab.querySelector('[role="tab"][data-file="renderer.txt"]')).not.toBeNull());
      app.bugReportTab.querySelector<HTMLButtonElement>('[role="tab"][data-file="renderer.txt"]')!.click();
      expect(app.bugReportTab.querySelector("pre")?.textContent).toContain("Renderer: webgl");
      const viewer = app.bugReportTab.querySelector(".foss-earth-issue-report");
      description.value = "Reviewed report";
      app.onBugReportShow();
      expect(description.value).toBe("Reviewed report");
      expect(app.bugReportTab.querySelector(".foss-earth-issue-report")).toBe(viewer);
    } finally { app.destroy(); }
    overlay.current.toggleTab.mockClear();
    bugButton.click();
    expect(overlay.current.toggleTab).not.toHaveBeenCalled();
  });

  it("boots the raster basemap shell and updates HUD/perf state on the frame callback", async () => {
    const { root, app } = await createAppUnderTest();

    expect(mockState.createEarthBrowserRuntime).toHaveBeenCalledWith(
      expect.any(HTMLCanvasElement),
      expect.objectContaining({ googleApiKey: null }),
    );
    expect(root.querySelector(".map-source-hud .map-source-label")?.textContent).toBe("USGS Imagery");
    const renderer = root.querySelector<HTMLElement>("#rendererModePill")!;
    expect(renderer.dataset.renderState).toBe("idle");
    expect(renderer.matches(".hud-chip--good, .hud-chip--bad, .is-rendering")).toBe(false);
    const inputModeControl = root.querySelector<HTMLElement>("#inputModeButton")?.closest<HTMLElement>(".input-mode-control");
    expect(inputModeControl).not.toBeNull();
    expect([
      root.querySelector<HTMLElement>("#northButton")!.style.order,
      root.querySelector<HTMLElement>("#helpButton")!.style.order,
      inputModeControl!.style.order,
      root.querySelector<HTMLElement>("#fullscreenButton")!.style.order,
      renderer.style.order,
      root.querySelector<HTMLElement>("#hudStatus")!.style.order,
      root.querySelector<HTMLElement>("#themeButton")!.style.order,
      root.querySelector<HTMLElement>("#settingsButton")!.style.order,
      root.querySelector<HTMLElement>("#bugReportButton")!.style.order,
    ]).toEqual(["0", "1", "2", "3", "4", "5", "6", "8", "7"]);
    // Which version runs is its own tab, About, no longer a section of Settings.
    expect(app.settingsSections.map(section => section.id)).not.toContain("about");
    const aboutLines = () => [...app.aboutTab.querySelectorAll(".foss-earth-about__app .foss-earth-about__line")].map(line => line.textContent);
    // The test page carries no description, so the build's commits come from its config.
    expect(aboutLines()).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Built \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$/),
      expect.stringMatching(/^Source: [\w.-]+$/),
      expect.stringMatching(/^Bundle: (dev|[\w.]+-[\w-]{8}\.js)$/),
    ]));
    // The host visibility port opens About; the owner does not poll a hidden tab.
    app.onTabVisibility("about", true);
    await vi.waitFor(() => {
      expect(aboutLines()).toContain("Site's latest deploy: 8b0ab4ed380c");
    });
    expect(mockState.configureOrbitTargetHeight).toHaveBeenCalledWith({
      resolveSurfaceHeightMeters: mockState.knownAnchorHeightMeters,
      initialOffsetMeters: 0,
    });

    mockState.frameCallback?.();

    expect(root.querySelector("#hudStatus")?.textContent).toBe("44.9778°N 93.2650°W 600m ASL h017° p71° z600m");
    expect(root.querySelector("#hudStatus svg")).toBeNull();
    expect(Array.from(root.querySelectorAll("#perfMetricsPill .perf-chip")).map((el) => el.textContent)).toEqual([
      "60fps",
    ]);
    expect(root.querySelector('#perfMetricsPill [data-perf-metric="activeMeshes"]')).toBeNull();
    expect(root.querySelector('#perfMetricsPill [data-perf-metric="tiles"]')).toBeNull();
    expect(root.querySelector('#perfMetricsPill [data-perf-metric="memory"]')).toBeNull();
    expect(mockState.resolveAnchorHeight).toHaveBeenCalledWith({ x: 1, y: 0, z: 0 });
    expect(mockState.compassSetMode).toHaveBeenCalledWith("horizon");
    expect(mockState.compassUpdate).toHaveBeenCalledWith({ x: 9, y: 0, z: 0 }, 600, { x: 6_378_737, y: 0, z: 0 });
    const browserData = app.browserDataTab;
    expect(browserData.querySelector<HTMLInputElement>('input[name="keepApiKeys"]')?.checked).toBe(true);
    expect(browserData.textContent).toContain("Google Maps and CARTO");
    const review = browserData.querySelector("a");
    expect(review?.textContent).toBe("Clear browser data");
    expect(review?.getAttribute("href")).toContain("resetBrowserData=1");
    expect(review?.getAttribute("href")).not.toContain("keepApiKeys");
  });

  it("leaves the hidden POI exit button untouched in frames without a tracked place", async () => {
    const { root } = await createAppUnderTest();
    const button = root.querySelector<HTMLButtonElement>("#poiExitBtn")!;
    const observer = new MutationObserver(() => {});
    observer.observe(button, { attributes: true });
    mockState.frameCallback?.();
    mockState.frameCallback?.();
    expect(button.hidden).toBe(true);
    // Chrome restyles the page for each `hidden = true`, even on a hidden element.
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });

  it("keeps the FPS chip mounted across frame updates so its animation can advance", async () => {
    const { root } = await createAppUnderTest();
    mockState.frameCallback?.();
    const group = root.querySelector("#perfMetricsPill")!;
    const fps = group.querySelector('[data-perf-metric="fps"]');
    expect(fps).not.toBeNull();
    const number = fps!.querySelector(".perf-chip__value");
    const unit = fps!.querySelector(".perf-chip__unit");
    expect(number?.textContent).toBe("60");
    expect(unit?.textContent).toBe("fps");
    const observer = new MutationObserver(() => {});
    observer.observe(group, { childList: true });
    const snapshot = mockState.perfUpdate.mock.results.at(-1)?.value;
    mockState.perfUpdate.mockReturnValueOnce({ ...snapshot, fps: 45 });
    mockState.frameCallback?.();
    expect(group.querySelector('[data-perf-metric="fps"]')).toBe(fps);
    expect(fps?.textContent).toBe("45fps");
    expect(fps?.querySelector(".perf-chip__value")).toBe(number);
    expect(fps?.querySelector(".perf-chip__unit")).toBe(unit);
    expect(fps?.getAttribute("aria-label")).toBe("FPS: 45");
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });

  it("shows a picture's fixed capture and live look, then restores globe readings on exit", async () => {
    const overlay = fakeOverlay();
    const { root, app } = await createAppUnderTest({ overlayApiRef: overlay });
    const controllerState = app.scenes.state();
    const entry = {
      id: "picture", title: "Picture", description: null, supported: true, message: null,
      placement: "placed", preview: "ready", marker: null,
      capture: { latitudeDeg: 45, longitudeDeg: -94, heightMeters: 275, horizontalAccuracyMeters: null },
      pose: null, attribution: null, previewDetail: null, images: [], links: [],
    } satisfies SceneStatus["entries"][number];
    let status: SceneStatus | null = {
      sceneId: "fixture", revision: "1", title: "Fixture", generation: 1, hovered: null,
      phase: "immersive", active: entry.id, target: null,
      view: { headingDeg: 350, pitchDeg: -12, verticalFovDeg: 75 },
      entries: [entry], groups: [], layers: [], credits: [], overview: "none", warnings: [],
      renderingAvailable: true, unavailableReason: null, lastError: null,
    };
    vi.spyOn(app.scenes, "state").mockImplementation(() => ({ ...controllerState, status }));
    const hud = root.querySelector<HTMLElement>("#hudStatus")!;
    mockState.frameCallback?.();
    expect(hud.textContent).toBe("45.0000°N 94.0000°W 275m ASL h350° p-12° FOV 75°");
    expect(hud.hidden).toBe(false);
    expect(hud.getAttribute("aria-label")).toBe("Picture position and view");
    expect(hud.title).toContain("vertical field of view");
    hud.click();
    expect(overlay.current.openOrSelectTab).toHaveBeenCalledWith("panorama");
    expect(overlay.current.toggleTab).not.toHaveBeenCalled();

    // The orbit camera moves too, but is unrelated to the picture's readout.
    mockState.getViewState.mockReturnValue({ ...viewState, latDeg: 10, lonDeg: 20, headingDeg: 80, pitchDeg: 40, zoomMeters: 2000 });
    status = { ...status, view: { headingDeg: 25, pitchDeg: 8, verticalFovDeg: 42 } };
    mockState.frameCallback?.();
    expect(hud.textContent).toBe("45.0000°N 94.0000°W 275m ASL h025° p08° FOV 42°");
    mockState.getViewState.mockReturnValue(null);
    mockState.frameCallback?.();
    expect(hud.textContent).toBe("45.0000°N 94.0000°W 275m ASL h025° p08° FOV 42°");

    // Missing capture height stays unknown even with a valid orbit-camera eye.
    status = { ...status, entries: [{ ...entry, capture: { ...entry.capture, heightMeters: null } }] };
    mockState.frameCallback?.();
    expect(hud.textContent).toBe("45.0000°N 94.0000°W —m ASL h025° p08° FOV 42°");
    expect(hud.querySelector<HTMLElement>("[data-position-part=altitude]")?.title).toBe("Height is unknown.");

    status = null;
    mockState.getViewState.mockReturnValue(viewState);
    mockState.frameCallback?.();
    expect(hud.textContent).toBe("44.9778°N 93.2650°W 600m ASL h017° p71° z600m");
    expect(hud.getAttribute("aria-label")).toBe("Position readout");
    expect(hud.title).toContain("Location tab");
    hud.click();
    expect(overlay.current.toggleTab).toHaveBeenCalledWith("location");
  });

  it("toggles hidden performance metrics from settings", async () => {
    const { root, app } = await createAppUnderTest();
    const toolbar = sectionElement(app.interfaceSections, "toolbar");
    const activeMeshesInput = hudChoice(toolbar, "interface.performanceHud.activeMeshes", "on");
    const tilesInput = hudChoice(toolbar, "interface.performanceHud.tiles", "on");

    expect(activeMeshesInput?.checked).toBe(false);
    expect(tilesInput?.checked).toBe(false);

    mockState.frameCallback?.();
    expect(root.querySelector('#perfMetricsPill [data-perf-metric="activeMeshes"]')).toBeNull();
    expect(root.querySelector('#perfMetricsPill [data-perf-metric="tiles"]')).toBeNull();

    if (activeMeshesInput) activeMeshesInput.checked = true;
    activeMeshesInput?.dispatchEvent(new Event("change", { bubbles: true }));
    if (tilesInput) tilesInput.checked = true;
    tilesInput?.dispatchEvent(new Event("change", { bubbles: true }));

    const meshes = root.querySelector<HTMLElement>('#perfMetricsPill [data-perf-metric="activeMeshes"]');
    expect(meshes?.firstElementChild?.tagName).toBe("svg");
    expect(meshes?.querySelector(".perf-chip__value")?.textContent).toBe("42");
    expect(meshes?.getAttribute("aria-label")).toBe("Active meshes: 42");
    expect(Array.from(root.querySelectorAll("#perfMetricsPill .perf-chip")).map((el) => el.textContent)).toContain("3/5t");
    expect(root.querySelector<HTMLElement>('#perfMetricsPill [data-perf-metric="activeMeshes"]')?.title).toBe(
      "Babylon meshes currently active in the scene.",
    );
  });

  it("toggles a tab from each toolbar button, and pops up no menu", async () => {
    const overlay = fakeOverlay();
    const { root } = await createAppUnderTest({ overlayApiRef: overlay });

    for (const [button, tab] of [
      ["#settingsButton", "settings"],
      ["#inputModeButton", "controls"],
      ["#hudStatus", "location"],
      ["#rendererModePill", "renderer"],
      [".map-source-hud__provider", "basemap"],
    ]) {
      root.querySelector<HTMLButtonElement>(button)!.click();
      expect(overlay.current.toggleTab).toHaveBeenLastCalledWith(tab);
    }
    expect(overlay.current.toggleTab).toHaveBeenCalledTimes(5);
    expect(root.querySelector("#hudStatus")).toBeInstanceOf(HTMLButtonElement);
    expect(root.querySelector('[role="menu"]')).toBeNull();
    expect(root.querySelector("[aria-haspopup]")).toBeNull();
  });

  it("offers the basemap and elevation choice in a Basemap tab", async () => {
    const { app } = await createAppUnderTest();
    // A radio only reports a change while it is in the document, as it is once the tab is open.
    document.body.append(app.basemapTab);
    const checked = (name: string) => app.basemapTab.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value;

    expect(checked("foss-earth-map-source")).toBe("usgs-imagery");
    expect(app.basemapTab.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Elevation"]')!.hidden).toBe(false);
    // Detail has its one home in the Map tab, beside the basemap choice.
    expect(app.basemapTab.querySelectorAll('[aria-label="Detail"]')).toHaveLength(1);

    // Choosing saves the parameter, which the runtime follows, and writes it to the address bar.
    window.history.replaceState(null, "", "/?tiles=usgs-topo&scene=campus");
    const google = app.basemapTab.querySelector<HTMLInputElement>('input[name="foss-earth-map-source"][value="google"]')!;
    google.click();
    const { getAppSettings } = await import("../settings/appSettings");
    expect(getAppSettings().get("map.source.basemap")).toBe("google");
    expect(window.location.search).toBe("?scene=campus&mapSource=google");

    const terrarium = app.basemapTab.querySelector<HTMLInputElement>('input[name="foss-earth-elevation-source"][value="aws-terrarium"]')!;
    terrarium.click();
    expect(getAppSettings().get("map.source.elevation")).toBe("aws-terrarium");
    expect(window.location.search).toBe("?scene=campus&mapSource=google&elevationSource=aws-terrarium");
    // Keys and the map cache have their homes in the same tab.
    expect(app.basemapTab.querySelector('[data-parameter="map.source.googleKey"]')).not.toBeNull();
    expect(app.basemapTab.querySelector(".foss-earth-map-cache-section")).not.toBeNull();
    expect([...app.basemapTab.querySelectorAll(".foss-earth-panel-section__title")].map(title => title.textContent).slice(0, 6)).toEqual([
      "Source", "Detail", "Automatic adjustment", "Loading and memory", "Imagery selection", "Terrain selection",
    ]);
  });

  it("saves a previously absent Google key through the Basemap tab without rebuilding the host", async () => {
    const { app } = await createAppUnderTest();
    document.body.append(app.basemapTab);
    const { getAppSettings } = await import("../settings/appSettings");
    const settings = getAppSettings();
    expect(settings.get("map.source.googleKey")).toBe("");
    const row = app.basemapTab.querySelector<HTMLElement>('[data-parameter="map.source.googleKey"]')!;
    const input = row.querySelector<HTMLInputElement>('input[type="password"]')!;
    input.value = "  saved-fixture-key  ";
    [...row.querySelectorAll("button")].find(button => button.textContent === "Save")!.click();

    expect(settings.get("map.source.googleKey")).toBe("saved-fixture-key");
    expect(row.textContent).not.toContain("Applies when the app next starts");
    expect(input.value).toBe("");
    const google = app.basemapTab.querySelector<HTMLInputElement>('input[name="foss-earth-map-source"][value="google"]')!;
    google.click();
    expect(settings.get("map.source.basemap")).toBe("google");
    expect(window.location.search).toBe("?mapSource=google");
    expect(mockState.createEarthBrowserRuntime).toHaveBeenCalledOnce();
    expect(mockState.runtimeDestroy).not.toHaveBeenCalled();
    // The Engine owner tests the real credential/source activation; this
    // fixture replaces world construction and proves only host UI composition.
  });

  it("mounts the map detail rail, provider and attribution in the bar end slot", async () => {
    const { root } = await createAppUnderTest();
    const bar = root.querySelector(".hud-bar")!;
    const end = bar.lastElementChild!;
    expect(end.id).toBe("mapSourceSlot");
    const chip = end.querySelector(".map-source-hud__chip")!;
    // Windows on the screen's edges by default: the rail is part of the basemap's chip.
    expect(Array.from(chip.children, (child) => child.className)).toEqual([
      "map-detail-control is-unavailable is-distribution",
      "map-source-hud__provider",
      "map-source-hud__credit",
    ]);
    expect(chip.querySelector(".map-source-hud__provider")!.firstElementChild!.className).toBe("map-download-speed");
    const credit = chip.querySelector<HTMLAnchorElement>(".map-source-hud__credit")!;
    expect(credit.href).toContain("usgs.gov");
    expect(credit.target).toBe("_blank");
    const rail = chip.firstElementChild!;
    // The rail stays still while the renderer reports no raster detail.
    expect(rail.querySelector<HTMLInputElement>("input")!.disabled).toBe(true);
    expect(root.textContent).not.toContain("Terrain attribution");

    // Inset windows: the rail stands beside the chip.
    const { getAppSettings } = await import("../settings/appSettings");
    const settings = getAppSettings();
    settings.set(WORLD_EDGES_ID, false);
    expect(chip.previousElementSibling).toBe(rail);
    settings.reset(WORLD_EDGES_ID);
    expect(chip.firstElementChild).toBe(rail);
  });

  it("keeps map controls compact until the user opts into the expanded layout", async () => {
    const { app, root } = await createAppUnderTest();
    const { getAppSettings } = await import("../settings/appSettings");
    const settings = getAppSettings();
    const id = "interface.mapHud.layout";
    const group = root.querySelector<HTMLElement>(".map-source-hud")!;
    const slot = root.querySelector<HTMLElement>("#mapSourceSlot")!;
    const input = group.querySelector<HTMLInputElement>(".map-detail-control__slider")!;
    const originalValue = input.value;
    expect(settings.get(id)).toBe("compact");
    expect(settings.get("interface.mapHud.join")).toBe("off");
    expect(sectionElement(app.interfaceSections, "toolbar").querySelectorAll(`[data-parameter="interface.mapHud.join"]`)).toHaveLength(1);
    expect(settings.get("interface.toolbar.bottomClearance")).toBe(false);
    expect(document.documentElement.hasAttribute("data-hud-home-clearance")).toBe(false);
    expect(sectionElement(app.interfaceSections, "toolbar").querySelector(`[data-parameter="interface.toolbar.bottomClearance"]`)).not.toBeNull();
    settings.set("interface.toolbar.bottomClearance", true);
    expect(document.documentElement.hasAttribute("data-hud-home-clearance")).toBe(true);
    settings.reset("interface.toolbar.bottomClearance");
    expect(document.documentElement.hasAttribute("data-hud-home-clearance")).toBe(false);
    expect(settings.get("interface.toolbar.activityOutline")).toBe("still");
    expect(document.documentElement.dataset.hudActivity).toBe("still");
    expect(sectionElement(app.interfaceSections, "toolbar").querySelector(`[data-parameter="interface.toolbar.activityOutline"]`)).not.toBeNull();
    settings.set("interface.toolbar.activityOutline", "spinning");
    expect(document.documentElement.hasAttribute("data-hud-activity")).toBe(false);
    settings.reset("interface.toolbar.activityOutline");
    expect(document.documentElement.dataset.hudActivity).toBe("still");
    expect(group.dataset.mapHudLayout).toBe("compact");
    expect(slot.classList.contains("hud-bar-end")).toBe(true);
    expect(sectionElement(app.interfaceSections, "toolbar").querySelectorAll(`[data-parameter="${id}"]`)).toHaveLength(1);
    expect(app.basemapTab.querySelector(`[data-parameter="${id}"]`)).toBeNull();
    settings.set(id, "expanded");
    expect(group.dataset.mapHudLayout).toBe("expanded");
    expect(group.querySelector(".map-detail-control__slider")).toBe(input);
    expect(input.value).toBe(originalValue);
    settings.reset(id);
    expect(group.dataset.mapHudLayout).toBe("compact");
  });

  it("says in the log why the globe draws with WebGL, as on a phone against the dev server's address", async () => {
    const resolved = await mockState.createEarthBrowserRuntime() as { runtime: { renderer: Record<string, unknown> } };
    Object.assign(resolved.runtime.renderer, { fallbackReason: "WebGPUEngine.IsSupportedAsync returned false",
      diagnostics: { navigatorGpuPresent: false, isSupportedAsyncResult: false, isSecureContext: false } });
    await createAppUnderTest();
    expect(document.getElementById("app-log")!.textContent).toContain("The globe draws with WebGL, because WebGPU needs a secure page (HTTPS or localhost), and this one is not.");
  });

  it("offers the renderer choice in a Renderer tab, and nowhere else", async () => {
    const { app, root } = await createAppUnderTest();

    expect(app.rendererTab.textContent).toContain("Running on WebGL, chosen automatically.");
    expect(app.rendererTab.querySelector<HTMLInputElement>("input:checked")?.value).toBe("auto");
    expect(root.querySelector("#settingsRendererLine")).toBeNull();
    // What the renderer draws, and how often, have their controls in the same tab.
    for (const id of ["renderer.resolutionScale", "renderer.antialias", "renderer.frameRateCap", "renderer.clipping", "renderer.clipping.fixed"]) {
      expect(app.rendererTab.querySelector(`[data-parameter="${id}"]`), id).not.toBeNull();
    }
  });

  it("toggles globe anchor rotation pan from Controls → Camera", async () => {
    const { app } = await createAppUnderTest();
    const toggle = parameterInput(sectionElement(app.controlsSections, "camera"), "input.globeAnchorRotation");
    const setGlobeAnchorRotation = vi.mocked(app.runtime.setGlobeAnchorRotation);

    expect(toggle?.checked).toBe(true);
    if (toggle) toggle.checked = false;
    toggle?.dispatchEvent(new Event("change", { bubbles: true }));

    expect(setGlobeAnchorRotation).toHaveBeenCalledWith(false);
  });

  it("keeps repeated adjustments in one live Basemap reading without expanding the log", async () => {
    const { app } = await createAppUnderTest();
    const adjusted = vi.mocked(app.runtime.onDetailAdjusted).mock.calls[0][0];
    const reading = app.basemapTab.querySelector<HTMLElement>('[data-settings-section="basemap/auto"] [data-role="detail-adjustment"]')!;
    const log = document.getElementById("app-log")!;
    const before = log.textContent;
    expect(reading.hidden).toBe(true);
    for (let at = 0; at < 100; at++) {
      adjusted({ at, from: 0, to: 0.25, meanFrameMs: 23.14, goalMs: 16.7 });
      expect(reading.textContent).toContain("0.25 levels coarser · 23.1 ms average / 16.7 ms goal");
      adjusted({ at, from: 0.25, to: 0, meanFrameMs: 12, goalMs: 16.7 });
    }
    expect(reading.hidden).toBe(false);
    expect(reading.textContent).toContain("0.25 levels finer · 12.0 ms average / 16.7 ms goal");
    expect(log.textContent).toBe(before);
  });

  it("keeps routine page-table pressure and recovery out of the log", async () => {
    const { app } = await createAppUnderTest();
    const text = () => document.getElementById("app-log")!.textContent;
    const before = text();
    const report = (feedback: Record<string, unknown>) => {
      vi.mocked(app.runtime.getRasterDetailFeedback).mockReturnValue({
        support: "ready", pending: false, limits: [], effectiveTarget: null, source: { id: "usgs-imagery", version: "1", label: "USGS Imagery" }, constraints: [], ...feedback,
      });
      for (const [listener] of vi.mocked(app.runtime.onRasterDetailFeedback).mock.calls) listener();
    };
    const tables = { cause: "page-tables", parameter: "map.imagery.pageTablePatches", configured: 16, effective: 16, needed: 20, patches: 4 } as const;
    report({ pending: true, limits: ["backend", "loading"], constraints: [tables] });
    expect(text()).not.toContain("page tables");
    report({ limits: ["backend"], constraints: [tables] });
    expect(text()).toBe(before);
    report({ limits: [], constraints: [] });
    expect(text()).toBe(before);
  });

  it("says what is wrong with the map only while it is, and nothing about a 2D basemap still starting", async () => {
    const { app } = await createAppUnderTest();
    const logged = () => [...document.querySelectorAll(".game-log__line")].map(line => line.textContent ?? "").join("\n");
    const onStatusChange = mockState.createEarthBrowserRuntime.mock.calls[0][1].onStatusChange as (status: typeof app.runtime.status) => void;
    const ready = app.runtime.status;
    // Until the 2D basemap is up, the runtime reports fallback mode.
    onStatusChange({ ...ready, mode: "fallback", message: "Fallback mode active.", googleApiKeyProvided: true });
    expect(logged()).not.toContain("Fallback mode active");
    onStatusChange({ ...ready, lastError: "HTTP 503 (https://tile.example/1/2/3.png)" });
    expect(logged()).toContain("USGS Imagery is active, but some tiles failed to load: HTTP 503");
    onStatusChange({ ...ready, lastError: null });
    expect(logged()).not.toContain("some tiles failed to load");
    // Without a 2D basemap, fallback mode is the map there is.
    onStatusChange({ ...ready, mode: "fallback", rasterBaseMap: null, googleApiKeyProvided: true });
    expect(logged()).toContain("Fallback mode active.");
    onStatusChange(ready);
    expect(logged()).not.toContain("Fallback mode active");
  });

  it("splits its sections between the Controls, UI, Renderer and Settings tabs, with About a tab of its own", async () => {
    const { app } = await createAppUnderTest();

    expect(app.controlsSections.map(({ id, title, defaultOpen }) => [id, title, defaultOpen])).toEqual([
      ["input-method", "Input method", true],
      ["camera", "Camera", false],
      ["orbit", "Orbit", false],
      ["mouse", "Mouse and trackpad", false],
      ["touch", "Touch", false],
      ["controller", "Controller", false],
    ]);
    // The camera's limits and each device's rates have their controls there.
    const controls = (id: string) => [...sectionElement(app.controlsSections, id).querySelectorAll("[data-parameter]")]
      .map(element => element.getAttribute("data-parameter"));
    expect(controls("camera")).toEqual(expect.arrayContaining([
      "camera.fieldOfView", "camera.pitchLimits", "camera.zoomLimits", "camera.inertiaDecay", "input.globeAnchorRotation", "visualization.compass.heightOffset",
      "camera.safeSpace", "camera.safeSpace.acceleration", "camera.safeSpace.clearance",
      "camera.unifiedInertia", "camera.panForce", "camera.orbitForce", "camera.zoomForce", "camera.orbitInPlace",
    ]));
    expect(controls("mouse")).toEqual(expect.arrayContaining(["input.mouse.orbitRate", "input.mouse.dragThreshold", "input.wheel.zoomRate"]));
    expect(controls("touch")).toEqual(expect.arrayContaining(["input.touch.orbitRate", "input.touch.panRate", "input.touch.zoomExponent"]));
    expect(controls("controller")).toContain("input.gamepad.deadzone");
    expect(app.interfaceSections.map(({ id, title }) => [id, title])).toEqual([["safe-area", "Safe area"], ["compass", "Compass"], ["toolbar", "Toolbar"], ["position", "Position readout"], ["log", "Log"]]);
    expect([...app.interfaceSections[0]!.element.querySelectorAll("[data-parameter]")].map(element => element.getAttribute("data-parameter"))).toEqual([
      "camera.safeAreaIndicator.fade", "camera.safeAreaIndicator.fadeOut", "camera.safeAreaIndicator.hold",
    ]);
    expect([...app.interfaceLead.querySelectorAll("[data-settings-section]")].map(element => element.getAttribute("data-settings-section"))).toEqual([
      "interface/theme", "interface/text", "interface/windows",
    ]);
    expect([...app.interfaceLead.querySelectorAll("[data-settings-section=\"interface/text\"] [data-parameter]")].map(element => element.getAttribute("data-parameter"))).toEqual([
      "interface.text.font", "interface.text.size", "interface.padding.scale",
    ]);
    expect([app.locationSearchSection.id, app.locationSearchSection.title, app.locationSearchSection.defaultOpen]).toEqual(["search", "Search", false]);
    expect([...app.locationSearchSection.element.querySelectorAll("[data-parameter]")].map(element => element.getAttribute("data-parameter"))).toEqual([
      "search.cacheDuration", "search.cacheEntries", "search.timeout",
    ]);
    expect(app.settingsSections.map(({ id, title }) => [id, title])).toEqual([
      ["presets", "Presets"],
      ["saved-settings", "Saved settings"],
      ["app-files", "App files"],
      ["diagnostics", "Diagnostics"],
    ]);
    expect(app.aboutTab.classList.contains("foss-earth-about")).toBe(true);
    // The Renderer tab's everyday controls are on the tab itself, and it ends with Debug.
    const rendererSections = [...app.rendererTab.querySelectorAll<HTMLElement>("[data-section]")].map(element => element.dataset.section);
    expect(rendererSections).toEqual(["renderer.main", "renderer.clipping", "renderer.experiments", "renderer.performance"]);
    // Street lights live on the Earth tab; Sky holds atmosphere, night, ground and exposure; time is the Date and time tab's two dials.
    const earthSections = [...app.earthTab.querySelectorAll<HTMLElement>("[data-section]")].map(element => element.dataset.section);
    expect(earthSections).toEqual(["earth.nightLights"]);
    expect(app.earthTab.querySelector('[data-section="earth.nightLights"] summary')?.textContent).toBe("Street lights");
    expect(app.earthTab.querySelector("[data-night-lights-exposure-curve]")).not.toBeNull();
    const skySections = [...app.skyTab.querySelectorAll<HTMLElement>("[data-section]")].map(element => element.dataset.section);
    expect(skySections).toEqual(["sky.atmosphere", "sky.night", "sky.surface", "sky.exposure"]);
    expect(app.skyTab.querySelector("[data-night-lights-exposure-curve]")).toBeNull();
    expect(app.timeTab.querySelector('[data-settings-section="time/instant"]')).not.toBeNull();
    expect(app.timeTab.querySelectorAll(".foss-earth-dial")).toHaveLength(2);
    const performance = performanceSection(app);
    expect(performance.querySelector('[data-parameter^="interface.performanceHud."]')).toBeNull();
    expect(performance.querySelector('[data-parameter="visualization.compass.radius"]')).toBeNull();
    const compass = sectionElement(app.interfaceSections, "compass");
    const mode = compass.querySelector<HTMLInputElement>('[data-parameter="visualization.compass.mode"] input[type="range"]');
    expect(mode?.getAttribute("aria-valuetext")).toBe("Horizon");
    expect(compass.querySelector('[data-parameter="visualization.compass.radius"]')).toBeNull();
    if (mode) {
      mode.value = "0";
      mode.dispatchEvent(new Event("input", { bubbles: true }));
    }
    expect(compass.querySelectorAll('[data-parameter="visualization.compass.radius"] input[type="range"]')).toHaveLength(2);
    expect(compass.querySelectorAll('[data-parameter="visualization.compass.distance"] input[type="range"]')).toHaveLength(2);
    const toolbar = sectionElement(app.interfaceSections, "toolbar");
    for (const { id: metric } of PERFORMANCE_METRIC_DEFINITIONS) {
      expect(toolbar.querySelector(`[data-parameter="interface.performanceHud.${metric}"]`)).not.toBeNull();
    }
    // Every section can list all its parameters.
    expect(performance.querySelector(".foss-earth-parameter-section__toggle")).not.toBeNull();
  });

  it("offers the toolbar buttons for fitting until one is hidden in UI → Toolbar, and remembers it", async () => {
    const first = await createAppUnderTest();
    for (const id of ["helpButton", "settingsButton", "themeButton"]) {
      expect(first.root.querySelector<HTMLElement>(`#${id}`)!.hidden).toBe(false);
    }
    expect(first.root.querySelector<HTMLElement>(".input-mode-control")!.hidden).toBe(false);

    // Radio choices are mounted as they are once the tab is open.
    document.body.append(sectionElement(first.app.interfaceSections, "toolbar"));
    const toolbar = sectionElement(first.app.interfaceSections, "toolbar");
    expect(hudChoice(toolbar, "interface.toolbar.help", "auto").checked).toBe(true);
    const help = hudChoice(toolbar, "interface.toolbar.help", "off");
    help.click();
    expect(first.root.querySelector("#helpButton")!.hasAttribute("data-hud-choice-hidden")).toBe(true);
    expect(JSON.parse(window.localStorage.getItem("foss-earth.settings.v1")!).values).toMatchObject({ "interface.toolbar.help": "off" });
    first.app.destroy();

    const { resetAppSettings } = await import("../settings/appSettings");
    resetAppSettings();
    const second = await createAppUnderTest();
    expect(second.root.querySelector("#helpButton")!.hasAttribute("data-hud-choice-hidden")).toBe(true);
    expect(hudChoice(sectionElement(second.app.interfaceSections, "toolbar"), "interface.toolbar.help", "off").checked).toBe(true);
    expect(second.root.querySelector<HTMLElement>("#themeButton")!.hidden).toBe(false);
  });

  it("uses the shared fullscreen button and exposes its toolbar visibility choice", async () => {
    const enabled = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled");
    const request = document.documentElement.requestFullscreen;
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: true });
    document.documentElement.requestFullscreen = requestFullscreen;
    const { app, root } = await createAppUnderTest();
    try {
      const button = root.querySelector<HTMLButtonElement>("#fullscreenButton")!;
      expect(button.hidden).toBe(false);
      expect(hudChoice(sectionElement(app.interfaceSections, "toolbar"), "interface.toolbar.fullscreen", "auto").checked).toBe(true);
      button.click();
      expect(requestFullscreen).toHaveBeenCalledExactlyOnceWith({ navigationUI: "hide" });
      app.destroy();
      button.click();
      expect(requestFullscreen).toHaveBeenCalledOnce();
    } finally {
      if (enabled) Object.defineProperty(document, "fullscreenEnabled", enabled);
      else Reflect.deleteProperty(document, "fullscreenEnabled");
      document.documentElement.requestFullscreen = request;
    }
  });

  it("fits Auto, pins On and hides Off independently of saved provenance", async () => {
    let width = 300;
    let creditWidth = 100;
    let nextFrame = 0;
    const originalRequestFrame = globalThis.requestAnimationFrame;
    const originalCancelFrame = globalThis.cancelAnimationFrame;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const w = this.classList.contains("hud-bar") ? width : this.id === "mapSourceSlot"
        ? Math.min(creditWidth, this.style.maxWidth ? Number.parseFloat(this.style.maxWidth) : creditWidth)
        : this.id === "rendererModePill" ? 65 : this.id === "hudStatus" ? 300
          : this.dataset.perfMetric ? 50 : 30;
      return { width: w, height: 28, top: 0, left: 0, right: w, bottom: 28, x: 0, y: 0, toJSON() {} };
    });
    const flush = async () => {
      for (let index = 0; index < 4; index++) {
        await Promise.resolve();
        const pending = [...frames.values()]; frames.clear();
        for (const callback of pending) callback(0);
      }
    };
    const { getAppSettings } = await import("../settings/appSettings");
    const settings = getAppSettings();
    settings.setHostDefault("interface.toolbar.theme", "off", "the host prefers its theme control in the tab");
    const { app, root } = await createAppUnderTest();
    try {
      mockState.frameCallback?.();
      await flush();
      const input = root.querySelector<HTMLElement>(".input-mode-control")!;
      const settingsButton = root.querySelector<HTMLElement>("#settingsButton")!;
      const section = sectionElement(app.interfaceSections, "toolbar");
      document.body.append(section);
      const on = hudChoice(section, "interface.toolbar.settings", "on");
      const auto = hudChoice(section, "interface.toolbar.settings", "auto");
      expect(auto.checked).toBe(true);
      expect(hudChoice(section, "interface.toolbar.position", "auto").checked).toBe(true);
      expect(root.querySelector("#hudStatus")!.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      expect(settings.inspect("interface.toolbar.position").provenance).toBe("default");
      expect(input.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      expect(settingsButton.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      expect(root.querySelector("#themeButton")!.hasAttribute("data-hud-choice-hidden")).toBe(true);

      hudChoice(section, "interface.toolbar.settings", "off").click();
      await flush();
      expect(settingsButton.hasAttribute("data-hud-choice-hidden")).toBe(true);
      settings.reset("interface.toolbar.settings");
      await flush();
      expect(settingsButton.hasAttribute("data-hud-choice-hidden")).toBe(false);
      expect(settingsButton.hasAttribute("data-hud-overflow-hidden")).toBe(true);

      on.click();
      await flush();
      expect(settingsButton.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      expect(settings.inspect("interface.toolbar.settings").provenance).toBe("user");
      expect(JSON.parse(window.localStorage.getItem("foss-earth.settings.v1")!).values["interface.toolbar.settings"]).toBe("on");
      width = 180;
      window.dispatchEvent(new Event("resize"));
      await flush();
      expect(settingsButton.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      auto.click();
      await flush();
      expect(settingsButton.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      expect(auto.checked).toBe(true);

      width = 343; creditWidth = 500;
      window.dispatchEvent(new Event("resize"));
      await flush();
      expect(root.querySelector("#helpButton")!.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      expect(input.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      const fps = root.querySelector<HTMLElement>('[data-perf-metric="fps"]')!;
      expect(fps.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      expect(settings.get("interface.performanceHud.fps")).toBe("auto");
      hudChoice(section, "interface.performanceHud.fps", "off").click();
      await flush();
      expect(root.querySelector('[data-perf-metric="fps"]')).toBeNull();
      settings.reset("interface.performanceHud.fps");
      await flush();
      expect(root.querySelector('[data-perf-metric="fps"]')!.hasAttribute("data-hud-overflow-hidden")).toBe(true);

      // Custom priorities use the edited order. Auto restores the default
      // order, retaining the custom values so they can be selected again.
      expect(section.querySelector('[data-parameter="interface.toolbar.priority.renderer"]')).toBeNull();
      settings.set("interface.toolbar.editPriorities", true);
      expect(section.querySelector('[data-parameter="interface.toolbar.priority.renderer"]')).not.toBeNull();
      settings.set("interface.toolbar.priority.renderer", 1);
      settings.set("interface.toolbar.priority.fps", 9);
      await flush();
      expect(root.querySelector("#rendererModePill")!.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      expect(input.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      expect(root.querySelector('[data-perf-metric="fps"]')!.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      settings.set("interface.toolbar.editPriorities", false);
      expect(section.querySelector('[data-parameter="interface.toolbar.priority.renderer"]')).toBeNull();
      expect(settings.get("interface.toolbar.priority.renderer")).toBe(1);
      await flush();
      expect(input.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      expect(root.querySelector("#rendererModePill")!.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      settings.set("interface.toolbar.editPriorities", true);
      await flush();
      expect(root.querySelector("#rendererModePill")!.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      expect(input.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      expect(root.querySelector('[data-perf-metric="fps"]')!.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      settings.set("interface.toolbar.priority.north", 99);
      await flush();
      expect(root.querySelector("#northButton")!.hasAttribute("data-hud-overflow-hidden")).toBe(false);

      const bugReport = root.querySelector<HTMLElement>("#bugReportButton")!;
      expect(hudChoice(section, "interface.toolbar.bugReport", "auto").checked).toBe(true);
      expect(bugReport.hasAttribute("data-hud-overflow-hidden")).toBe(true);
      width = 2000;
      window.dispatchEvent(new Event("resize"));
      await flush();
      expect(bugReport.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      hudChoice(section, "interface.toolbar.bugReport", "off").click();
      await flush();
      expect(bugReport.hasAttribute("data-hud-choice-hidden")).toBe(true);
      hudChoice(section, "interface.toolbar.bugReport", "on").click();
      width = 180;
      window.dispatchEvent(new Event("resize"));
      await flush();
      expect(bugReport.hasAttribute("data-hud-choice-hidden")).toBe(false);
      expect(bugReport.hasAttribute("data-hud-overflow-hidden")).toBe(false);
      hudChoice(section, "interface.toolbar.bugReport", "auto").click();
      await flush();
      expect(bugReport.hasAttribute("data-hud-overflow-hidden")).toBe(true);
    } finally {
      app.destroy();
      geometry.mockRestore();
      vi.stubGlobal("requestAnimationFrame", originalRequestFrame);
      vi.stubGlobal("cancelAnimationFrame", originalCancelFrame);
    }
  });

  it("keeps input method settings only in Controls, where its toolbar button leads", async () => {
    const overlay = fakeOverlay();
    const { app, root } = await createAppUnderTest({ overlayApiRef: overlay });

    root.querySelector<HTMLButtonElement>("#inputModeButton")!.click();
    expect(overlay.current.toggleTab).toHaveBeenCalledWith("controls");
    const inputMethod = app.controlsSections.find((section) => section.id === "input-method")!.element!;
    expect(inputMethod.querySelectorAll(".input-mode-inline")).toHaveLength(1);
    expect(root.querySelectorAll(".input-mode-inline")).toHaveLength(0);

    document.body.append(sectionElement(app.interfaceSections, "toolbar"));
    hudChoice(sectionElement(app.interfaceSections, "toolbar"), "interface.toolbar.inputMode", "off").click();
    expect(root.querySelector(".input-mode-control")!.hasAttribute("data-hud-choice-hidden")).toBe(true);
    // jsdom reports a fine pointer and no touch: a desktop, so the choice is there.
    // A radio fires change only once it is in the document.
    document.body.append(inputMethod);
    const pointer = inputMethod.querySelector<HTMLInputElement>('[role="radiogroup"][aria-label="Pointer"] input[type="radio"]:not(:checked)')!;
    pointer.click();
    expect(mockState.setInputMode).toHaveBeenLastCalledWith(pointer.value);
    // The per-event wheel log is only on developer pages.
    expect(inputMethod.textContent).not.toContain("Debug wheel events");
  });

  it("keeps controller bindings in the Controls tab, not a corner panel", async () => {
    const overlay = fakeOverlay();
    const { app, root } = await createAppUnderTest({ overlayApiRef: overlay });

    expect(root.querySelector(".gt-launcher")).toBeNull();
    expect(root.querySelector(".gt-host-panel")).toBeNull();
    const controller = app.controlsSections.find((section) => section.id === "controller")!.element!;
    // The binding editor is fetched and mounted when the tab is first shown, then kept.
    expect(controller.querySelector(".gt-root")).toBeNull();
    app.onTabVisibility("controls", true);
    await vi.waitFor(() => expect(controller.querySelector(".gt-root")).not.toBeNull());
    const editor = controller.querySelector(".gt-root");
    expect(editor!.childElementCount).toBeGreaterThan(0);
    app.onTabVisibility("controls", false);
    app.onTabVisibility("controls", true);
    await Promise.resolve();
    expect(controller.querySelectorAll(".gt-root")).toHaveLength(1);
    expect(controller.querySelector(".gt-root")).toBe(editor);

    app.openControllerBindings();
    expect(overlay.current.openOrSelectTab).toHaveBeenCalledWith("controls");
    expect(overlay.current.toggleTab).not.toHaveBeenCalled();
  });

  it("mounts the input method button in the HUD bar, with no popup", async () => {
    const { root } = await createAppUnderTest();
    expect(root.querySelector("#inputModeButton")).not.toBeNull();
    expect(root.querySelector("#inputModeMenu")).toBeNull();
  });

  it("shows and applies the compass scale tuner from settings", async () => {
    const { root, app } = await createAppUnderTest();
    const toggle = parameterInput(performanceSection(app), "interface.compassScaleTuner");
    const tuner = root.querySelector<HTMLElement>(".compass-scale-tuner");

    expect(toggle?.checked).toBe(false);
    expect(tuner?.hidden).toBe(true);

    if (toggle) toggle.checked = true;
    toggle?.dispatchEvent(new Event("change", { bubbles: true }));

    expect(tuner?.hidden).toBe(false);

    const minRadius = root.querySelector<HTMLInputElement>('.compass-scale-tuner input[data-range="radius"][data-end="min"]');
    const applyButton = root.querySelector<HTMLButtonElement>(".compass-scale-tuner .poi-sprite-tuner-apply");

    if (minRadius) minRadius.value = "12000";
    minRadius?.dispatchEvent(new Event("input", { bubbles: true }));
    expect(applyButton?.hidden).toBe(false);

    applyButton?.click();

    expect(mockState.compassSetScaleParams).toHaveBeenCalledWith(expect.objectContaining({
      minRadius: 12_000,
      maxRadius: 240_000,
      labelSizeScale: 0.16,
    }));
  });

  it("passes URL API keys through runtime startup", async () => {
    window.history.replaceState(null, "", "/?key=test-key");

    await createAppUnderTest();

    expect(mockState.createEarthBrowserRuntime).toHaveBeenCalledWith(
      expect.any(HTMLCanvasElement),
      expect.objectContaining({ googleApiKey: "test-key" }),
    );
    // Saved on this device, and off the address bar.
    expect(window.location.search).toBe("");
  });

  it("lets the map source preference force a raster basemap", async () => {
    window.history.replaceState(null, "", "/?key=test-key&mapSource=usgs-topo");

    await createAppUnderTest();

    expect(mockState.createEarthBrowserRuntime).toHaveBeenCalledWith(
      expect.any(HTMLCanvasElement),
      expect.objectContaining({
        googleApiKey: "test-key",
        preferGoogleTiles: false,
        rasterBaseMap: expect.objectContaining({ id: "usgs-topo" }),
      }),
    );
    expect(window.location.search).toBe("?mapSource=usgs-topo");
  });

  it("exits POI tracking before north-up reset", async () => {
    const { root } = await createAppUnderTest();

    expect(root.querySelector("#northButton text")?.getAttribute("fill")).toBe("currentColor");
    expect(root.querySelector("#northButton polygon")?.getAttribute("fill")).toBe("#ef4444");
    root.querySelector<HTMLButtonElement>("#northButton")?.click();

    expect(mockState.poiExitTracking).toHaveBeenCalledTimes(1);
    expect(mockState.setViewState).toHaveBeenCalledWith({ headingDeg: 0, pitchDeg: 89 });
    expect(mockState.sphereOrient).not.toHaveBeenCalled();
  });

  it("faces north inside a spherical image without moving the globe", async () => {
    mockState.spherePhase = "immersive";
    const { root } = await createAppUnderTest();

    root.querySelector<HTMLButtonElement>("#northButton")?.click();

    expect(mockState.sphereOrient).toHaveBeenCalledWith({ headingDeg: 0, pitchDeg: 0 });
    expect(mockState.setViewState).not.toHaveBeenCalled();
    expect(mockState.poiExitTracking).not.toHaveBeenCalled();
  });

  it("delegates layer lifecycle through the registry", async () => {
    const { app } = await createAppUnderTest();
    const layer = {
      id: "smoke-layer",
      setup: vi.fn(() => ({})),
      destroy: vi.fn(),
    };

    app.addLayer(layer);
    app.removeLayer("smoke-layer");

    expect(mockState.registryAddLayer).toHaveBeenCalledWith(layer);
    expect(mockState.registryRemoveLayer).toHaveBeenCalledWith("smoke-layer");
  });

  it("shows an accessible retired-source popup and switches to the replacement on click", async () => {
    const { root } = await createAppUnderTest();
    const runtimeCall = mockState.createEarthBrowserRuntime.mock.calls.at(-1);
    const onStatusChange = runtimeCall?.[1]?.onStatusChange as ((status: unknown) => void) | undefined;
    const browserResult = await mockState.createEarthBrowserRuntime.mock.results.at(-1)?.value;
    expect(onStatusChange).toBeTypeOf("function");

    const retired = {
      kind: "basemap" as const,
      sourceId: "usgs-imagery-topo",
      sourceLabel: "USGS Imagery Topo",
      sourceVersion: "1",
      host: "basemap.nationalmap.gov",
      sentinelUrl: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer?f=json",
      observedStatus: 404,
      observedReason: "HTTP 404 (Service USGSImageryTopo/MapServer not found)",
      detectedAt: "2026-12-06T00:00:00.000Z",
      replacementId: "usgs-imagery",
      replacementLabel: "USGS Imagery",
    };

    const triggerButton = root.querySelector<HTMLButtonElement>("#northButton")!;
    triggerButton.focus();

    onStatusChange?.({
      ...browserResult.runtime.status,
      retiredSource: retired,
    });

    const dialog = root.querySelector<HTMLElement>(".retired-source-modal");
    expect(dialog).not.toBeNull();
    expect(dialog?.hidden).toBe(false);
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.textContent).toContain("USGS Imagery Topo");
    expect(dialog?.textContent).toContain("HTTP 404");
    expect(dialog?.textContent).toContain("basemap.nationalmap.gov");
    expect(dialog?.textContent).toContain("2026-12-06T00:00:00.000Z");

    const switchBtn = dialog?.querySelector<HTMLButtonElement>(".retired-source-modal__switch");
    expect(switchBtn?.textContent).toContain("Switch to USGS Imagery");
    expect(document.activeElement).toBe(switchBtn);

    switchBtn?.click();

    expect(browserResult.runtime.setMapSource).toHaveBeenCalledWith(
      expect.objectContaining({ id: "usgs-imagery" }),
    );
    expect(dialog?.hidden).toBe(true);
    expect(document.activeElement).toBe(triggerButton);
  });

  it("remembers retired-source dismissal across reloads until the user picks the source again", async () => {
    const retired = {
      kind: "basemap" as const,
      sourceId: "usgs-imagery-topo",
      sourceLabel: "USGS Imagery Topo",
      sourceVersion: "1",
      host: "basemap.nationalmap.gov",
      sentinelUrl: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer?f=json",
      observedStatus: 404,
      observedReason: "HTTP 404",
      detectedAt: "2026-12-06T00:00:00.000Z",
      replacementId: "usgs-imagery",
      replacementLabel: "USGS Imagery",
    };

    const first = await createAppUnderTest();
    const firstOnStatus = mockState.createEarthBrowserRuntime.mock.calls.at(-1)?.[1]?.onStatusChange as (s: unknown) => void;
    const firstRuntime = (await mockState.createEarthBrowserRuntime.mock.results.at(-1)!.value).runtime;
    firstOnStatus({ ...firstRuntime.status, retiredSource: retired });

    const firstDialog = first.root.querySelector<HTMLElement>(".retired-source-modal")!;
    expect(firstDialog.hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(firstDialog.hidden).toBe(true);
    first.app.destroy();

    // Reload: dismissed source should not reopen.
    const second = await createAppUnderTest();
    const secondOnStatus = mockState.createEarthBrowserRuntime.mock.calls.at(-1)?.[1]?.onStatusChange as (s: unknown) => void;
    const secondRuntime = (await mockState.createEarthBrowserRuntime.mock.results.at(-1)!.value).runtime;
    secondOnStatus({ ...secondRuntime.status, retiredSource: retired });
    const secondDialog = second.root.querySelector<HTMLElement>(".retired-source-modal")!;
    expect(secondDialog.hidden).toBe(true);

    // Different version of the same source should show again.
    secondOnStatus({ ...secondRuntime.status, retiredSource: { ...retired, sourceVersion: "2" } });
    expect(secondDialog.hidden).toBe(false);
  });

  it("tears down observers, feature handles, runtime, and DOM", async () => {
    const { app, root } = await createAppUnderTest();

    app.destroy();

    expect(mockState.removeObserver).toHaveBeenCalledWith({ id: "before-render" });
    expect(mockState.poiDestroy).toHaveBeenCalledTimes(1);
    expect(mockState.registryDestroy).toHaveBeenCalledTimes(1);
    expect(mockState.cullingDestroy).toHaveBeenCalledTimes(1);
    expect(mockState.compassDestroy).toHaveBeenCalledTimes(1);
    expect(mockState.runtimeDestroy).toHaveBeenCalledTimes(1);
    expect(root.childElementCount).toBe(0);
  });
});

describe("createGlobeApp scenes", () => {
  const tour = { id: "tour", title: "A campus tour", description: "The host's own scene.", url: "tours/campus/scene.json" };
  const other = { id: "other", title: "Another tour", description: "A second scene.", url: "tours/other/scene.json" };
  // A manifest that never arrives, so the scene stays loading while the test reads it.
  const pendingFetch = () => vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

  it("offers the host's scenes, and opens its initial scene when the address names none", async () => {
    pendingFetch();

    const { app } = await createAppUnderTest({ scenes: [tour, other], initialScene: "tour" });

    expect(app.scenes.examples).toEqual([tour, other]);
    expect(app.scenes.state().loading).toBe(new URL("/tours/campus/scene.json", window.location.href).href);
  });

  it("opens the scene the address names, among the host's", async () => {
    pendingFetch();
    window.history.replaceState(null, "", "/?scene=other");

    const { app } = await createAppUnderTest({ scenes: [tour, other], initialScene: "tour" });

    expect(app.scenes.state().loading).toBe(new URL("/tours/other/scene.json", window.location.href).href);
  });

  it("offers FOSS Earth's examples and opens none, without a host's scenes", async () => {
    pendingFetch();

    const { app } = await createAppUnderTest();

    expect(app.scenes.examples.map(example => example.id)).toContain("umn-single");
    expect(app.scenes.state().loading).toBeNull();
  });
});
