// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SAVED_WORKSPACE_STORAGE_KEY } from "@g-ai/tabs-ui/windowing";
import { resetAppSettings } from "../settings/appSettings";
import { mountGlobeWorkspace, type GlobeAppHostTab, type HostTabId, type HostTabsSource } from "../shell/mountWorkspace";
import type { GlobeAppHandle } from "./createGlobeApp";

function createDynamicTabsStore(initial: readonly GlobeAppHostTab[] = []) {
  let tabs: readonly GlobeAppHostTab[] = Object.freeze([...initial]);
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const source: HostTabsSource = {
    getSnapshot: () => tabs,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    source,
    set(next: readonly GlobeAppHostTab[]) {
      tabs = Object.freeze([...next]);
      notify();
    },
    add(tab: GlobeAppHostTab) {
      tabs = Object.freeze([...tabs, tab]);
      notify();
    },
    update(id: HostTabId, patch: Partial<Omit<GlobeAppHostTab, "id">>) {
      tabs = Object.freeze(tabs.map(tab => tab.id === id ? { ...tab, ...patch } : tab));
      notify();
    },
    remove(id: HostTabId) {
      tabs = Object.freeze(tabs.filter(tab => tab.id !== id));
      notify();
    },
  };
}

function createLabelStore(initial: string) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: string) {
      value = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}

function makeFakeGlobeApp(hostTabs: readonly GlobeAppHostTab[], dynamicHostTabs?: HostTabsSource): GlobeAppHandle {
  const scene = {
    onAfterRenderObservable: {
      add: () => () => {},
      remove: () => {},
    },
  };
  const emptyImageRegistrySnapshot = { revision: 0, documents: new Map(), placed: new Set(), tabs: [] };
  const outsideSphereSnapshot = { title: null, onScreen: false };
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
    mapTab: document.createElement("div"),
    basemapTab: document.createElement("div"),
    layersTab: document.createElement("div"),
    oceanTab: document.createElement("div"),
    areaTab: document.createElement("div"),
    earthAreas: {} as GlobeAppHandle["earthAreas"],
    rendererTab: document.createElement("div"),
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
    ...(dynamicHostTabs ? { dynamicHostTabs } : {}),
    devTab: null,
    whenDevSettled: async () => {},
    onTabVisibility: vi.fn(),
    addLayer: vi.fn(),
    removeLayer: vi.fn(),
    getViewState: () => ({ latDeg: 44.97, lonDeg: -93.26, zoomMeters: 1500, headingDeg: 0, pitchDeg: 45 }),
    setViewState: vi.fn(),
    getTheme: () => "dark",
    setTheme: vi.fn(),
    onThemeChange: () => () => {},
    requestRender: vi.fn(),
    destroy: vi.fn(),
  };
}

describe("dynamic host tabs in GlobeWorkspace", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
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

  it("adds multiple dynamic host tabs at runtime, queues same-tick openTabInSlot, and keeps existing tabs mounted without remounting", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const staticEl = document.createElement("div");
    staticEl.textContent = "STATIC_STATS";
    const staticTabs: GlobeAppHostTab[] = [{ id: "host:stats", label: "Stats", element: staticEl }];
    const dynamic = createDynamicTabsStore();

    let workspace!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        hostTabs: staticTabs,
        dynamicHostTabs: dynamic.source,
        defaultWorkspace: {
          primary: { tabs: ["host:stats"], activeTab: "host:stats", collapsed: false },
        },
        storage: null,
        locationSearchProvider: async () => [],
      });
    });

    const el1 = document.createElement("section");
    const sentinel1 = document.createElement("input");
    sentinel1.value = "draft-1";
    el1.append(sentinel1);
    const label1 = createLabelStore("121 Oak Ave");

    const el2 = document.createElement("section");
    const sentinel2 = document.createElement("input");
    sentinel2.value = "draft-2";
    el2.append(sentinel2);

    // Same-tick add + openTabInSlot queues via pendingOpens and opens once committed.
    await act(async () => {
      dynamic.add({
        id: "host:property.owned.121-oak",
        label: "Property 1",
        labelSource: label1,
        element: el1,
      });
      workspace.overlayApi!.openTabInSlot("host:property.owned.121-oak", "secondary");
    });

    expect(workspace.workspace.getSnapshot().primary.activeTab).toBe("host:stats");
    expect(workspace.workspace.getSnapshot().secondary.tabs).toEqual(["host:property.owned.121-oak"]);
    expect(workspace.workspace.getSnapshot().secondary.activeTab).toBe("host:property.owned.121-oak");
    expect(root.querySelector('[data-tab-id="host:property.owned.121-oak"]')?.textContent).toBe("121 Oak Ave");
    expect(root.contains(sentinel1)).toBe(true);
    expect(staticEl.isConnected).toBe(true);

    // Track detach/reattach on el1 while adding, updating and removing another dynamic tab.
    let el1Remounted = false;
    const hostWrapper1 = el1.parentElement!;
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node === el1 || node === sentinel1 || node === hostWrapper1) el1Remounted = true;
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });

    // Adding a second dynamic tab and opening it after commit with openOrSelectTab.
    await act(async () => {
      dynamic.add({
        id: "host:property.parcel.456-pine",
        label: "456 Pine St",
        element: el2,
      });
    });
    // openOrSelectTab works immediately once the tab is committed.
    await act(async () => {
      workspace.overlayApi!.openOrSelectTab("host:property.parcel.456-pine");
    });

    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual(["host:stats", "host:property.parcel.456-pine"]);
    expect(workspace.workspace.getSnapshot().secondary.activeTab).toBe("host:property.owned.121-oak");
    expect(el1.parentElement).toBe(hostWrapper1);
    expect(el1.contains(sentinel1)).toBe(true);
    expect(sentinel1.value).toBe("draft-1");
    expect(root.contains(sentinel2)).toBe(true);

    // Updating label and labelSource on the already-open tab does not remount its element.
    await act(async () => {
      label1.set("121 Oak Avenue (Updated)");
      dynamic.update("host:property.parcel.456-pine", { label: "456 Pine Street" });
    });
    expect(root.querySelector('[data-tab-id="host:property.owned.121-oak"]')?.textContent).toBe("121 Oak Avenue (Updated)");
    expect(root.querySelector('[data-tab-id="host:property.parcel.456-pine"]')?.textContent).toBe("456 Pine Street");
    expect(el1.parentElement).toBe(hostWrapper1);
    expect(sentinel1.value).toBe("draft-1");

    // Attaching the 3D app in place keeps dynamic host tabs mounted without resetting.
    const fakeApp = makeFakeGlobeApp(
      [...staticTabs, { id: "host:navigation", label: "Navigation", element: document.createElement("div") }],
      dynamic.source,
    );
    await act(async () => {
      workspace.attachApp(fakeApp);
    });
    expect(workspace.workspace.getSnapshot().secondary.activeTab).toBe("host:property.owned.121-oak");
    expect(el1.contains(sentinel1)).toBe(true);
    expect(sentinel1.value).toBe("draft-1");

    // Removing the second dynamic tab also leaves the first dynamic tab mounted without remounting.
    await act(async () => {
      dynamic.remove("host:property.parcel.456-pine");
    });
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual(["host:stats"]);
    expect(workspace.workspace.getSnapshot().secondary.activeTab).toBe("host:property.owned.121-oak");
    expect(el1.parentElement).toBe(hostWrapper1);
    expect(sentinel1.value).toBe("draft-1");
    expect(el2.isConnected).toBe(false);

    observer.disconnect();
    expect(el1Remounted).toBe(false);
    await act(async () => { workspace.destroy(); });
    expect(el1.isConnected).toBe(false);
    expect(el2.isConnected).toBe(false);
    expect(root.childElementCount).toBe(0);
  });

  it("closes inactive, active, and last dynamic tabs, notifies via onHostTabClose and workspace.subscribe, and supports re-adding a closed ID", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const parent = document.createElement("div");
    document.body.append(parent);

    const el1 = document.createElement("section");
    el1.textContent = "PROPERTY_1";
    const el2 = document.createElement("section");
    el2.textContent = "PROPERTY_2";
    parent.append(el1, el2);

    const dynamic = createDynamicTabsStore([
      { id: "host:property.1", label: "Property 1", element: el1 },
      { id: "host:property.2", label: "Property 2", element: el2 },
    ]);
    const onHostTabClose = vi.fn();
    const snapshots: string[][] = [];

    let workspace!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        dynamicHostTabs: dynamic.source,
        onHostTabClose,
        defaultWorkspace: {
          primary: { tabs: ["host:property.1", "host:property.2"], activeTab: "host:property.2", collapsed: false },
        },
        storage: null,
        locationSearchProvider: async () => [],
      });
    });

    const stop = workspace.workspace.subscribe(() => {
      const s = workspace.workspace.getSnapshot();
      snapshots.push([...s.primary.tabs, ...s.secondary.tabs]);
    });

    // Close inactive dynamic tab via X button.
    const closeInactive = root.querySelector<HTMLButtonElement>('[aria-label="Close Property 1 tab"]');
    expect(closeInactive).not.toBeNull();
    await act(async () => { closeInactive!.click(); });

    expect(onHostTabClose).toHaveBeenCalledWith("host:property.1");
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual(["host:property.2"]);
    expect(workspace.workspace.getSnapshot().primary.activeTab).toBe("host:property.2");
    expect(el1.parentElement).toBe(parent);
    expect(root.textContent).toContain("PROPERTY_2");

    // Remove the closed tab programmatically: onHostTabClose must NOT fire again.
    onHostTabClose.mockClear();
    await act(async () => { dynamic.remove("host:property.1"); });
    expect(onHostTabClose).not.toHaveBeenCalled();

    // Close the last (active) dynamic tab via overlayApi.closeTab.
    await act(async () => { workspace.overlayApi!.closeTab("host:property.2"); });
    expect(onHostTabClose).toHaveBeenCalledWith("host:property.2");
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual([]);
    expect(workspace.workspace.getSnapshot().primary.activeTab).toBeNull();
    expect(el2.parentElement).toBe(parent);
    expect(snapshots.at(-1)).toEqual([]);

    // Remove then re-add the previously closed ID and reopen it cleanly.
    await act(async () => { dynamic.remove("host:property.2"); });
    const el2Reopened = document.createElement("section");
    el2Reopened.textContent = "PROPERTY_2_REOPENED";
    await act(async () => {
      dynamic.add({ id: "host:property.2", label: "Property 2 Again", element: el2Reopened });
      workspace.overlayApi!.openTabInSlot("host:property.2", "primary");
    });
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual(["host:property.2"]);
    expect(workspace.workspace.getSnapshot().primary.activeTab).toBe("host:property.2");
    expect(root.textContent).toContain("PROPERTY_2_REOPENED");

    // Programmatically removing an open dynamic tab closes it without calling onHostTabClose.
    onHostTabClose.mockClear();
    await act(async () => { dynamic.remove("host:property.2"); });
    expect(onHostTabClose).not.toHaveBeenCalled();
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual([]);
    expect(el2Reopened.isConnected).toBe(false);

    stop();
    await act(async () => { workspace.destroy(); });
    parent.remove();
  });

  it("ignores openOrSelectTab for an unregistered tab in the same tick while openTabInSlot queues it", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const dynamic = createDynamicTabsStore();

    let workspace!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        dynamicHostTabs: dynamic.source,
        storage: null,
        locationSearchProvider: async () => [],
      });
    });

    const el = document.createElement("section");
    el.textContent = "QUEUED_BODY";
    await act(async () => {
      dynamic.add({ id: "host:property.queued", label: "Queued", element: el });
      // openOrSelectTab does not queue before React commits the new tab definition.
      workspace.overlayApi!.openOrSelectTab("host:property.queued");
    });
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual([]);

    // After commit, openOrSelectTab opens it immediately.
    await act(async () => {
      workspace.overlayApi!.openOrSelectTab("host:property.queued");
    });
    expect(workspace.workspace.getSnapshot().primary.tabs).toEqual(["host:property.queued"]);
    expect(root.textContent).toContain("QUEUED_BODY");

    await act(async () => { workspace.destroy(); });
  });

  it("rejects invalid dynamic host tabs at mount time", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const staticEl = document.createElement("div");
    const staticTabs: GlobeAppHostTab[] = [{ id: "host:stats", label: "Stats", element: staticEl }];

    const duplicateWithStatic = createDynamicTabsStore([
      { id: "host:stats", label: "Dup", element: document.createElement("section") },
    ]);
    expect(() => mountGlobeWorkspace(root, {
      embedded: true,
      hostTabs: staticTabs,
      dynamicHostTabs: duplicateWithStatic.source,
      storage: null,
    })).toThrow(/Duplicate/);

    const reserved = createDynamicTabsStore([
      { id: "host:share", label: "Share Override", element: document.createElement("section") },
    ]);
    expect(() => mountGlobeWorkspace(root, {
      embedded: true,
      hostTabs: staticTabs,
      dynamicHostTabs: reserved.source,
      storage: null,
    })).toThrow(/Duplicate/);

    const outer = document.createElement("div");
    const inner = document.createElement("div");
    outer.append(inner);
    const nested = createDynamicTabsStore([
      { id: "host:property.outer", label: "Outer", element: outer },
      { id: "host:property.inner", label: "Inner", element: inner },
    ]);
    expect(() => mountGlobeWorkspace(root, {
      embedded: true,
      hostTabs: staticTabs,
      dynamicHostTabs: nested.source,
      storage: null,
    })).toThrow(/must not contain one another/);
  });

  it("does not restore unregistered dynamic host tabs from saved storage on reload", async () => {
    const storage = makeMemoryStorage({
      [SAVED_WORKSPACE_STORAGE_KEY]: JSON.stringify({
        primary: {
          tabs: ["location", "host:property.ephemeral-closed"],
          activeTab: "host:property.ephemeral-closed",
          collapsed: false,
          width: null,
          height: null,
        },
        secondary: {
          tabs: ["host:property.still-registered"],
          activeTab: "host:property.still-registered",
          collapsed: false,
          width: null,
          height: null,
        },
      }),
    });
    const root = document.createElement("div");
    document.body.append(root);
    const registeredEl = document.createElement("section");
    registeredEl.textContent = "STILL_REGISTERED";
    const dynamic = createDynamicTabsStore([
      { id: "host:property.still-registered", label: "Still Registered", element: registeredEl },
    ]);

    let workspace!: ReturnType<typeof mountGlobeWorkspace>;
    await act(async () => {
      workspace = mountGlobeWorkspace(root, {
        embedded: true,
        dynamicHostTabs: dynamic.source,
        storage,
        locationSearchProvider: async () => [],
      });
    });

    const snapshot = workspace.workspace.getSnapshot();
    expect(snapshot.primary.tabs).toEqual(["location"]);
    expect(snapshot.secondary.tabs).toEqual(["host:property.still-registered"]);
    expect(snapshot.secondary.activeTab).toBe("host:property.still-registered");
    expect(root.textContent).toContain("STILL_REGISTERED");
    expect(root.querySelector('[data-tab-id="host:property.ephemeral-closed"]')).toBeNull();

    await act(async () => { workspace.destroy(); });
  });
});
