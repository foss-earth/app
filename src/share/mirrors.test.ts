// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { SceneController } from "@foss-earth/scenes/browser";
import { FOSS_EARTH_PARAMETERS } from "../settings/catalogue";
import { createSettingsRegistry, type SettingsStorage } from "../settings/registry";
import type { SceneShare, WorkspaceShare } from "./protocol";
import { createSceneFollower, createSceneTracker, sceneInput, sceneShareOf, sceneSourceOf } from "./sceneMirror";
import { createSettingsFollower, diffSettings, isMirroredSetting, mirroredSettings } from "./settingsMirror";
import { createWorkspaceFollower, nextWorkspaceStep, workspaceShareOf, type SideId, type WorkspaceLike, type WorkspacePort } from "./workspaceMirror";

function registry() {
  const data = new Map<string, string>();
  const storage: SettingsStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
  const settings = createSettingsRegistry({ storage, deviceContext: { maxTextureSize: 16384, rendererMode: "webgl2" } });
  settings.register(FOSS_EARTH_PARAMETERS);
  return settings;
}

describe("settings in a share", () => {
  it("follows what changes the view, keys only when they are shared, and leaves the device's own alone", () => {
    const settings = registry();
    const mirrored = (id: string, keys = true): boolean => isMirroredSetting(settings.spec(id)!, { keys });
    expect(mirrored("map.source.basemap")).toBe(true);
    expect(mirrored("map.source.googleKey")).toBe(true);
    expect(mirrored("map.source.googleKey", false)).toBe(false);
    const device = settings.list().filter(spec => ["renderer", "wasm", "controls"].includes(spec.home.tab));
    expect(device.length).toBeGreaterThan(0);
    for (const spec of device) expect(isMirroredSetting(spec, { keys: true }), spec.id).toBe(false);
    for (const spec of settings.list().filter(spec => !spec.appliesLive)) expect(isMirroredSetting(spec, { keys: true }), spec.id).toBe(false);
    settings.set("map.source.googleKey", "host-key");
    expect(mirroredSettings(settings, { keys: true })["map.source.googleKey"]).toBe("host-key");
    expect(mirroredSettings(settings, { keys: false })).not.toHaveProperty("map.source.googleKey");
    // A key the app was given outside its settings goes as the setting.
    expect(mirroredSettings(settings, { keys: true }, { "map.source.googleKey": "env-key" })["map.source.googleKey"]).toBe("env-key");
    expect(mirroredSettings(settings, { keys: false }, { "map.source.googleKey": "env-key" })).not.toHaveProperty("map.source.googleKey");
    expect(diffSettings({ a: 1, b: { min: 1, max: 2 }, c: true }, { a: 2, b: { min: 1, max: 2 } })).toEqual({ set: { a: 2 }, unset: ["c"] });
  });

  it("forces the host's values for the session only, and gives the guest's own back", () => {
    const settings = registry();
    const host = registry();
    host.set("map.source.googleKey", "host-key");
    const basemaps = settings.spec("map.source.basemap")!.choices!.map(choice => choice.id);
    const other = basemaps.find(id => id !== settings.get("map.source.basemap"))!;
    host.set("map.source.basemap", other);
    settings.set("map.source.googleKey", "guest-key");
    const own = settings.get("map.source.basemap");
    const changed = vi.fn();
    settings.subscribe(changed);
    const follower = createSettingsFollower(settings, "Following a live share");
    follower.apply(mirroredSettings(host, { keys: true }), { complete: true });
    expect(settings.get("map.source.googleKey")).toBe("host-key");
    expect(settings.get("map.source.basemap")).toBe(other);
    expect(settings.inspect("map.source.basemap").layers.forced?.reason).toBe("Following a live share");
    // Nothing is saved: the guest's own value is still underneath.
    expect(settings.inspect("map.source.googleKey").layers.saved?.value ?? settings.inspect("map.source.googleKey").layers.user?.value).toBe("guest-key");
    // Settings this app does not have, or does not follow, are left out.
    follower.apply({ "no.such.setting": 1, "renderer.mode": "webgpu" });
    expect(follower.held()).not.toContain("no.such.setting");
    expect(follower.held()).not.toContain("renderer.mode");
    // The host stops sharing keys.
    follower.apply({ "map.source.basemap": other }, { complete: true });
    expect(settings.get("map.source.googleKey")).toBe("guest-key");
    follower.release();
    expect(settings.get("map.source.basemap")).toBe(own);
    expect(settings.inspect("map.source.basemap").layers.forced).toBeUndefined();
    expect(follower.held()).toEqual([]);
  });

  it("does not stack over another force on this device", () => {
    const settings = registry();
    const basemaps = settings.spec("map.source.basemap")!.choices!.map(choice => choice.id);
    const release = settings.force("map.source.basemap", basemaps[0]!, "the device needs it");
    const follower = createSettingsFollower(settings, "Following a live share");
    follower.apply({ "map.source.basemap": basemaps[1]! });
    expect(settings.get("map.source.basemap")).toBe(basemaps[0]);
    expect(follower.held()).toEqual([]);
    release();
  });
});

function fakeOverlay(initial: WorkspaceLike, available: ReadonlySet<string>) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const operations: string[] = [];
  const commit = (next: WorkspaceLike): void => { snapshot = next; for (const listener of [...listeners]) listener(); };
  const sideOf = (tab: string) => (["primary", "secondary"] as const).find(side => snapshot[side].tabs.includes(tab)) ?? null;
  const setCollapsed = (side: SideId, collapsed: boolean): void => {
    operations.push(`collapse ${side} ${collapsed}`);
    const entry = snapshot[side];
    if (Boolean(entry.collapsed) === collapsed) return;
    commit({ ...snapshot, [side]: { ...entry, collapsed } });
  };
  const port: WorkspacePort = {
    snapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    open(tab, side) {
      operations.push(`open ${tab} ${side}`);
      if (!available.has(tab)) return;
      const where = sideOf(tab) ?? side;
      const entry = snapshot[where];
      commit({ ...snapshot, [where]: { ...entry, tabs: entry.tabs.includes(tab) ? entry.tabs : [...entry.tabs, tab], activeTab: tab, collapsed: false } });
    },
    close(tab) {
      operations.push(`close ${tab}`);
      const where = sideOf(tab);
      if (!where) return;
      const entry = snapshot[where];
      const tabs = entry.tabs.filter(other => other !== tab);
      commit({ ...snapshot, [where]: { ...entry, tabs, activeTab: entry.activeTab === tab ? tabs.at(-1) ?? null : entry.activeTab } });
    },
    setCollapsed,
  };
  return { port, operations, snapshot: () => snapshot, setCollapsed };
}

function immediateTimers() {
  const queue: (() => void)[] = [];
  return {
    timers: { setTimeout: (callback: () => void) => { queue.push(callback); return callback; }, clearTimeout: (handle: unknown) => { const at = queue.indexOf(handle as () => void); if (at >= 0) queue.splice(at, 1); } },
    run() { for (let guard = 0; queue.length && guard < 200; guard++) queue.shift()!(); },
  };
}

describe("tabs in a share", () => {
  const side = (tabs: string[], activeTab: string | null, contextHidden: string[] = [], collapsed = false) => ({ tabs, activeTab, collapsed, contextHidden });

  it("shares each side's tabs and minimized state, leaving the log out", () => {
    expect(workspaceShareOf({ primary: side(["map", "log"], "log", [], true), secondary: side(["sky"], "sky", ["scenes"], false) })).toEqual({
      primary: { tabs: ["map"], active: null, hidden: [], collapsed: true },
      secondary: { tabs: ["sky"], active: "sky", hidden: ["scenes"], collapsed: false },
    });
  });

  it("closes, moves, opens, selects, and minimizes/expands one step at a time until the guest matches the host", () => {
    const desired: WorkspaceShare = { primary: { tabs: ["map", "sky"], active: "sky", hidden: [], collapsed: true }, secondary: { tabs: ["time", "local-image"], active: "time", hidden: [], collapsed: false } };
    const overlay = fakeOverlay({ primary: side(["map", "about", "log"], "about", [], false), secondary: side(["sky"], "sky", [], true) }, new Set(["map", "sky", "time", "about"]));
    expect(nextWorkspaceStep(overlay.snapshot(), desired, new Set())?.key).toBe("close about");
    const timers = immediateTimers();
    const follower = createWorkspaceFollower(overlay.port, timers.timers);
    follower.follow(desired);
    timers.run();
    expect(overlay.snapshot().primary.tabs).toEqual(["map", "log", "sky"]);
    expect(overlay.snapshot().primary.activeTab).toBe("sky");
    expect(overlay.snapshot().primary.collapsed).toBe(true);
    expect(overlay.snapshot().secondary).toEqual(side(["time"], "time", [], false));
    // A tab this app does not have was tried once, not again and again.
    expect(overlay.operations.filter(operation => operation.startsWith("open local-image"))).toHaveLength(1);
    expect(follower.own()).toEqual({ primary: { tabs: ["map", "about"], active: "about", hidden: [], collapsed: false }, secondary: { tabs: ["sky"], active: "sky", hidden: [], collapsed: true } });

    // Host expands primary and minimizes secondary live.
    follower.follow({ primary: { ...desired.primary, collapsed: false }, secondary: { ...desired.secondary, collapsed: true } });
    timers.run();
    expect(overlay.snapshot().primary.collapsed).toBe(false);
    expect(overlay.snapshot().secondary.collapsed).toBe(true);

    // Leaving puts back both tabs and each side's original minimized state.
    follower.restore();
    timers.run();
    expect(overlay.snapshot().primary.tabs.filter(tab => tab !== "log").sort()).toEqual(["about", "map"]);
    expect(overlay.snapshot().primary.collapsed).toBe(false);
    expect(overlay.snapshot().secondary.tabs).toEqual(["sky"]);
    expect(overlay.snapshot().secondary.collapsed).toBe(true);
  });

  it("lets a guest expand a minimized Share tab to leave without snapping back, then restores own collapsed states", () => {
    const hostMinimized: WorkspaceShare = { primary: { tabs: ["sky"], active: "sky", hidden: [], collapsed: true }, secondary: { tabs: ["share"], active: "share", hidden: [], collapsed: true } };
    const overlay = fakeOverlay({ primary: side(["about"], "about", [], true), secondary: side(["map"], "map", [], true) }, new Set(["sky", "about", "map", "share"]));
    const timers = immediateTimers();
    const follower = createWorkspaceFollower(overlay.port, timers.timers, { stay: "share" });
    follower.follow(hostMinimized);
    timers.run();
    expect(overlay.snapshot().primary.collapsed).toBe(true);
    expect(overlay.snapshot().secondary.collapsed).toBe(true);

    // Guest expands the secondary window so they can see the Share tab and click Leave.
    overlay.setCollapsed("secondary", false);
    timers.run();
    expect(overlay.snapshot().secondary.collapsed).toBe(false);

    // Leaving restores primary's minimized state and keeps the active Share tab expanded on secondary.
    follower.restore();
    timers.run();
    expect(overlay.snapshot().primary).toEqual(side(["about"], "about", [], true));
    expect(overlay.snapshot().secondary).toEqual(side(["share", "map"], "share", [], false));
  });

  it("gives the guest's own tabs back after a reload while following, with the Share tab left in front", () => {
    let kept: WorkspaceShare | null = null;
    const keep = { load: () => kept, save: (layout: WorkspaceShare | null) => { kept = layout; } };
    const desired: WorkspaceShare = { primary: { tabs: ["sky"], active: "sky", hidden: [], collapsed: false }, secondary: { tabs: ["share"], active: "share", hidden: [], collapsed: false } };
    const own = { primary: side(["about"], "about", [], true), secondary: side([], null, [], false) };
    const timers = immediateTimers();
    const tabs = new Set(["sky", "about", "share"]);
    const before = fakeOverlay(own, tabs);
    createWorkspaceFollower(before.port, timers.timers, { keep }).follow(desired);
    timers.run();
    expect(kept).toEqual(workspaceShareOf(own));
    // The page reloads: its overlay comes back with the host's tabs, as it saved them.
    const after = fakeOverlay(before.snapshot(), tabs);
    const follower = createWorkspaceFollower(after.port, timers.timers, { keep, stay: "share" });
    follower.follow(desired);
    timers.run();
    expect(follower.own()).toEqual(workspaceShareOf(own));
    follower.restore();
    timers.run();
    expect(after.snapshot().primary).toEqual(side(["about"], "about", [], true));
    expect(after.snapshot().secondary).toEqual(side(["share"], "share", [], false));
    expect(kept).toBeNull();
  });
});

function fakeScenes(examples: { id: string; url: string }[]) {
  type State = ReturnType<SceneController["state"]>;
  let state = { loading: null, errors: [], status: null } as unknown as State;
  const listeners = new Set<(state: State) => void>();
  const set = (next: Partial<Record<keyof State, unknown>>): void => { state = { ...state, ...next } as State; for (const listener of [...listeners]) listener(state); };
  const status = (phase: string, active: string | null) => ({ phase, active, target: null, view: null, sceneId: "s" });
  const handle = { enter: vi.fn(async (id: string) => { set({ status: status("immersive", id) }); return true; }), exit: vi.fn(async () => { set({ status: status("overview", null) }); }) };
  const controller = {
    examples,
    state: () => state,
    handle: () => state.status ? handle : null,
    subscribe(listener: (state: State) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load: vi.fn(async (input: string) => { set({ loading: input }); set({ loading: null, status: status("overview", null) }); }),
    unload: vi.fn(() => set({ status: null })),
  } as unknown as SceneController & { load: ReturnType<typeof vi.fn>; unload: ReturnType<typeof vi.fn> };
  return { controller, handle, set, status };
}

describe("scenes in a share", () => {
  const base = "https://earth.example/app/";

  it("names a scene by example, by path under the app, or by address", () => {
    const { controller } = fakeScenes([{ id: "tour", url: "scenes/tour/scene.json" }]);
    const example = sceneSourceOf(new URL("scenes/tour/scene.json", base).href, controller, base);
    expect(example).toEqual({ example: "tour" });
    expect(sceneSourceOf(`${base}mine/scene.json`, controller, base)).toEqual({ path: "mine/scene.json" });
    expect(sceneSourceOf("https://other.example/s.json", controller, base)).toEqual({ url: "https://other.example/s.json" });
    expect(sceneInput({ path: "mine/scene.json" }, "https://guest.example/app/")).toEqual({ input: "https://guest.example/app/mine/scene.json", exampleId: false });
    expect(sceneInput({ example: "tour" }, base)).toEqual({ input: "tour", exampleId: true });
  });

  it("loads the host's scene, goes into and out of its image once each, and unloads", async () => {
    const scenes = fakeScenes([]);
    const tracker = createSceneTracker(scenes.controller, base);
    const follower = createSceneFollower(scenes.controller, tracker, base);
    const share = (active: string | null): SceneShare => ({ source: { path: "tour/scene.json" }, active, view: active ? { headingDeg: 90, pitchDeg: 0, verticalFovDeg: 60 } : null });
    follower.follow(share("img-1"));
    await Promise.resolve();
    expect(scenes.controller.load).toHaveBeenCalledWith(`${base}tour/scene.json`, { exampleId: false });
    expect(tracker.source()).toEqual({ path: "tour/scene.json" });
    expect(scenes.handle.enter).toHaveBeenCalledWith("img-1", { view: { headingDeg: 90, pitchDeg: 0, verticalFovDeg: 60 } });
    expect(sceneShareOf(scenes.controller, tracker)).toMatchObject({ source: { path: "tour/scene.json" }, active: "img-1" });
    // A new view in the same image is the look stream's: nothing is entered again.
    follower.follow({ ...share("img-1"), view: { headingDeg: 10, pitchDeg: 0, verticalFovDeg: 60 } });
    expect(scenes.handle.enter).toHaveBeenCalledTimes(1);
    follower.follow(share(null));
    expect(scenes.handle.exit).toHaveBeenCalledTimes(1);
    follower.follow(null);
    expect(scenes.controller.unload).toHaveBeenCalledTimes(1);
    expect(tracker.source()).toBeNull();
    follower.dispose();
    tracker.dispose();
  });
});
