// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { NavigationSnapshot } from "@foss-earth/engine";
import type { SceneController } from "@foss-earth/scenes/browser";
import { FOSS_EARTH_PARAMETERS } from "../settings/catalogue";
import { createSettingsRegistry } from "../settings/registry";
import type { ShareApp, ShareOverlay } from "./appPorts";
import { SHARE_PREFERENCES_KEY, createShareController, readPreferences } from "./controller";
import { SHARE_HOSTING_KEY, readShareInvite } from "./link";
import { createSceneTracker } from "./sceneMirror";
import type { NetworkPorts } from "./session";

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, String(value)); }, removeItem: key => { data.delete(key); },
    clear: () => data.clear(), key: index => [...data.keys()][index] ?? null, get length() { return data.size; },
  };
}

function fakeWindow(href: string) {
  const location = new URL(href);
  const listeners = new Map<string, Set<() => void>>();
  const window = {
    location: { get href() { return location.href; }, get hash() { return location.hash; } },
    history: { state: null, replaceState(_state: unknown, _title: string, url: string) { const next = new URL(url); location.hash = next.hash; } },
    localStorage: memoryStorage(),
    sessionStorage: memoryStorage(),
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    addEventListener(type: string, listener: () => void) { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)); },
    removeEventListener(type: string, listener: () => void) { listeners.get(type)?.delete(listener); },
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clearTimeout: (handle: number) => clearTimeout(handle),
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 1),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    performance,
  };
  return window as unknown as Window;
}

/** A relay shared by the pages of a test. */
function fakeRelay() {
  const rooms = new Map<string, Set<{ deliver(data: string | ArrayBuffer): void }>>();
  const announce = (room: string): void => { for (const peer of rooms.get(room) ?? []) peer.deliver(JSON.stringify({ type: "peers", count: rooms.get(room)!.size })); };
  return (url: string) => {
    const room = new URL(url).searchParams.get("room")!;
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const emit = (type: string, event: unknown): void => { for (const listener of listeners.get(type) ?? []) listener(event); };
    const socket = {
      readyState: 0, bufferedAmount: 0, binaryType: "blob",
      addEventListener(type: string, listener: (event: unknown) => void) { listeners.set(type, [...listeners.get(type) ?? [], listener]); },
      deliver(data: string | ArrayBuffer) { setImmediate(() => { if (socket.readyState === 1) emit("message", { data }); }); },
      send(frame: Uint8Array) { for (const peer of rooms.get(room) ?? []) if (peer !== socket) peer.deliver(frame.slice().buffer); },
      close() { if (socket.readyState === 3) return; socket.readyState = 3; rooms.get(room)?.delete(socket); announce(room); emit("close", { code: 1000 }); },
    };
    setImmediate(() => { socket.readyState = 1; rooms.set(room, (rooms.get(room) ?? new Set()).add(socket)); emit("open", {}); announce(room); });
    return socket as unknown as WebSocket;
  };
}

function fakeScenes(): SceneController {
  const state = { loading: null, errors: [], status: null };
  return { examples: [], state: () => state, handle: () => null, subscribe: () => () => {}, load: vi.fn(async () => {}), unload: vi.fn() } as unknown as SceneController;
}

function fakeOverlay(): ShareOverlay {
  const snapshot = { primary: { tabs: ["host:share"], activeTab: "host:share", contextHidden: [] }, secondary: { tabs: [], activeTab: null, contextHidden: [] } };
  return { openTabInSlot() {}, closeTab() {}, workspace: { getSnapshot: () => snapshot, subscribe: () => () => {} } };
}

const snapshot: NavigationSnapshot = { version: 1, view: { latDeg: 45, lonDeg: -93, headingDeg: 0, pitchDeg: 30, zoomMeters: 1000 }, camera: { center: { x: 1, y: 2, z: 3 }, yaw: 0, pitch: 0.5, radius: 1000, fov: 0.8 } };

function page(href: string, socket: (url: string) => WebSocket) {
  const window = fakeWindow(href);
  const settings = createSettingsRegistry({ storage: null, deviceContext: { maxTextureSize: 16384, rendererMode: "webgl2" } });
  settings.register(FOSS_EARTH_PARAMETERS);
  const scenes = fakeScenes();
  const restored: NavigationSnapshot[] = [];
  const app: ShareApp = {
    window, settings, scenes, sceneTracker: createSceneTracker(scenes, "https://earth.example/app/"), baseUrl: "https://earth.example/app/",
    camera: { capture: () => snapshot, restore: next => { restored.push(next); return true; }, held: () => false, subscribeFrames: () => () => {} },
    viewer: { face: () => false, status: () => ({ phase: "overview" }) },
    overlay: fakeOverlay, build: "build-1", googleApiKey: () => "env-key",
  };
  const network: NetworkPorts = { crypto, createSocket: socket, timers: { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: handle => clearTimeout(handle as number) }, now: () => performance.now() };
  return { window, settings, restored, controller: createShareController(app, { network }) };
}

describe("sharing from the Share tab", () => {
  it("hosts on a remembered link, brings a guest that opened it, and lets the guest leave", async () => {
    const relay = fakeRelay();
    const host = page("https://localhost:3600/app/", relay);
    expect(host.controller.link()).toBeNull();
    host.controller.setPreferences({ address: "https://abc.trycloudflare.com/app/" });
    await host.controller.host();
    expect(host.controller.state()).toMatchObject({ role: "host", starting: false, error: null });
    const link = host.controller.link()!;
    expect(link.startsWith("https://abc.trycloudflare.com/app/#sharekey=")).toBe(true);
    expect(readPreferences(host.window.localStorage).key).toBe(readShareInvite(new URL(link).hash)!.key);
    expect(host.window.sessionStorage.getItem(SHARE_HOSTING_KEY)).toBe("1");

    const guest = page(link.replace("abc.trycloudflare.com", "localhost:3600"), relay);
    await guest.controller.join(readShareInvite(guest.window.location.hash)!);
    await vi.waitFor(() => expect(guest.controller.state().guest?.host).toBe("sharing"));
    expect(host.controller.state().host?.others).toBe(1);
    // The host's key is in force on the guest for the session, the env key included.
    expect(guest.settings.get("map.source.googleKey")).toBe("env-key");
    await vi.waitFor(() => expect(guest.restored[0]?.camera).toEqual(snapshot.camera));

    // Keep: the key goes back to the guest's own.
    host.controller.setPreferences({ keys: false });
    await vi.waitFor(() => expect(guest.settings.get("map.source.googleKey")).toBe(""));

    guest.controller.leave();
    expect(guest.controller.state()).toMatchObject({ role: "idle", guest: null });
    expect(guest.controller.state().invite).not.toBeNull();
    expect(guest.window.location.hash).toBe("");
    await vi.waitFor(() => expect(host.controller.state().host?.others).toBe(0));

    // A new link: the old key stops working, hosting goes on.
    const old = readPreferences(host.window.localStorage).key;
    await host.controller.newLink();
    expect(readPreferences(host.window.localStorage).key).not.toBe(old);
    expect(host.controller.state().role).toBe("host");
    host.controller.stop();
    expect(host.window.sessionStorage.getItem(SHARE_HOSTING_KEY)).toBeNull();
    expect(JSON.parse(host.window.localStorage.getItem(SHARE_PREFERENCES_KEY)!)).toMatchObject({ address: "https://abc.trycloudflare.com/app/", keys: false });
    host.controller.dispose();
    guest.controller.dispose();
  });

  it("says why it cannot share from a page with no secure way to a relay", async () => {
    const lan = page("http://192.168.1.5:3600/app/", fakeRelay());
    await lan.controller.host();
    expect(lan.controller.state()).toMatchObject({ role: "idle", error: expect.stringMatching(/https/) });
    lan.controller.dispose();
  });
});
