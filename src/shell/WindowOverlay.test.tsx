// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ViewerTabsSnapshot } from "@foss-earth/sphere-image/panels";
import { SAVED_WORKSPACE_STORAGE_KEY } from "@g-ai/tabs-ui/browser";
import { createSettingsRegistry, TAB_PICKER_ID, UI_PARAMETERS } from "@g-ai/tabs-ui/settings";
import { createGameLog } from "../app/shellCompatibility";
import { WindowOverlay } from "./WindowOverlay";
import type { WindowOverlayHandle } from "./WindowOverlay";

it.each([390, 1280])("reveals startup errors, then flags new errors without replacing the selected panel at %i px", async width => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const overlayApiRef: { current: WindowOverlayHandle | null } = { current: null };
  const log = createGameLog();
  const areaTab = document.createElement("div");
  const showingLog = () => host.querySelector(".foss-earth-log-tab #app-log") === log.element;
  const render = () => act(async () => root.render(<WindowOverlay
    getViewState={() => null} setViewState={() => {}} storage={null}
    locationSearchProvider={async () => []} overlayApiRef={overlayApiRef} areaTab={areaTab} />));
  try {
    const startup = log.print({ text: "Agent bridge failed", tone: "error" });
    await render();
    expect(showingLog()).toBe(true);
    await act(async () => overlayApiRef.current!.openOrSelectTab("area"));
    await render();
    await act(async () => {
      startup.update({ text: "Agent bridge failed twice", tone: "error" });
      log.print({ text: "Reconnecting", tone: "warning" });
    });
    expect(areaTab.isConnected).toBe(true);
    expect(showingLog()).toBe(false);
    const task = log.print({ text: "Loading", tone: "progress" });
    await act(async () => task.update({ text: "Loading failed", tone: "error" }));
    expect(showingLog()).toBe(false);
    expect(areaTab.isConnected).toBe(true);
    expect(host.querySelector('[data-tab-id="log"]')?.textContent).toContain("!");
    await act(async () => overlayApiRef.current!.openOrSelectTab("log"));
    expect(log.element.textContent).toContain("Loading failed");
    await act(async () => { log.print({ text: "Another error", tone: "error" }); });
    expect(showingLog()).toBe(true);
    expect(host.querySelectorAll('[data-tab-id="log"]')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    log.destroy(); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});

it("opens Select area from the tab list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const overlayApiRef: { current: WindowOverlayHandle | null } = { current: null };
  const areaTab = document.createElement("div"); areaTab.textContent = "AREA_CORNERS";
  try {
    await act(async () => root.render(<WindowOverlay
      getViewState={() => null} setViewState={() => {}} storage={null}
      locationSearchProvider={async () => []} overlayApiRef={overlayApiRef} areaTab={areaTab} />));
    await act(async () => overlayApiRef.current!.openOrSelectTab("area"));
    expect(host.textContent).toContain("Select area");
    expect(host.textContent).toContain("AREA_CORNERS");
    expect(host.textContent).not.toContain("Save");
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("opens the Earth tab labeled Earth with its content and preset save footer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const overlayApiRef: { current: WindowOverlayHandle | null } = { current: null };
  const earthTab = document.createElement("div"); earthTab.textContent = "STREET_LIGHTS_CONTENT";
  try {
    await act(async () => root.render(<WindowOverlay
      getViewState={() => null} setViewState={() => {}} storage={null}
      locationSearchProvider={async () => []} overlayApiRef={overlayApiRef} earthTab={earthTab} />));
    await act(async () => overlayApiRef.current!.openOrSelectTab("earth"));
    expect(host.querySelector('[data-tab-id="earth"]')?.textContent).toBe("Earth");
    expect(host.textContent).toContain("STREET_LIGHTS_CONTENT");
    expect(host.querySelector(".foss-earth-tab-preset-host")).not.toBeNull();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("opens a custom Test tab once and lets the user switch away while testing", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const overlayApiRef: { current: WindowOverlayHandle | null } = { current: null };
  const testFeedbackTab = document.createElement("div"); testFeedbackTab.textContent = "CUSTOM_TEST_CHECKLIST";
  const mapTab = document.createElement("div"); mapTab.textContent = "MAP_CONTENT";
  const render = () => act(async () => root.render(<WindowOverlay
    getViewState={() => null} setViewState={() => {}} storage={null}
    locationSearchProvider={async () => []} overlayApiRef={overlayApiRef}
    testFeedbackTab={testFeedbackTab} basemapTab={mapTab}
  />));
  try {
    await render();
    expect(host.textContent).toContain("CUSTOM_TEST_CHECKLIST");
    await act(async () => overlayApiRef.current!.openOrSelectTab("basemap"));
    await render();
    expect(host.textContent).toContain("MAP_CONTENT");
    expect(testFeedbackTab.isConnected).toBe(false);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it.each([390, 1280])("remembers window sizes through map/photo transitions and reloads at %i px", async screenWidth => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerHeight", 1000);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(screenWidth);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const panel = this.classList.contains("foss-earth-dock-panel");
    const width = panel ? Number.parseFloat(this.style.width) || 300 : 300;
    const height = panel ? Number.parseFloat(this.style.height) || 30 : 60;
    return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height, toJSON() {} };
  });
  const values = new Map([[SAVED_WORKSPACE_STORAGE_KEY, JSON.stringify({
    primary: { tabs: ["basemap"], activeTab: "basemap", collapsed: false, width: 340, height: 280 },
    secondary: { tabs: [], activeTab: null, collapsed: false, width: 300, height: 320 },
  })]]);
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const mapTab = document.createElement("div"), rendererTab = document.createElement("div");
  const sphere = document.createElement("div"), photograph = document.createElement("p");
  sphere.className = "foss-earth-sphere-tab";
  photograph.className = "foss-earth-sphere-photograph";
  photograph.textContent = "Photograph description";
  sphere.append(photograph);
  let snapshot: ViewerTabsSnapshot = { title: null, onScreen: false };
  const listeners = new Set<() => void>();
  const sphereTabs = {
    sphere, settings: document.createElement("div"), getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    leave() {}, destroy() {},
  };
  const show = (title: string | null, onScreen = title !== null) => act(async () => {
    snapshot = { title, onScreen };
    for (const listener of listeners) listener();
  });
  const host = document.createElement("div"); document.body.append(host);
  let root = createRoot(host);
  const render = () => act(async () => root.render(<WindowOverlay
    getViewState={() => null} setViewState={() => {}} storage={storage}
    basemapTab={mapTab} rendererTab={rendererTab} sphereTabs={sphereTabs}
    locationSearchProvider={async () => []}
  />));
  const phone = screenWidth === 390;
  const side = "left";
  const slot = "primary";
  const panel = () => host.querySelector<HTMLElement>(`.foss-earth-dock-panel[data-side="${side}"]`)!;
  const size = () => ({ width: panel().style.width, height: panel().style.height });
  const savedSize = () => {
    const saved = JSON.parse(values.get(SAVED_WORKSPACE_STORAGE_KEY)!)[slot];
    return { width: saved.width, height: saved.height };
  };
  try {
    await render();
    const initial = { width: "340px", height: "280px" };
    expect(size()).toEqual(initial);
    expect(document.documentElement.dataset.worldPresentation).toBe("overlay");
    expect(document.documentElement.dataset.worldEdges).toBe("flush");
    expect(document.documentElement.style.getPropertyValue("--foss-world-top")).toBe("");
    await show("Northrop", false);
    expect(panel().dataset.collapsed).toBe("false");
    expect(size()).toEqual(initial);
    await show("Northrop");
    expect(size()).toEqual(initial);
    expect(panel().querySelector(".foss-earth-tab-shell-selected .foss-earth-tab-button")!.textContent).toBe("Basemap");
    expect(host.querySelector('[aria-label="Close Northrop tab"]')).toBeNull();
    const grip = document.querySelector<HTMLElement>(`.foss-earth-dock-panel[data-side="${side}"] .foss-earth-dock-panel-resize-handle`)
      ?? document.querySelector<HTMLElement>('.foss-earth-dock-panel-resize-handle[data-lifted="true"]');
    expect(grip).not.toBeNull();
    const pointer = (type: string, clientX: number, clientY: number) => act(async () => {
      grip!.dispatchEvent(new PointerEvent(type, { button: 0, clientX, clientY, pointerId: 1, bubbles: true }));
    });
    await pointer("pointerdown", 200, Number.parseFloat(initial.height));
    await pointer("pointermove", 235, 360);
    await pointer("pointerup", 235, 360);
    const resized = { width: phone ? "390px" : "375px", height: "360px" };
    expect(size()).toEqual(resized);
    expect(savedSize()).toEqual({ height: 360, width: phone ? null : 375 });
    await show(null);
    expect(size()).toEqual(resized);
    await show("Another photograph with a longer description");
    await act(async () => { photograph.textContent = "A longer description. ".repeat(100); });
    expect(size()).toEqual(resized);
    await show(null);
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    expect(size()).toEqual(resized);
    expect(document.documentElement.dataset.worldPresentation).toBe("overlay");
    expect(document.documentElement.dataset.worldEdges).toBe("flush");
    await show("Northrop", false);
    expect(size()).toEqual(resized);
    await show("Northrop");
    expect(size()).toEqual(resized);
    await show(null);
    expect(size()).toEqual(resized);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
  expect(listeners.size).toBe(0);
});


it("restores the old image tabs as a single Images tab across both windows", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const side = (id: string) => ({ tabs: [id], activeTab: id, collapsed: false, width: 340, height: 280 });
  const values = new Map([[SAVED_WORKSPACE_STORAGE_KEY, JSON.stringify({ primary: side("open-image"), secondary: side("add-image") })]]);
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const overlayApiRef: { current: WindowOverlayHandle<"images"> | null } = { current: null };
  try {
    await act(async () => root.render(<WindowOverlay<"images"> getViewState={() => null} setViewState={() => {}} storage={storage}
      additionalTabs={[{ id: "images", label: "Images" }]} renderAdditionalTab={() => <div>Flat photograph</div>}
      locationSearchProvider={async () => []} overlayApiRef={overlayApiRef} />));
    const workspace = overlayApiRef.current!.workspace.getSnapshot();
    expect([...workspace.primary.tabs, ...workspace.secondary.tabs]).toEqual(["images"]);
    expect(host.textContent).toContain("Flat photograph");
    expect(host.querySelector(".foss-earth-tab-preset-host")).toBeNull();
    expect(values.get(SAVED_WORKSPACE_STORAGE_KEY)).not.toMatch(/open-image|add-image/);
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("keeps a saved WASM tab in place under the Component execution name", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const values = new Map([[SAVED_WORKSPACE_STORAGE_KEY, JSON.stringify({
    primary: { tabs: ["wasm"], activeTab: "wasm", collapsed: false, width: 340, height: 280 },
    secondary: { tabs: [], activeTab: null, collapsed: false, width: 300, height: 320 },
  })]]);
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<WindowOverlay getViewState={() => null} setViewState={() => {}} storage={storage}
      wasmSections={[{ id: "selection", title: "Global defaults", element: document.createElement("div") }]}
      locationSearchProvider={async () => []} />));
    expect(host.querySelector('[data-tab-id="wasm"]')?.textContent).toBe("Component execution");
    expect(host.textContent).toContain("Global defaults");
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals();
  }
});

it("follows the Tab picker setting: New tab by default, the dropdown once chosen there, and back from its menu", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
  const settings = createSettingsRegistry();
  settings.register(UI_PARAMETERS);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<WindowOverlay getViewState={() => null} setViewState={() => {}} storage={null}
      settings={settings} locationSearchProvider={async () => []} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Open right panel"]')!.click());
    expect(host.querySelector(".foss-earth-new-tab-grid")).not.toBeNull();
    expect(host.querySelector('[role="menu"]')).toBeNull();
    await act(async () => host.querySelector<HTMLInputElement>('.foss-earth-new-tab input[value="dropdown"]')!.click());
    expect(settings.get(TAB_PICKER_ID)).toBe("dropdown");
    expect(host.querySelector(".foss-earth-new-tab")).toBeNull();
    expect(host.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(".foss-earth-window-menu-picker")!.click());
    expect(settings.get(TAB_PICKER_ID)).toBe("tab");
    expect(host.querySelector(".foss-earth-new-tab-grid")).not.toBeNull();
  } finally {
    await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});
