// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { NavigationSnapshot } from "@foss-earth/engine";
import type { SceneController } from "@foss-earth/scenes/browser";
import { FOSS_EARTH_PARAMETERS } from "../settings/catalogue";
import { createSettingsRegistry } from "../settings/registry";
import type { ShareApp, ShareOverlay } from "./appPorts";
import { SHARE_PREFERENCES_KEY, createShareController, readPreferences } from "./controller";
import { SHARE_HOSTING_KEY, readShareInvite } from "./link";
import { SHARE_CHANNEL_LABEL, type PeerDataConnectionLike, type PeerEndpointLike, type PeerFactory } from "./peerTransport";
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
    dispatch(type: string) { for (const listener of [...(listeners.get(type) ?? [])]) listener(); },
    setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clearTimeout: (handle: number) => clearTimeout(handle),
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 1),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    performance,
  };
  return window as unknown as Window & { dispatch(type: string): void };
}

/** A PeerJS signaling + DataChannel fabric shared by the pages of a test (default P2P mode). */
function fakePeerFabric() {
  const registry = new Map<string, FakePeer>();
  let seq = 1;
  class FakeConn implements PeerDataConnectionLike {
    open = false;
    readonly serialization = "raw";
    readonly dataChannel = { readyState: "connecting" as RTCDataChannelState, bufferedAmount: 0 };
    remote: FakeConn | null = null;
    private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    constructor(readonly peer: string, readonly label: string) {}
    on(event: string, listener: (...args: unknown[]) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]); return this; }
    emit(event: string, ...args: unknown[]) { for (const fn of this.listeners.get(event) ?? []) fn(...args); }
    markOpen() { if (this.open) return; this.open = true; this.dataChannel.readyState = "open"; this.emit("open"); }
    send(data: Uint8Array<ArrayBuffer>) { if (!this.open || !this.remote?.open) return; const target = this.remote, copy = data.slice(); setImmediate(() => { if (target.open) target.emit("data", copy); }); }
    close() { if (!this.open && this.dataChannel.readyState === "closed") return; this.open = false; this.dataChannel.readyState = "closed"; const other = this.remote; this.remote = null; this.emit("close"); if (other && other.remote === this) { other.remote = null; other.close(); } }
  }
  class FakePeer implements PeerEndpointLike {
    readonly id: string;
    open = false;
    disconnected = false;
    destroyed = false;
    private readonly conns = new Set<FakeConn>();
    private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    constructor(requestedId?: string) {
      this.id = requestedId ?? `anon-${seq++}`;
      setImmediate(() => {
        if (this.destroyed) return;
        if (registry.has(this.id)) { this.emit("error", Object.assign(new Error("taken"), { type: "unavailable-id" })); return; }
        registry.set(this.id, this);
        this.open = true;
        this.emit("open", this.id);
      });
    }
    on(event: string, listener: (...args: unknown[]) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]); return this; }
    removeAllListeners() { this.listeners.clear(); }
    emit(event: string, ...args: unknown[]) { for (const fn of this.listeners.get(event) ?? []) fn(...args); }
    connect(targetId: string, options?: { label?: string }) {
      const local = new FakeConn(targetId, options?.label ?? SHARE_CHANNEL_LABEL);
      this.conns.add(local);
      setImmediate(() => {
        const target = registry.get(targetId);
        if (!target || target.destroyed) { this.emit("error", Object.assign(new Error("missing"), { type: "peer-unavailable" })); return; }
        const remote = new FakeConn(this.id, local.label);
        local.remote = remote; remote.remote = local;
        target.conns.add(remote);
        target.emit("connection", remote);
        setImmediate(() => { local.markOpen(); remote.markOpen(); });
      });
      return local;
    }
    reconnect() {}
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true; this.open = false; this.disconnected = true;
      if (registry.get(this.id) === this) registry.delete(this.id);
      for (const conn of [...this.conns]) conn.close();
      this.conns.clear();
      this.emit("close");
    }
  }
  const createPeer: PeerFactory = (id?: string) => new FakePeer(id);
  return { createPeer, registry };
}

/** A WebSocket relay shared by the pages of a test (optional explicit relay mode). */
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

function page(href: string, networkOverrides: Partial<NetworkPorts> = {}) {
  const window = fakeWindow(href);
  const settings = createSettingsRegistry({ storage: null, deviceContext: { maxTextureSize: 16384, rendererMode: "webgl2" } });
  settings.register(FOSS_EARTH_PARAMETERS);
  const scenes = fakeScenes();
  const restored: NavigationSnapshot[] = [];
  const baseUrl = new URL("./", href).href;
  const app: ShareApp = {
    window, settings, scenes, sceneTracker: createSceneTracker(scenes, baseUrl), baseUrl,
    camera: { capture: () => snapshot, restore: next => { restored.push(next); return true; }, held: () => false, subscribeFrames: () => () => {} },
    viewer: { face: () => false, status: () => ({ phase: "overview" }) },
    overlay: fakeOverlay, build: "build-1", googleApiKey: () => "env-key",
  };
  const network: NetworkPorts = {
    crypto,
    timers: { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: handle => clearTimeout(handle as number) },
    now: () => performance.now(),
    ...networkOverrides,
  };
  return { window, settings, restored, controller: createShareController(app, { network }) };
}

describe("sharing from the Share tab", () => {
  it("hosts directly peer-to-peer on GitHub Pages with no relay, brings a guest, and releases ID on pagehide", async () => {
    const fabric = fakePeerFabric();
    const host = page("https://foss-earth.github.io/app/", { createPeer: fabric.createPeer });
    expect(host.controller.link()).toBeNull();
    await host.controller.host();
    expect(host.controller.state()).toMatchObject({ role: "host", starting: false, error: null });
    const link = host.controller.link()!;
    expect(link.startsWith("https://foss-earth.github.io/app/#sharekey=")).toBe(true);
    expect(link).not.toContain("relay=");
    expect(readPreferences(host.window.localStorage).key).toBe(readShareInvite(new URL(link).hash)!.key);
    expect(host.window.sessionStorage.getItem(SHARE_HOSTING_KEY)).toBe("1");

    const guest = page(link, { createPeer: fabric.createPeer });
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
    await vi.waitFor(() => expect(fabric.registry.size).toBe(1));

    // On pagehide (reload), the peer ID frees synchronously while SHARE_HOSTING_KEY stays set so reload resumes.
    host.window.dispatch("pagehide");
    expect(fabric.registry.size).toBe(0);
    expect(host.window.sessionStorage.getItem(SHARE_HOSTING_KEY)).toBe("1");

    host.controller.stop();
    expect(host.window.sessionStorage.getItem(SHARE_HOSTING_KEY)).toBeNull();
    expect(JSON.parse(host.window.localStorage.getItem(SHARE_PREFERENCES_KEY)!)).toMatchObject({ keys: false });
    host.controller.dispose();
    guest.controller.dispose();
  });

  it("still connects through an explicit custom WebSocket relay when configured under Connection", async () => {
    const relay = fakeRelay();
    const host = page("https://foss-earth.github.io/app/", { createSocket: relay });
    host.controller.setPreferences({ relay: "https://relay.example" });
    await host.controller.host();
    const link = host.controller.link()!;
    expect(readShareInvite(new URL(link).hash)).toEqual({
      key: readPreferences(host.window.localStorage).key,
      relay: "https://relay.example",
    });

    const guest = page(link, { createSocket: relay });
    await guest.controller.join(readShareInvite(guest.window.location.hash)!);
    await vi.waitFor(() => expect(guest.controller.state().guest?.host).toBe("sharing"));
    expect(host.controller.state().host?.others).toBe(1);

    host.controller.dispose();
    guest.controller.dispose();
  });

  it("explains why it cannot share without https encryption or with an insecure custom relay", async () => {
    // Plain HTTP LAN page in a browser lacks crypto.subtle.
    const noSubtle = { getRandomValues: crypto.getRandomValues.bind(crypto), subtle: undefined } as unknown as Crypto;
    const lan = page("http://192.168.1.5:3600/app/", { crypto: noSubtle, createPeer: fakePeerFabric().createPeer });
    await lan.controller.host();
    expect(lan.controller.state()).toMatchObject({ role: "idle", error: expect.stringMatching(/https/) });
    lan.controller.dispose();

    // Explicit plain-HTTP non-local relay is rejected.
    const badRelay = page("https://foss-earth.github.io/app/", { createSocket: fakeRelay() });
    badRelay.controller.setPreferences({ relay: "http://192.168.1.5:3600/share" });
    await badRelay.controller.host();
    expect(badRelay.controller.state()).toMatchObject({ role: "idle", error: expect.stringMatching(/https/) });
    badRelay.controller.dispose();
  });
});
