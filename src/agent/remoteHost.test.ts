// @vitest-environment node
import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FOSS_EARTH_PARAMETERS } from "../settings/catalogue";
import { createSettingsRegistry } from "../settings/registry";
import type { PeerDataConnectionLike, PeerEndpointLike, PeerFactory } from "../share/peerTransport";
import type { NetworkPorts } from "../share/session";
import { createChunkDecoder, encodeWireChunks } from "../share/wireChunks";
import {
  createPeerAgentClient,
  createPeerBridgeServer,
  parseAgentPeerArgs,
} from "../../scripts/agent-peer.mjs";
import type { AgentApprovalModal, ApprovalOutcome, ApprovalPromptRequest } from "./approvalModal";
import type { ExposedAgentApp } from "./host";
import { AGENT_CHANNEL_LABEL, AGENT_MAX_FRAME_BYTES } from "./protocol";
import { createRemoteAgentHost } from "./remoteHost";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, String(value)); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

function fakeWindow(href = "https://foss-earth.github.io/app/#lat=44.9") {
  const listeners = new Map<string, Set<() => void>>();
  return {
    location: { href },
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 2,
    localStorage: memoryStorage(),
    document: {},
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
  } as unknown as Window & { dispatch(type: string): void };
}

function fakeAgentApp(screenshotBytes = 1024): ExposedAgentApp {
  const settings = createSettingsRegistry(FOSS_EARTH_PARAMETERS);
  let view = { latDeg: 44.9778, lonDeg: -93.265, zoomMeters: 2500, headingDeg: 15, pitchDeg: -35 };
  // Large valid base64 JPEG-like payload to exercise multi-chunk SCTP framing when screenshotBytes > 16 KiB.
  const largeBase64 = "A".repeat(screenshotBytes);
  return {
    settings,
    runtime: {
      status: { mode: "ready", message: "OK", rasterBaseMap: { id: "osm", label: "OSM" } },
      renderer: { mode: "webgl2" },
      getViewState: () => ({ ...view }),
      setViewState: (partial) => { view = { ...view, ...partial }; },
      sky: {
        getEnvironment: () => ({
          model: "physical",
          direct: "sun",
          ev100: 14.2,
          meteredEv100: 14.5,
          adaptedEv100: 14.2,
          meterPolicy: "viewpoint",
          meterGroundShare: 0.25,
          exposureHeld: "bright",
          whiteLuminance: 4200,
          exposure: {
            requestedPipeline: "hdr-gpu",
            pipeline: "hdr-gpu",
            preset: "human-eye",
            toneOperator: "naka-rushton",
            meterPattern: "fovea",
            evBase: 14.2,
            evDisplay: 14.2,
            evTarget: 14.2,
            meteredEv100: 14.5,
            keyEv100: 14.3,
            highlightEv100: 14.9,
            priorEv100: 14.1,
            activeShare: 0.68,
            settled: true,
            ownsExposureCompensation: true,
            cost: { histogramGpuMs: 0.05, readbackLatencyMs: 1.8, toneMapGpuMs: 0.1, rtBytes: 4_194_304, dispatches: 7 },
          },
          illumination: {
            utcMs: Date.UTC(2026, 5, 21, 18, 30, 0),
            sunElevationDeg: 62.5,
            sunAzimuthDeg: 174.1,
            meteredLux: 82_000,
          },
        }),
      },
      captureFrame: async (maxEdge) => ({
        mime: "image/jpeg",
        width: maxEdge,
        height: Math.round(maxEdge / 2),
        dataUrl: `data:image/jpeg;base64,${largeBase64}`,
      }),
      engine: { getFps: () => 60, getRenderingCanvas: () => ({ width: 1280, height: 720 }) },
    },
    diagnostics: {
      report: async () => "Diagnostics report ok",
      trail: { steps: () => [{ ms: 100, text: "booted" }] },
    },
  };
}

/** Deterministic in-memory PeerJS fabric with configurable remote ICE IP per guest. */
function createFakePeerFabric() {
  const registry = new Map<string, FakePeer>();
  let seq = 1;

  class FakeConn implements PeerDataConnectionLike {
    open = false;
    readonly serialization = "raw";
    readonly dataChannel = { readyState: "connecting" as RTCDataChannelState, bufferedAmount: 0 };
    readonly peerConnection?: PeerDataConnectionLike["peerConnection"];
    remote: FakeConn | null = null;
    private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();

    constructor(readonly peer: string, readonly label: string, remoteIp: string | null = null) {
      if (remoteIp) {
        this.peerConnection = {
          iceConnectionState: "connected",
          addEventListener() {},
          removeEventListener() {},
          getStats: async () => new Map<string, Record<string, unknown>>([
            ["pair-1", { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "lc-1", remoteCandidateId: "rc-1" }],
            ["lc-1", { type: "local-candidate", candidateType: "host" }],
            ["rc-1", { type: "remote-candidate", address: remoteIp, candidateType: "host" }],
          ]),
        };
      }
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
    }

    markOpen(): void {
      if (this.open) return;
      this.open = true;
      this.dataChannel.readyState = "open";
      this.emit("open");
    }

    send(data: Uint8Array<ArrayBuffer>): void {
      if (!this.open || !this.remote?.open) return;
      const target = this.remote;
      const copy = data.slice();
      setImmediate(() => { if (target.open) target.emit("data", copy); });
    }

    close(): void {
      if (!this.open && this.dataChannel.readyState === "closed") return;
      this.open = false;
      this.dataChannel.readyState = "closed";
      const other = this.remote;
      this.remote = null;
      this.emit("close");
      if (other && other.remote === this) {
        other.remote = null;
        other.close();
      }
    }
  }

  class FakePeer implements PeerEndpointLike {
    readonly id: string;
    open = false;
    disconnected = false;
    destroyed = false;
    private readonly conns = new Set<FakeConn>();
    private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();

    constructor(requestedId?: string) {
      this.id = requestedId ?? `guest-${seq++}`;
      setImmediate(() => {
        if (this.destroyed) return;
        if (registry.has(this.id)) {
          this.emit("error", Object.assign(new Error("taken"), { type: "unavailable-id" }));
          return;
        }
        registry.set(this.id, this);
        this.open = true;
        this.emit("open", this.id);
      });
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }

    removeAllListeners(): void { this.listeners.clear(); }

    emit(event: string, ...args: unknown[]): void {
      for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
    }

    connect(targetId: string, options?: { label?: string }): FakeConn {
      return this.connectWithIp(targetId, options?.label ?? AGENT_CHANNEL_LABEL, null);
    }

    connectWithIp(targetId: string, label: string, remoteIp: string | null): FakeConn {
      const local = new FakeConn(targetId, label, null);
      this.conns.add(local);
      setImmediate(() => {
        const target = registry.get(targetId);
        if (!target || target.destroyed) {
          this.emit("error", Object.assign(new Error("missing"), { type: "peer-unavailable" }));
          return;
        }
        const remote = new FakeConn(this.id, label, remoteIp);
        local.remote = remote;
        remote.remote = local;
        target.conns.add(remote);
        target.emit("connection", remote);
        setImmediate(() => { local.markOpen(); remote.markOpen(); });
      });
      return local;
    }

    reconnect(): void {}

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.open = false;
      this.disconnected = true;
      if (registry.get(this.id) === this) registry.delete(this.id);
      for (const conn of [...this.conns]) conn.close();
      this.conns.clear();
      this.emit("close");
    }
  }

  const createPeer: PeerFactory = (id?: string) => new FakePeer(id);
  const dialGuest = (hostPeerId: string, remoteIp: string | null) => {
    const peer = new FakePeer();
    let conn: FakeConn | null = null;
    const decode = (onFrame: (frame: Uint8Array) => void) =>
      createChunkDecoder(onFrame, () => {}, AGENT_MAX_FRAME_BYTES);
    return {
      connect(onOpen: () => void, onFrame: (frame: Uint8Array) => void, onDown: (reason: string) => void) {
        const chunkDecoder = decode(onFrame);
        peer.on("open", () => {
          conn = peer.connectWithIp(hostPeerId, AGENT_CHANNEL_LABEL, remoteIp);
          conn.on("open", onOpen);
          conn.on("data", (raw: unknown) => {
            if (raw instanceof Uint8Array) chunkDecoder(raw);
          });
          conn.on("close", () => onDown("closed"));
        });
      },
      sendFrame(frame: Uint8Array) {
        if (!conn?.open) return false;
        const chunks = encodeWireChunks(frame, AGENT_MAX_FRAME_BYTES);
        for (const chunk of chunks) conn.send(chunk);
        return true;
      },
      close() {
        conn?.close();
        peer.destroy();
      },
    };
  };
  return { createPeer, dialGuest, registry };
}

function fakeRelayFactory() {
  const rooms = new Map<string, Set<{ deliver(data: string | ArrayBuffer): void }>>();
  return (url: string) => {
    const room = new URL(url).searchParams.get("room")!;
    const listeners = new Map<string, ((event: unknown) => void)[]>();
    const emit = (type: string, event: unknown) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    };
    const socket = {
      readyState: 0,
      bufferedAmount: 0,
      binaryType: "blob",
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
      deliver(data: string | ArrayBuffer) {
        setImmediate(() => { if (socket.readyState === 1) emit("message", { data }); });
      },
      send(frame: Uint8Array) {
        for (const peer of rooms.get(room) ?? []) {
          if (peer !== socket) peer.deliver(frame.slice().buffer);
        }
      },
      close() {
        if (socket.readyState === 3) return;
        socket.readyState = 3;
        rooms.get(room)?.delete(socket);
        emit("close", { code: 1000 });
      },
    };
    setImmediate(() => {
      if (socket.readyState === 3) return;
      socket.readyState = 1;
      const set = rooms.get(room) ?? new Set();
      set.add(socket);
      rooms.set(room, set);
      emit("open", {});
    });
    return socket as unknown as WebSocket;
  };
}

function createScriptedModal(decisions: ApprovalOutcome[]): {
  modal: AgentApprovalModal;
  requests: ApprovalPromptRequest[];
} {
  const requests: ApprovalPromptRequest[] = [];
  let index = 0;
  return {
    requests,
    modal: {
      prompt(request: ApprovalPromptRequest) {
        requests.push(request);
        const decision = decisions[index++] ?? "deny";
        let resolved = false;
        let finish!: (outcome: ApprovalOutcome) => void;
        const promise = new Promise<ApprovalOutcome>(resolve => {
          finish = (outcome) => {
            if (resolved) return;
            resolved = true;
            resolve(outcome);
          };
        });
        setImmediate(() => finish(decision));
        return { promise, cancel: () => finish("deny") };
      },
      destroy() {},
    },
  };
}

function makeNetwork(createPeer: PeerFactory, createSocket = fakeRelayFactory()): NetworkPorts {
  return {
    crypto: webcrypto as unknown as Crypto,
    createPeer,
    createSocket,
    timers: { setTimeout: (cb, ms) => setTimeout(cb, ms), clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    setInterval: (cb, ms) => setInterval(cb, ms),
    clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
    now: () => Date.now(),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition.");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe("createRemoteAgentHost + createPeerAgentClient", () => {
  it("stays off by default, approves an agent, serves state/sky/large chunked screenshots, and enforces confirm", async () => {
    const fabric = createFakePeerFabric();
    const { modal, requests } = createScriptedModal(["approve"]);
    const win = fakeWindow();
    const app = fakeAgentApp(280_000); // > 256 KiB triggers multi-chunk SCTP framing (>17 chunks)
    const host = createRemoteAgentHost({
      window: win,
      app,
      build: "test-build",
      network: makeNetwork(fabric.createPeer),
      modal,
      storage: memoryStorage(),
    });

    // Off by default: no peer registered in signaling fabric.
    expect(host.state().enabled).toBe(false);
    expect(host.state().pairingCode).toBeNull();
    expect(fabric.registry.size).toBe(0);

    await host.enable();
    await waitFor(() => host.state().connection === "open");
    const code = host.state().pairingCode!;
    expect(code).toMatch(/^[0-9A-Z]{5}(?:-[0-9A-Z]{5}){3}$/);

    let guestLink: ReturnType<typeof fabric.dialGuest> | null = null;
    const agent = await createPeerAgentClient({
      code,
      clientId: "agent-good-1",
      label: "Test Agent",
      sendFrame: frame => guestLink?.sendFrame(frame) ?? false,
      closeTransport: async () => guestLink?.close(),
    });
    guestLink = fabric.dialGuest(agent.peerId, "203.0.113.5");
    guestLink.connect(
      () => { void agent.onOpen(); },
      frame => agent.onFrame(frame),
      reason => agent.onTransportDown(reason),
    );

    const hostInfo = await agent.approved;
    expect(hostInfo?.build).toBe("test-build");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      clientId: "agent-good-1",
      label: "Test Agent",
      address: "203.0.113.5",
      priorDenials: 0,
      canBlock: false,
    });
    expect(host.state().connectedAgents).toHaveLength(1);

    // State RPC includes camera + sky telemetry (sun time, elevation, azimuth, exposure).
    const stateReply = await agent.rpc("state");
    expect(stateReply.ok).toBe(true);
    const state = stateReply.result as {
      camera: { latDeg: number };
      sky: {
        utcIso: string;
        sunElevationDeg: number;
        exposureHeld: string;
        exposure: { pipeline: string; preset: string; toneOperator: string; evDisplay: number; settled: boolean; ownsExposureCompensation: boolean; cost: { rtBytes: number; dispatches: number } };
      };
    };
    expect(state.camera.latDeg).toBeCloseTo(44.9778);
    expect(state.sky.utcIso).toBe("2026-06-21T18:30:00.000Z");
    expect(state.sky.sunElevationDeg).toBe(62.5);
    expect(state.sky.exposureHeld).toBe("bright");
    expect(state.sky.exposure).toMatchObject({
      pipeline: "hdr-gpu",
      preset: "human-eye",
      toneOperator: "naka-rushton",
      evDisplay: 14.2,
      settled: true,
      ownsExposureCompensation: true,
      cost: { rtBytes: 4_194_304, dispatches: 7 },
    });

    // Mutating actions require confirm: true.
    const unconfirmed = await agent.rpc("set-view", { latDeg: 10 }, false);
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.error).toMatch(/confirm/);

    const moved = await agent.rpc("set-view", { latDeg: 12.5, pitchDeg: -20 }, true);
    expect(moved.ok).toBe(true);
    expect((moved.result as { camera: { latDeg: number; pitchDeg: number } }).camera).toMatchObject({ latDeg: 12.5, pitchDeg: -20 });

    // Large >256 KiB screenshot traverses AES-GCM + SCTP multi-chunk framing cleanly.
    const shot = await agent.rpc("screenshot", { maxEdge: 800 }, true);
    expect(shot.ok).toBe(true);
    expect((shot.result as { dataUrl: string }).dataUrl.length).toBeGreaterThan(280_000);

    // Exposing over createPeerBridgeServer lets standard HTTP /__foss-earth/agent/* work identically.
    const server = createPeerBridgeServer({ client: agent, peerId: agent.peerId, peerJsBundle: null });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/__foss-earth/agent/state`);
      const json = await res.json() as { ok: boolean; result: { camera: { latDeg: number } } };
      expect(json.ok).toBe(true);
      expect(json.result.camera.latDeg).toBe(12.5);

      const badAction = await fetch(`http://127.0.0.1:${port}/__foss-earth/agent/set-view`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ latDeg: 0 }),
      });
      expect(badAction.status).toBe(403);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    await agent.close();
    host.dispose();
  });

  it("only skips approval for a paired LAN connection, including in the background", async () => {
    const fabric = createFakePeerFabric();
    const { modal, requests } = createScriptedModal(["approve", "approve", "deny"]);
    const host = createRemoteAgentHost({
      window: fakeWindow(), app: fakeAgentApp(), build: "0sfs", allowPairedLan: true,
      network: makeNetwork(fabric.createPeer), modal, storage: memoryStorage(),
    });
    await host.enable();
    await waitFor(() => host.state().connection === "open");
    const code = host.state().pairingCode!;
    const connect = async (ip: string | null) => {
      let link: ReturnType<typeof fabric.dialGuest> | null = null;
      const client = await createPeerAgentClient({
        code, clientId: "same-agent", label: "Test Agent",
        sendFrame: frame => link?.sendFrame(frame) ?? false,
        closeTransport: async () => link?.close(),
      });
      link = fabric.dialGuest(client.peerId, ip);
      link.connect(() => { void client.onOpen(); }, frame => client.onFrame(frame), reason => client.onTransportDown(reason));
      return client;
    };
    const lan = await connect("192.168.1.33");
    await expect(lan.approved).resolves.toMatchObject({ build: "0sfs" });
    expect(requests).toHaveLength(0);
    expect(host.state().pendingCount).toBe(0);
    expect((await lan.rpc("state")).ok).toBe(true);
    expect((await lan.rpc("set-view", { latDeg: 1 }, false)).ok).toBe(false);
    await lan.close();
    for (const ip of ["203.0.113.8", "203.0.113.8"]) {
      const internet = await connect(ip);
      await expect(internet.approved).resolves.toBeTruthy();
      await internet.close();
    }
    const unknown = await connect(null);
    await expect(unknown.approved).rejects.toThrow(/denied/i);
    expect(requests.map(request => request.address)).toEqual(["203.0.113.8", "203.0.113.8", null]);
    await unknown.close();
    const again = await connect("192.168.1.33");
    await again.approved;
    host.disconnectAll();
    expect(host.state().pairingCode).not.toBe(code);
    expect(host.state().connectedAgents).toHaveLength(0);
    await again.close();
    host.dispose();
  });

  it("offers Block after a first denial (matching clientId OR IP) and silently rejects blocked clients", async () => {
    const fabric = createFakePeerFabric();
    const { modal, requests } = createScriptedModal(["deny", "block", "approve"]);
    const host = createRemoteAgentHost({
      window: fakeWindow(),
      app: fakeAgentApp(),
      build: "test-build",
      network: makeNetwork(fabric.createPeer),
      modal,
      storage: memoryStorage(),
    });
    await host.enable();
    await waitFor(() => host.state().connection === "open");
    const code = host.state().pairingCode!;

    const connectAttempt = async (clientId: string, ip: string) => {
      let link: ReturnType<typeof fabric.dialGuest> | null = null;
      const client = await createPeerAgentClient({
        code,
        clientId,
        label: `Agent ${clientId}`,
        sendFrame: frame => link?.sendFrame(frame) ?? false,
        closeTransport: async () => link?.close(),
      });
      link = fabric.dialGuest(client.peerId, ip);
      link.connect(
        () => { void client.onOpen(); },
        frame => client.onFrame(frame),
        reason => client.onTransportDown(reason),
      );
      return { client, link };
    };

    // 1st attempt: denied, canBlock is false.
    const first = await connectAttempt("attacker-1", "198.51.100.20");
    await expect(first.client.approved).rejects.toThrow(/denied/i);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.canBlock).toBe(false);
    await first.client.close();

    // 2nd attempt from a DIFFERENT clientId on the SAME IP: canBlock is now true -> user clicks Block!
    const second = await connectAttempt("attacker-2", "198.51.100.20");
    await expect(second.client.approved).rejects.toThrow(/blocked/i);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.canBlock).toBe(true);
    expect(requests[1]!.priorDenials).toBe(1);
    expect(host.state().blockedCount).toBe(1);
    await second.client.close();

    // 3rd attempt from that IP (yet another clientId): silently rejected, NO popup shown!
    const third = await connectAttempt("attacker-3", "198.51.100.20");
    await expect(third.client.approved).rejects.toThrow(/blocked/i);
    expect(requests).toHaveLength(2); // Still 2: no popup for blocked address!
    await third.client.close();

    // Clearing blocked allows prompting again.
    host.clearBlocked();
    expect(host.state().blockedCount).toBe(0);
    const fourth = await connectAttempt("attacker-3", "198.51.100.20");
    await expect(fourth.client.approved).resolves.toBeTruthy();
    expect(requests).toHaveLength(3);
    expect(requests[2]!.canBlock).toBe(false);
    await fourth.client.close();
    host.dispose();
  });

  it("rotates pairing codes, disconnects active agents, and works over WebSocket relay", async () => {
    const fabric = createFakePeerFabric();
    const relaySocket = fakeRelayFactory();
    const { modal } = createScriptedModal(["approve", "approve"]);
    const host = createRemoteAgentHost({
      window: fakeWindow(),
      app: fakeAgentApp(),
      build: "relay-build",
      allowPairedLan: true,
      network: makeNetwork(fabric.createPeer, relaySocket),
      relay: "wss://relay.example.org/__foss-earth/share",
      modal,
      storage: memoryStorage(),
    });

    await host.enable();
    await waitFor(() => host.state().connection === "open");
    const firstCode = host.state().pairingCode!;

    const statuses: string[] = [];
    let ws: WebSocket | null = null;
    const client = await createPeerAgentClient({
      code: firstCode,
      clientId: "relay-agent-1",
      label: "Relay CLI",
      sendFrame: frame => { ws?.send(frame); return Boolean(ws); },
      closeTransport: async () => ws?.close(),
      onStatus: status => statuses.push(status),
    });
    ws = relaySocket(`wss://relay.example.org/__foss-earth/share?room=${client.room}`);
    ws.addEventListener("open", () => { void client.onOpen(); });
    ws.addEventListener("message", (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) client.onFrame(new Uint8Array(event.data));
    });

    await expect(client.approved).resolves.toMatchObject({ build: "relay-build" });
    expect(statuses).toContain("pending");
    const res = await client.rpc("state");
    expect(res.ok).toBe(true);

    // Rotating the pairing code revokes the active agent and issues a fresh code.
    await host.newCode();
    await waitFor(() => host.state().connection === "open");
    expect(host.state().pairingCode).not.toBe(firstCode);
    await waitFor(() => statuses.includes("revoked"));

    await client.close();
    host.dispose();
  });

  it("parses agent-peer CLI arguments and validates pairing codes", () => {
    const ok = parseAgentPeerArgs(["--code", "ab234-56789-abcde-fghjk", "--label", "bot", "--port", "3605"]);
    expect(ok.code).toBe("AB234-56789-ABCDE-FGHJK");
    expect(ok.label).toBe("bot");
    expect(ok.port).toBe(3605);
    expect(parseAgentPeerArgs(["--help"]).help).toBe(true);
    expect(() => parseAgentPeerArgs(["--code", "too-short"])).toThrow(/pairing code/i);
    expect(() => parseAgentPeerArgs(["--port", "99999"])).toThrow(/port/i);
  });
});
