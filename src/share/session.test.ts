// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { ParameterValue } from "@g-ai/3d-ui/settings";
import { newShareKey } from "./link";
import type { CameraSample, LookSample, SceneShare, WorkspaceShare } from "./protocol";
import { createGuestSession, createHostSession, type GuestPorts, type HostPorts, type NetworkPorts } from "./session";

/** Rooms of sockets passing frames to the others in the room, in order, as the relay does. */
function fakeRelay() {
  const rooms = new Map<string, Set<FakeSocket>>();
  const announce = (room: string): void => {
    const members = rooms.get(room) ?? new Set();
    for (const socket of members) socket.deliver(JSON.stringify({ type: "peers", count: members.size }));
  };
  class FakeSocket {
    readyState = 0;
    bufferedAmount = 0;
    binaryType = "blob";
    readonly room: string;
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
    constructor(url: string) {
      this.room = new URL(url).searchParams.get("room")!;
      setImmediate(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        if (!rooms.has(this.room)) rooms.set(this.room, new Set());
        rooms.get(this.room)!.add(this);
        this.emit("open", {});
        announce(this.room);
      });
    }
    addEventListener(type: string, listener: (event: unknown) => void): void {
      this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
    }
    emit(type: string, event: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener(event); }
    deliver(data: string | ArrayBuffer): void { setImmediate(() => { if (this.readyState === 1) this.emit("message", { data }); }); }
    send(frame: Uint8Array): void {
      for (const other of rooms.get(this.room) ?? []) if (other !== this) other.deliver(frame.slice().buffer);
    }
    close(code = 1000): void {
      if (this.readyState === 3) return;
      const joined = this.readyState === 1;
      this.readyState = 3;
      rooms.get(this.room)?.delete(this);
      if (joined) announce(this.room);
      this.emit("close", { code });
    }
  }
  return {
    createSocket: (url: string) => new FakeSocket(url) as unknown as WebSocket,
    /** The relay restarts: every connection drops. */
    dropAll() { for (const members of rooms.values()) for (const socket of [...members]) socket.close(1006); },
    count: (room?: string) => room ? rooms.get(room)?.size ?? 0 : [...rooms.values()].reduce((sum, members) => sum + members.size, 0),
  };
}

function fakeNetwork(relay: ReturnType<typeof fakeRelay>, clock: { now: number }) {
  const timers = new Map<number, { at: number; callback: () => void }>();
  let next = 1;
  const ports: NetworkPorts = {
    crypto,
    createSocket: relay.createSocket,
    timers: {
      setTimeout(callback, ms) { const id = next++; timers.set(id, { at: clock.now + ms, callback }); return id; },
      clearTimeout(handle) { timers.delete(handle as number); },
    },
    now: () => clock.now,
  };
  const advance = (ms: number): void => {
    const end = clock.now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock.now = Math.max(clock.now, due[1].at);
      due[1].callback();
    }
    clock.now = end;
  };
  return { ports, advance };
}

function fakeHost(clock: { now: number }) {
  const listeners = { settings: new Set<() => void>(), scene: new Set<() => void>(), workspace: new Set<() => void>(), frames: new Set<() => void>() };
  const world = {
    settings: { "map.source.basemap": "google", "map.source.googleKey": "host-key" } as Record<string, ParameterValue>,
    camera: { c: [1, 2, 3], yaw: 0, pitch: 0.5, r: 1000, fov: 0.8, v: [45, -93, 0, 30, 1000] } as Omit<CameraSample, "t"> | null,
    look: null as Omit<LookSample, "t"> | null,
    scene: null as SceneShare | null,
    workspace: { primary: { tabs: ["map"], active: "map", hidden: [] }, secondary: { tabs: [], active: null, hidden: [] } } as WorkspaceShare,
  };
  const subscribe = (set: Set<() => void>) => (listener: () => void) => { set.add(listener); return () => { set.delete(listener); }; };
  const ports: HostPorts = {
    settings: () => ({ ...world.settings }),
    subscribeSettings: subscribe(listeners.settings),
    camera: () => world.camera,
    look: () => world.look,
    scene: () => world.scene,
    subscribeScene: subscribe(listeners.scene),
    workspace: () => world.workspace,
    subscribeWorkspace: subscribe(listeners.workspace),
    subscribeFrames: subscribe(listeners.frames),
    app: "build-1",
  };
  const fire = (set: Set<() => void>): void => { for (const listener of [...set]) listener(); };
  return {
    ports, world, listeners,
    changeSettings(values: Record<string, ParameterValue>) { world.settings = values; fire(listeners.settings); },
    changeScene(scene: SceneShare | null) { world.scene = scene; fire(listeners.scene); },
    changeWorkspace(workspace: WorkspaceShare) { world.workspace = workspace; fire(listeners.workspace); },
    /** The host draws a frame with the camera there. */
    frame(camera: Partial<Omit<CameraSample, "t">> | null, look: Omit<LookSample, "t"> | null = null) {
      world.camera = camera ? { ...world.camera!, ...camera } : null;
      world.look = look;
      fire(listeners.frames);
      void clock;
    },
  };
}

function fakeGuest() {
  const frames: (() => void)[] = [];
  const sceneListeners = new Set<() => void>();
  const record = {
    settings: [] as { values: Record<string, ParameterValue>; options?: object }[],
    cameras: [] as CameraSample[],
    looks: [] as LookSample[],
    scenes: [] as (SceneShare | null)[],
    workspaces: [] as WorkspaceShare[],
    released: 0, restored: 0, sceneDisposed: 0,
  };
  const state = { immersive: false, cameraHeld: false };
  const ports: GuestPorts = {
    settings: {
      apply(values, options) { record.settings.push({ values: { ...values }, options }); },
      held: () => [],
      release() { record.released++; },
    },
    restoreCamera(sample) { if (state.cameraHeld) return false; record.cameras.push(sample); return true; },
    face(sample) { if (!state.immersive) return false; record.looks.push(sample); return true; },
    scene: { follow(share) { record.scenes.push(share); }, dispose() { record.sceneDisposed++; } },
    subscribeScene(listener) { sceneListeners.add(listener); return () => { sceneListeners.delete(listener); }; },
    workspace: { follow(share) { record.workspaces.push(share); }, restore() { record.restored++; }, dispose() {} },
    frame(callback) { frames.push(callback); return () => { const at = frames.indexOf(callback); if (at >= 0) frames.splice(at, 1); }; },
    app: "build-1",
  };
  return {
    ports, record, state,
    /** Draws the guest's next frame. */
    draw() { for (const callback of frames.splice(0)) callback(); },
    sceneChanged() { for (const listener of [...sceneListeners]) listener(); },
  };
}

describe("a live share", () => {
  it("brings a guest to the host's state, then follows each change and glides with the camera", async () => {
    const clock = { now: 1000 };
    const relay = fakeRelay();
    const network = fakeNetwork(relay, clock);
    const key = newShareKey(crypto);
    const host = fakeHost(clock);
    const hostChanged = vi.fn();
    const hosting = await createHostSession({ key, relayUrl: "wss://relay.test/__foss-earth/share", ports: network.ports, host: host.ports, changed: hostChanged });
    await vi.waitFor(() => expect(hosting.status().connection).toBe("open"));
    expect(hosting.status().others).toBe(0);

    const guest = fakeGuest();
    const following = await createGuestSession({ key, relayUrl: "wss://relay.test/__foss-earth/share", ports: network.ports, guest: guest.ports, changed: () => {} });
    await vi.waitFor(() => expect(following.status().host).toBe("sharing"));
    expect(hosting.status().others).toBe(1);
    expect(guest.record.settings[0]).toEqual({ values: { "map.source.basemap": "google", "map.source.googleKey": "host-key" }, options: { complete: true } });
    expect(guest.record.workspaces[0]).toEqual(host.world.workspace);
    expect(guest.record.scenes).toEqual([null]);
    // The camera goes where the host's is at once on joining.
    guest.draw();
    expect(guest.record.cameras[0]).toMatchObject({ c: [1, 2, 3], r: 1000 });

    // Settings changes are sent together, as only what changed.
    host.changeSettings({ "map.source.basemap": "osm" });
    network.advance(60);
    await vi.waitFor(() => expect(guest.record.settings).toHaveLength(2));
    expect(guest.record.settings[1]).toEqual({ values: { "map.source.basemap": "osm" }, options: { unset: ["map.source.googleKey"] } });

    // Tabs and scenes.
    const workspace: WorkspaceShare = { primary: { tabs: ["map", "sky"], active: "sky", hidden: [] }, secondary: { tabs: [], active: null, hidden: [] } };
    host.changeWorkspace(workspace);
    const scene: SceneShare = { source: { example: "tour" }, active: null, view: null };
    host.changeScene(scene);
    host.changeScene(scene);
    await vi.waitFor(() => expect(guest.record.scenes).toEqual([null, scene]));
    expect(guest.record.workspaces.at(-1)).toEqual(workspace);

    // The host turns the camera over a few frames; the guest plays it back behind, in between.
    for (let frame = 1; frame <= 4; frame++) {
      network.advance(40);
      host.frame({ yaw: frame * 0.1 });
    }
    await vi.waitFor(() => expect(guest.record.cameras.length).toBe(1) );
    await vi.waitFor(() => { guest.draw(); expect(guest.record.cameras.at(-1)!.yaw).toBeGreaterThan(0); });
    clock.now += 500;
    guest.draw();
    expect(guest.record.cameras.at(-1)!.yaw).toBeCloseTo(0.4);
    const yaws = guest.record.cameras.map(sample => sample.yaw);
    expect([...yaws].sort((a, b) => a - b)).toEqual(yaws);

    // The host stops: the guest keeps what it shows and says so.
    hosting.stop();
    await vi.waitFor(() => expect(following.status().host).toBe("ended"));
    following.leave();
    expect(guest.record).toMatchObject({ released: 1, restored: 1, sceneDisposed: 1 });
    expect(following.status().connection).toBe("closed");
  });

  it("turns a guest's 360° image with the host's once it is open there, and drops a view from another image", async () => {
    const clock = { now: 0 };
    const relay = fakeRelay();
    const network = fakeNetwork(relay, clock);
    const key = newShareKey(crypto);
    const host = fakeHost(clock);
    host.world.camera = null;
    host.world.look = { h: 90, p: 5, f: 60 };
    host.world.scene = { source: { example: "tour" }, active: "img-1", view: { headingDeg: 90, pitchDeg: 5, verticalFovDeg: 60 } };
    const hosting = await createHostSession({ key, relayUrl: "wss://relay.test/s", ports: network.ports, host: host.ports, changed: () => {} });
    const guest = fakeGuest();
    const following = await createGuestSession({ key, relayUrl: "wss://relay.test/s", ports: network.ports, guest: guest.ports, changed: () => {} });
    await vi.waitFor(() => expect(guest.record.scenes).toHaveLength(1));
    guest.draw();
    // Not open yet: nothing turns, and the guest does not spin frames waiting.
    expect(guest.record.looks).toEqual([]);
    guest.draw();
    guest.state.immersive = true;
    guest.sceneChanged();
    guest.draw();
    expect(guest.record.looks).toEqual([expect.objectContaining({ h: 90, p: 5 })]);

    // The host goes to another image: the old view is not shown there.
    guest.state.immersive = false;
    host.changeScene({ source: { example: "tour" }, active: "img-2", view: null });
    await vi.waitFor(() => expect(guest.record.scenes).toHaveLength(2));
    guest.state.immersive = true;
    guest.sceneChanged();
    guest.draw();
    expect(guest.record.looks).toHaveLength(1);
    network.advance(40);
    host.frame(null, { h: 200, p: 0, f: 70 });
    await vi.waitFor(() => { guest.draw(); expect(guest.record.looks.at(-1)?.h).toBe(200); });
    following.leave();
    hosting.stop();
  });

  it("keeps a second host apart, and follows a host that reloads", async () => {
    const clock = { now: 0 };
    const relay = fakeRelay();
    const network = fakeNetwork(relay, clock);
    const key = newShareKey(crypto);
    const first = fakeHost(clock);
    const hostA = await createHostSession({ key, relayUrl: "wss://relay.test/s", ports: network.ports, host: first.ports, changed: () => {} });
    await vi.waitFor(() => expect(hostA.status().connection).toBe("open"));
    const guest = fakeGuest();
    const following = await createGuestSession({ key, relayUrl: "wss://relay.test/s", ports: network.ports, guest: guest.ports, changed: () => {} });
    await vi.waitFor(() => expect(following.status().host).toBe("sharing"));

    // The same link hosted on a second page: each host warns.
    const second = fakeHost(clock);
    second.world.settings = { "map.source.basemap": "osm" };
    const hostB = await createHostSession({ key, relayUrl: "wss://relay.test/s", ports: network.ports, host: second.ports, changed: () => {} });
    await vi.waitFor(() => expect(hostA.status().conflict).toBe(true));
    // The guest follows whichever sent its whole state last.
    await vi.waitFor(() => expect(guest.record.settings.at(-1)?.values).toEqual({ "map.source.basemap": "osm" }));
    hostB.stop();
    await vi.waitFor(() => expect(hostA.status().conflict).toBe(false));

    // A guest that loses its connection joins again and gets the whole state.
    const before = guest.record.settings.length;
    relay.dropAll();
    await vi.waitFor(() => expect(following.status().connection).toBe("waiting"));
    network.advance(1000);
    await vi.waitFor(() => expect(following.status().connection).toBe("open"));
    await vi.waitFor(() => expect(guest.record.settings.length).toBeGreaterThan(before));
    following.leave();
    hostA.stop();
  });
});
