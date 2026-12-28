// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArcRotateCamera, NullEngine, Scene, Vector3 } from "@babylonjs/core";
import { attachWorldOcclusion, coveredWorldClips } from "@foss-earth/engine/babylon";
import { getAppSettings, resetAppSettings } from "../settings/appSettings";
import { SEPARATE_LOG_ID } from "../settings/catalogue/interface";
import { mountGlobeWorkspace, type StartupProgressSource, type StartupProgressStep } from "./mountWorkspace";
import type { GlobeAppHandle } from "../app/createGlobeApp";
import type { GlobeAppHostTab } from "../app/hostTabs";

function makeProgressStore() {
  let steps: readonly StartupProgressStep[] = [];
  const listeners = new Set<() => void>();
  const source: StartupProgressSource = {
    getSnapshot: () => steps,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const set = (next: readonly StartupProgressStep[]) => {
    steps = next;
    for (const listener of [...listeners]) listener();
  };
  return { source, set };
}

function makeFakeGlobeApp(hostTabs: readonly GlobeAppHostTab[]): GlobeAppHandle {
  const basemapTab = document.createElement("div");
  basemapTab.innerHTML = `<section data-section="map.loading"><h3>Loading and memory</h3></section>`;
  const mapTab = document.createElement("div");
  mapTab.textContent = "OVERVIEW_MAP";
  const rendererTab = document.createElement("div");
  rendererTab.textContent = "RENDERER_PANEL";
  const listeners = new Set<() => void>();
  const scene = {
    onAfterRenderObservable: {
      add: (fn: () => void) => { listeners.add(fn); return fn; },
      remove: (fn: () => void) => { listeners.delete(fn); },
    },
  };
  const emptyImageRegistrySnapshot = { revision: 0, documents: new Map(), placed: new Set(), tabs: [] };
  const outsideSphereSnapshot = { title: null, onScreen: false };
  const view = { latDeg: 44.97, lonDeg: -93.26, zoomMeters: 1500, headingDeg: 0, pitchDeg: 45 };
  const setViewState = vi.fn((partial: Partial<typeof view>) => Object.assign(view, partial));
  return {
    runtime: { scene } as unknown as GlobeAppHandle["runtime"],
    showDeviceLocation: vi.fn(),
    inputModeHud: null,
    openControllerBindings: vi.fn(),
    controlsSections: [{ id: "input-method", title: "Input method", element: document.createElement("div"), defaultOpen: true }],
    interfaceSections: [{ id: "log", title: "Log", element: document.createElement("div"), defaultOpen: false }],
    interfaceLead: document.createElement("div"),
    locationSearchSection: { id: "search", title: "Search", element: document.createElement("div"), defaultOpen: false },
    settingsSections: [{ id: "presets", title: "Presets", element: document.createElement("div"), defaultOpen: false }],
    wasmSections: [{ id: "selection", title: "Global defaults", element: document.createElement("div"), defaultOpen: false }],
    aboutTab: document.createElement("div"),
    bugReportTab: document.createElement("div"),
    browserDataTab: document.createElement("div"),
    onBugReportShow: vi.fn(),
    mapTab,
    basemapTab,
    layersTab: document.createElement("div"),
    oceanTab: document.createElement("div"),
    areaTab: document.createElement("div"),
    earthAreas: {} as GlobeAppHandle["earthAreas"],
    rendererTab,
    cameraTab: document.createElement("div"),
    earthTab: document.createElement("div"),
    skyTab: document.createElement("div"),
    timeTab: document.createElement("div"),
    scenesTab: document.createElement("div"),
    headsetTab: document.createElement("div"),
    headset: {
      supported: () => false,
      available: () => false,
      presenting: false,
      subscribe: () => () => {},
      enter: async () => false,
      exit: async () => {},
      dispose: () => {},
    } as unknown as GlobeAppHandle["headset"],
    sphereTabs: {
      sphere: document.createElement("div"),
      settings: document.createElement("div"),
      getSnapshot: () => outsideSphereSnapshot,
      subscribe: () => () => {},
      leave: () => {},
      destroy: () => {},
    },
    imageTabs: {
      registry: {
        getSnapshot: () => emptyImageRegistrySnapshot,
        subscribe: () => () => {},
      },
      bindWorkspace: () => () => {},
    } as unknown as GlobeAppHandle["imageTabs"],
    photos: {
      subscribe: () => () => {},
      active: () => false,
      exit: () => {},
    } as unknown as GlobeAppHandle["photos"],
    scenes: {} as GlobeAppHandle["scenes"],
    hostTabs,
    devTab: null,
    whenDevSettled: async () => {},
    onTabVisibility: vi.fn(),
    addLayer: vi.fn(),
    removeLayer: vi.fn(),
    getViewState: () => ({ ...view }),
    setViewState,
    getTheme: () => "dark",
    setTheme: vi.fn(),
    onThemeChange: () => () => {},
    requestRender: vi.fn(),
    destroy: vi.fn(),
  };
}

describe("stock workspace mount, quiet log, startup progress and occlusion", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetAppSettings();
    document.body.replaceChildren();
    for (const attr of ["data-dock-layout", "data-dock-side", "data-world-presentation", "data-world-edges", "data-log-visible"]) {
      document.documentElement.removeAttribute(attr);
    }
  });

  afterEach(() => {
    resetAppSettings();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("mounts real host and stock tabs ahead of 3D, attaches 3D in place without a second workspace, and cleans up on remount", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
    const root = document.createElement("div");
    document.body.append(root);

    const statsEl = document.createElement("div"); statsEl.textContent = "MPC_STATS";
    const layersEl = document.createElement("div"); layersEl.textContent = "MPC_POINT_LAYERS";
    const bucketsEl = document.createElement("div"); bucketsEl.textContent = "MPC_BUCKETS";
    const hostTabs: GlobeAppHostTab[] = [
      { id: "host:stats", label: "Stats", element: statsEl },
      { id: "host:point-layers", label: "Point Layers", element: layersEl, conflictGroup: "point-controls" },
      { id: "host:buckets", label: "Buckets", element: bucketsEl, conflictGroup: "point-controls" },
    ];
    const onLocationApply = vi.fn();
    let workspace!: ReturnType<typeof mountGlobeWorkspace>;

    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        hostTabs,
        initialViewState: { latDeg: 40, lonDeg: -95 },
        defaultWorkspace: {
          primary: { tabs: ["host:stats"], activeTab: "host:stats" },
          secondary: { tabs: ["host:point-layers"], activeTab: "host:point-layers" },
        },
        storage: null,
        locationSearchProvider: async () => [],
        onLocationApply,
      });
    });

    const overlayRootBefore = workspace.overlayRoot;
    expect(root.querySelectorAll(".foss-earth-overlay-root")).toHaveLength(1);
    expect(statsEl.isConnected).toBe(true);
    expect(layersEl.isConnected).toBe(true);
    expect(document.documentElement.dataset.worldEdges).toBe("flush");
    expect(document.documentElement.dataset.logVisible).toBe("false");

    // Host tab conflictGroup evicts Point Layers when Buckets opens across docks.
    await act(async () => {
      workspace.overlayApi!.openTabInSlot("host:buckets", "secondary");
    });
    expect(bucketsEl.isConnected).toBe(true);
    expect(layersEl.isConnected).toBe(false);
    expect(workspace.workspace.getSnapshot().secondary.tabs).toEqual(["host:buckets"]);

    // Stage-3 pre-3D view bridge receives Location changes before 3D attaches.
    const bridgeSet = vi.fn();
    let bridgeView = { latDeg: 41.5, lonDeg: -93.6 };
    workspace.setViewBridge({
      getViewState: () => bridgeView,
      setViewState: (loc) => { bridgeView = { latDeg: loc.latDeg, lonDeg: loc.lonDeg }; bridgeSet(loc); },
    });
    await act(async () => {
      workspace.overlayApi!.openTabInSlot("location", "primary");
    });
    const latInput = root.querySelector<HTMLInputElement>('form.foss-earth-location-coordinates input[aria-label*="Latitude"], form.foss-earth-location-coordinates input[type="text"], .foss-earth-location-coordinates input');
    expect(latInput).not.toBeNull();
    if (latInput) {
      // Simulate typing into the controlled Location latitude input before 3D exists.
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        setter?.call(latInput, "35.25");
        latInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    const form = root.querySelector<HTMLFormElement>(".foss-earth-location-panel form.foss-earth-location-coordinates");
    expect(form).not.toBeNull();
    if (form) {
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(onLocationApply).toHaveBeenCalledWith(expect.objectContaining({ latDeg: 35.25 }));
      expect(bridgeSet).toHaveBeenCalledWith(expect.objectContaining({ latDeg: 35.25 }));
    }

    // Attach real 3D app in place: same overlay root, same host tabs, zero reset.
    const fakeApp = makeFakeGlobeApp(hostTabs);
    await act(async () => {
      workspace.attachApp(fakeApp);
    });
    expect(workspace.overlayRoot).toBe(overlayRootBefore);
    expect(root.querySelectorAll(".foss-earth-overlay-root")).toHaveLength(1);
    expect(bucketsEl.isConnected).toBe(true);
    expect(workspace.workspace.getSnapshot().secondary.activeTab).toBe("host:buckets");

    // Standard stock tabs are now real (e.g. Basemap with Loading and memory), and Account is omitted.
    await act(async () => {
      workspace.overlayApi!.openOrSelectTab("basemap");
    });
    expect(root.textContent).toContain("Loading and memory");
    expect(root.querySelector('[data-tab-id="account"]')).toBeNull();

    // Clean unmount and remount with the exact same host tab elements.
    await act(async () => { workspace.destroy(); });
    expect(document.getElementById("app-log")).toBeNull();
    expect(root.childElementCount).toBe(0);
    expect(document.documentElement.dataset.logVisible).toBeUndefined();
    expect(bucketsEl.isConnected).toBe(false);

    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        hostTabs,
        defaultWorkspace: { primary: { tabs: ["host:stats"], activeTab: "host:stats" } },
        storage: null,
        locationSearchProvider: async () => [],
      });
    });
    expect(statsEl.isConnected).toBe(true);
    expect(document.querySelectorAll("#app-log")).toHaveLength(1);
    await act(async () => { workspace.destroy(); });
  });

  it("preserves the host account and native extension tabs when the renderer attaches", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
    const root = document.createElement("div");
    const accountTab = document.createElement("div");
    accountTab.textContent = "Dashboard profile";
    document.body.append(root);
    let workspace!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true, storage: null, accountTab, locationSearchProvider: async () => [],
        defaultWorkspace: {
          primary: { tabs: ["account"], activeTab: "account" },
          secondary: { tabs: ["host:share"], activeTab: "host:share" },
        },
      });
    });
    try {
      expect(accountTab.isConnected).toBe(true);
      expect(root.textContent).toContain("Loading Share");
      const element = document.createElement("div");
      element.textContent = "Share tools";
      const app = makeFakeGlobeApp([{ id: "host:share", label: "Share", element }]);
      await act(async () => workspace.attachApp(app));
      expect(accountTab.isConnected).toBe(true);
      expect(root.textContent).toContain("Share tools");
      expect(workspace.workspace.getSnapshot().secondary.activeTab).toBe("host:share");
    } finally { await act(async () => workspace.destroy()); }
    expect(accountTab.isConnected).toBe(false);
  });

  it("keeps Log as a normal tab by default, respects Separate log space and narrow transitions, and mirrors startup progress with one-shot auto-minimize", async () => {
    let viewportWidth = 1280;
    let dockWidth = 260;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => viewportWidth);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("foss-earth-window-overlay")) {
        return { x: 0, y: 120, left: 0, top: 120, width: viewportWidth, height: 700, right: viewportWidth, bottom: 820, toJSON() {} };
      }
      if (this.classList.contains("foss-earth-dock-panel")) {
        const left = this.dataset.side === "left" ? 0 : viewportWidth - dockWidth;
        return { x: left, y: 120, left, top: 120, width: dockWidth, height: 400, right: left + dockWidth, bottom: 520, toJSON() {} };
      }
      if (this.classList.contains("foss-earth-workspace-slot-launcher-left")) {
        return { x: 0, y: 120, left: 0, top: 120, width: 30, height: 30, right: 30, bottom: 150, toJSON() {} };
      }
      if (this.classList.contains("foss-earth-workspace-slot-launcher-right")) {
        return { x: viewportWidth - 30, y: 120, left: viewportWidth - 30, top: 120, width: 30, height: 30, right: viewportWidth, bottom: 150, toJSON() {} };
      }
      return { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, toJSON() {} };
    });

    const root = document.createElement("div");
    document.body.append(root);
    const progress = makeProgressStore();
    progress.set([{ id: "workspace", label: "Workspace", kind: "initial", state: "loading", count: { completed: 1, total: 2 } }]);

    let workspace!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        storage: null,
        locationSearchProvider: async () => [],
        startupProgress: progress.source,
        requiredStartupSteps: ["workspace", "renderer"],
      });
    });

    // Default: Log is a normal tab even at 1280px, auto-opened when workspace was empty, showing a live progress bar.
    expect(getAppSettings().get(SEPARATE_LOG_ID)).toBe(false);
    expect(document.documentElement.dataset.logVisible).toBe("false");
    const bar = workspace.log.element.querySelector<HTMLElement>('[role="progressbar"]');
    expect(bar?.getAttribute("aria-valuenow")).toBe("50");
    expect(workspace.workspace.getSnapshot().primary.activeTab).toBe("log");
    expect(workspace.workspace.getSnapshot().primary.collapsed).toBe(false);

    // Ongoing stream/retry work does not block or re-trigger auto-minimize once finite initial work finishes.
    await act(async () => {
      progress.set([
        { id: "workspace", label: "Workspace", kind: "initial", state: "done" },
        { id: "renderer", label: "Renderer", kind: "initial", state: "done" },
        { id: "poi-stream", label: "POIs", kind: "stream", state: "loading" },
      ]);
    });
    expect(workspace.workspace.getSnapshot().primary.collapsed).toBe(true);

    // Manual re-expansion is respected and never auto-minimized a second time.
    await act(async () => {
      workspace.overlayApi!.setSlotCollapsed("primary", false);
      progress.set([
        { id: "workspace", label: "Workspace", kind: "initial", state: "done" },
        { id: "renderer", label: "Renderer", kind: "initial", state: "done" },
        { id: "poi-stream", label: "POIs", kind: "stream", state: "done" },
      ]);
    });
    expect(workspace.workspace.getSnapshot().primary.collapsed).toBe(false);

    // Opt into Separate log: while Log tab is selected, no conflicting floating overlay appears.
    await act(async () => { getAppSettings().set(SEPARATE_LOG_ID, true); });
    expect(document.documentElement.dataset.logVisible).toBe("false");

    // Switching away from Log tab lets the separate log float in the measured free gap (preserving embedded top offset).
    await act(async () => { workspace.overlayApi!.closeTab("log"); });
    await act(async () => {
      workspace.overlayApi!.openTabInSlot("location", "primary");
      workspace.overlayApi!.openTabInSlot("basemap", "secondary");
    });
    expect(document.documentElement.dataset.logVisible).toBe("true");
    expect(document.documentElement.dataset.dockLayout).toBe("dual");
    expect(Number.parseFloat(document.documentElement.style.getPropertyValue("--foss-log-top"))).toBe(132);
    expect(Number.parseFloat(document.documentElement.style.getPropertyValue("--foss-log-width"))).toBeGreaterThanOrEqual(160);

    // Widening docks so free gap shrinks below minimum hides separate log cleanly without losing history.
    dockWidth = 600;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(document.documentElement.dataset.logVisible).toBe("false");

    // Narrowing to mobile width (390px) keeps Log in workspace and preserves history lines.
    viewportWidth = 390;
    dockWidth = 390;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(document.documentElement.dataset.logVisible).toBe("false");
    expect(workspace.log.element.textContent).toContain("Renderer");

    // Opening Log tab on narrow view adopts the exact same log with full history and keyboard-focusable tab button.
    await act(async () => { workspace.overlayApi!.openOrSelectTab("log"); });
    const logTabBtn = root.querySelector<HTMLButtonElement>('[data-tab-id="log"]');
    expect(logTabBtn).not.toBeNull();
    expect(logTabBtn?.tagName).toBe("BUTTON");
    expect(root.querySelector(".foss-earth-log-tab #app-log")).toBe(workspace.log.element);

    await act(async () => { workspace.destroy(); });
  });

  it("produces contiguous occlusion rectangles for flush compact corner controls and invalidates stale rects after resize", () => {
    document.documentElement.dataset.worldEdges = "flush";
    document.documentElement.dataset.worldPresentation = "overlay";
    let canvasWidth = 1000;
    const canvas = document.createElement("canvas");
    document.body.append(canvas);
    const bar = document.createElement("div");
    bar.className = "hud-bar";
    const north = document.createElement("button"); north.className = "hud-circle-button north-button";
    const help = document.createElement("button"); help.className = "hud-circle-button";
    const basemap = document.createElement("span"); basemap.className = "hud-chip map-source-hud__chip";
    const hidden = document.createElement("button"); hidden.className = "hud-circle-button"; hidden.setAttribute("data-hud-overflow-hidden", "");
    bar.append(north, help, basemap, hidden);
    document.body.append(bar);

    const mockRect = (left: number, top: number, width: number, height: number): DOMRect => (
      { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON() {} } as DOMRect
    );
    vi.spyOn(canvas, "getBoundingClientRect").mockImplementation(() => mockRect(0, 0, canvasWidth, 600));
    vi.spyOn(north, "getBoundingClientRect").mockImplementation(() => mockRect(0, 572, 30, 28));
    vi.spyOn(help, "getBoundingClientRect").mockImplementation(() => mockRect(30, 572, 30, 28));
    vi.spyOn(basemap, "getBoundingClientRect").mockImplementation(() => mockRect(canvasWidth - 180, 572, 180, 28));
    vi.spyOn(hidden, "getBoundingClientRect").mockImplementation(() => mockRect(60, 572, 30, 28));

    expect(document.querySelectorAll(".hud-bar :is(.hud-chip, .hud-circle-button)")).toHaveLength(4);
    const clips = coveredWorldClips(canvas);
    // Overflow-hidden item is excluded; north, help and basemap are all covered.
    expect(clips).toHaveLength(3);
    // North (x: -1.. -0.94) and Help (x: -0.94.. -0.88) meet with zero gap in clip space.
    expect(clips[0]!.x).toBeCloseTo(-1, 5);
    expect(clips[0]!.x + clips[0]!.w).toBeCloseTo(clips[1]!.x, 5);
    // Basemap reaches the right and bottom screen edges (x+w = +1, y = -1).
    expect(clips[2]!.x + clips[2]!.w).toBeCloseTo(1, 5);
    expect(clips[2]!.y).toBeCloseTo(-1, 5);

    // Resize updates occlusion coordinates through attachWorldOcclusion without stale geometry.
    const engine = new NullEngine();
    const scene = new Scene(engine);
    scene.activeCamera = new ArcRotateCamera("cam", 0, 0, 1, Vector3.Zero(), scene);
    const occlusion = attachWorldOcclusion(scene, canvas);
    scene.onBeforeDrawPhaseObservable.notifyObservers(scene);

    canvasWidth = 1200;
    window.dispatchEvent(new Event("resize"));
    const afterResize = coveredWorldClips(canvas);
    expect(afterResize[0]!.w).toBeCloseTo((30 / 1200) * 2, 5);
    expect(afterResize[2]!.x).toBeCloseTo(1 - (180 / 1200) * 2, 5);

    occlusion.dispose();
    scene.dispose();
    engine.dispose();
  });

  it("opens Log alongside default tabs on first use, restores Stats on stage-4 completion, and never overrides saved tabs or user interaction", async () => {
    let viewportWidth = 1280;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => viewportWidth);

    const makeMemoryStorage = (initial: Record<string, string> = {}) => {
      const data = new Map<string, string>(Object.entries(initial));
      return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => { data.set(key, value); },
        removeItem: (key: string) => { data.delete(key); },
      };
    };

    const statsEl = document.createElement("div"); statsEl.textContent = "MPC_STATS";
    const layersEl = document.createElement("div"); layersEl.textContent = "MPC_POINT_LAYERS";
    const hostTabs: GlobeAppHostTab[] = [
      { id: "host:stats", label: "Stats", element: statsEl },
      { id: "host:point-layers", label: "Point Layers", element: layersEl },
    ];
    const defaultWorkspace = {
      primary: { tabs: ["host:stats" as const], activeTab: "host:stats" as const, collapsed: false },
      secondary: { tabs: ["host:point-layers" as const], activeTab: "host:point-layers" as const, collapsed: false },
    };

    // 1) First use (no saved workspace): Log opens alongside Stats during startup and remains available when Stats regains focus.
    const root1 = document.createElement("div");
    document.body.append(root1);
    const storage1 = makeMemoryStorage();
    const progress1 = makeProgressStore();
    progress1.set([{ id: "workspace", label: "Workspace", kind: "initial", state: "loading" }]);

    let ws1!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      ws1 = mountGlobeWorkspace(root1, {
        embedded: true,
        hostTabs,
        defaultWorkspace,
        storageKey: "mpc.test.workspace",
        storage: storage1,
        locationSearchProvider: async () => [],
        startupProgress: progress1.source,
        requiredStartupSteps: ["workspace", "engine", "renderer"],
      });
    });

    expect(ws1.workspace.getSnapshot().primary.tabs).toEqual(["host:stats", "log"]);
    expect(ws1.workspace.getSnapshot().primary.activeTab).toBe("log");
    expect(ws1.workspace.getSnapshot().secondary.activeTab).toBe("host:point-layers");

    // Intermediate workspace.done() before engine/renderer begin keeps Log open.
    await act(async () => {
      progress1.set([
        { id: "workspace", label: "Workspace", kind: "initial", state: "done" },
        { id: "engine", label: "Map engine", kind: "initial", state: "loading" },
        { id: "renderer", label: "Renderer", kind: "initial", state: "loading" },
      ]);
    });
    expect(ws1.workspace.getSnapshot().primary.activeTab).toBe("log");

    // Stage 4 completes untouched: Stats is restored and Log stays in the dock.
    await act(async () => {
      progress1.set([
        { id: "workspace", label: "Workspace", kind: "initial", state: "done" },
        { id: "engine", label: "Map engine", kind: "initial", state: "done" },
        { id: "renderer", label: "Renderer", kind: "initial", state: "done" },
      ]);
    });
    expect(ws1.workspace.getSnapshot().primary.tabs).toEqual(["host:stats", "log"]);
    expect(ws1.workspace.getSnapshot().primary.activeTab).toBe("host:stats");
    await act(async () => { ws1.overlayApi!.openOrSelectTab("log"); });
    expect(ws1.workspace.getSnapshot().primary.activeTab).toBe("log");
    expect(root1.querySelector("#app-log")?.textContent).toContain("Renderer");
    await act(async () => { ws1.destroy(); });

    // 2) Subsequent visit with saved explicit workspace: Log must NOT auto-open or replace saved tabs.
    const root2 = document.createElement("div");
    document.body.append(root2);
    const storage2 = makeMemoryStorage({
      "mpc.test.workspace": JSON.stringify({
        primary: { tabs: ["location"], activeTab: "location", collapsed: false, width: null, height: null },
        secondary: { tabs: ["host:point-layers"], activeTab: "host:point-layers", collapsed: false, width: null, height: null },
      }),
    });
    const progress2 = makeProgressStore();
    progress2.set([{ id: "workspace", label: "Workspace", kind: "initial", state: "loading" }]);
    let ws2!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      ws2 = mountGlobeWorkspace(root2, {
        embedded: true,
        hostTabs,
        defaultWorkspace,
        storageKey: "mpc.test.workspace",
        storage: storage2,
        locationSearchProvider: async () => [],
        startupProgress: progress2.source,
        requiredStartupSteps: ["workspace", "engine", "renderer"],
      });
    });
    expect(ws2.workspace.getSnapshot().primary.tabs).toEqual(["location"]);
    expect(ws2.workspace.getSnapshot().primary.activeTab).toBe("location");
    await act(async () => { ws2.destroy(); });

    // 3) Narrow screen first use + user interaction: compact fold does not break startup Log,
    // and user interaction prevents auto-minimizing Log on completion.
    viewportWidth = 390;
    const root3 = document.createElement("div");
    document.body.append(root3);
    const storage3 = makeMemoryStorage();
    const progress3 = makeProgressStore();
    progress3.set([{ id: "workspace", label: "Workspace", kind: "initial", state: "loading" }]);
    let ws3!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      ws3 = mountGlobeWorkspace(root3, {
        embedded: true,
        hostTabs,
        defaultWorkspace,
        storageKey: "mpc.test.workspace",
        storage: storage3,
        locationSearchProvider: async () => [],
        startupProgress: progress3.source,
        requiredStartupSteps: ["workspace", "engine", "renderer"],
      });
    });
    expect(ws3.workspace.getSnapshot().primary.tabs).toEqual(["host:stats", "log"]);
    expect(ws3.workspace.getSnapshot().primary.activeTab).toBe("log");

    // User clicks inside Log: auto-close must stand down even after stage 4 completes.
    await act(async () => {
      ws3.log.element.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      progress3.set([
        { id: "workspace", label: "Workspace", kind: "initial", state: "done" },
        { id: "engine", label: "Map engine", kind: "initial", state: "done" },
        { id: "renderer", label: "Renderer", kind: "initial", state: "done" },
      ]);
    });
    expect(ws3.workspace.getSnapshot().primary.tabs).toEqual(["host:stats", "log"]);
    expect(ws3.workspace.getSnapshot().primary.activeTab).toBe("log");
    await act(async () => { ws3.destroy(); });
  });
});
