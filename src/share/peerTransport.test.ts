// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_ICE_SERVERS, SHARE_ICE_SERVERS_STORAGE_KEY, parseIceServers, resolveIceServers } from "./iceConfig";
import { guestLine, hostLine } from "./panel";
import {
  CHUNK_PAYLOAD_BYTES, MAX_PEER_FRAME_BYTES, MAX_PEER_GUESTS, SHARE_CHANNEL_LABEL,
  connectPeerRoom, createChunkDecoder, encodeWireChunks, readPeerRoute,
  type PeerDataConnectionLike, type PeerEndpointLike, type PeerFactory,
} from "./peerTransport";
import type { ShareState } from "./controller";

describe("paired LAN detection", () => {
  function route(address: string, remoteType = "host", localType = "host", selected = "direct") {
    const stats = new Map<string, Record<string, unknown>>([
      ["transport", { type: "transport", selectedCandidatePairId: selected }],
      ["direct", { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "local", remoteCandidateId: "remote" }],
      ["local", { type: "local-candidate", candidateType: localType }],
      ["remote", { type: "remote-candidate", candidateType: remoteType, address }],
      ["other", { type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "local", remoteCandidateId: "internet" }],
      ["internet", { type: "remote-candidate", candidateType: "host", address: "203.0.113.10" }],
    ]);
    return readPeerRoute({ peerConnection: { getStats: async () => stats } } as PeerDataConnectionLike);
  }
  it.each(["10.0.0.6", "172.16.2.4", "172.31.255.1", "192.168.1.4", "127.0.0.1", "::1", "::ffff:192.168.0.5", "fd01::a", "fe80::1"])(
    "accepts a selected local host pair at %s", async address => {
      expect(await route(address)).toEqual({ address, directLan: true });
    },
  );
  it.each(["172.32.0.1", "203.0.113.1", "2001:db8::2", "unknown.local", "", "0.0.0.0", "10.100.300.9", "10.0.0.3/public"])(
    "requires approval if %s cannot prove a LAN route", async address => {
      expect((await route(address)).directLan).toBe(false);
    },
  );
  it("never uses the first private candidate, a relay or an ambiguous path", async () => {
    const ip = "10.0.0.8";
    expect(await route(ip, "host", "host", "other")).toEqual({ address: "203.0.113.10", directLan: false });
    expect((await route(ip, "host", "host", "missing")).directLan).toBe(false);
    expect((await route(ip, "relay")).directLan).toBe(false);
    expect((await route(ip, "host", "relay")).directLan).toBe(false);
    expect((await route(ip, "srflx")).directLan).toBe(false);
  });
});

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const scheduled = new Map<number, { at: number; callback: () => void }>();
  const timers = {
    setTimeout(callback: () => void, ms: number): number {
      const id = nextId++;
      scheduled.set(id, { at: now + ms, callback });
      return id;
    },
    clearTimeout(handle: unknown): void {
      scheduled.delete(handle as number);
    },
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = [...scheduled.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      scheduled.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].callback();
    }
    now = end;
  };
  return { timers, advance, get now() { return now; } };
}

class FakeDataConnection implements PeerDataConnectionLike {
  open = false;
  readonly peer: string;
  readonly label: string;
  readonly serialization = "raw";
  readonly dataChannel = { readyState: "connecting" as RTCDataChannelState, bufferedAmount: 0 };
  peerEnd: FakeDataConnection | null = null;
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  constructor(peer: string, label: string) {
    this.peer = peer;
    this.label = label;
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  markOpen(): void {
    if (this.open) return;
    this.open = true;
    this.dataChannel.readyState = "open";
    this.emit("open");
  }

  send(data: Uint8Array<ArrayBuffer>): void {
    if (!this.open || !this.peerEnd?.open) return;
    const copy = data.slice();
    const target = this.peerEnd;
    queueMicrotask(() => { if (target.open) target.emit("data", copy); });
  }

  close(): void {
    if (!this.open && this.dataChannel.readyState === "closed") return;
    this.open = false;
    this.dataChannel.readyState = "closed";
    const remote = this.peerEnd;
    this.peerEnd = null;
    this.emit("close");
    if (remote && remote.peerEnd === this) {
      remote.peerEnd = null;
      remote.close();
    }
  }
}

/** In-memory PeerJS signaling + DataChannel fabric for testing connectPeerRoom deterministically. */
function createFakePeerServer() {
  const registry = new Map<string, FakePeer>();
  let anonSeq = 1;

  class FakePeer implements PeerEndpointLike {
    readonly id: string;
    open = false;
    disconnected = false;
    destroyed = false;
    readonly connections = new Set<FakeDataConnection>();
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    constructor(requestedId?: string) {
      this.id = requestedId ?? `anon-${anonSeq++}`;
      queueMicrotask(() => this.register());
    }

    private register(): void {
      if (this.destroyed) return;
      if (registry.has(this.id) && registry.get(this.id) !== this) {
        this.emit("error", Object.assign(new Error(`ID "${this.id}" is taken`), { type: "unavailable-id" }));
        return;
      }
      registry.set(this.id, this);
      this.disconnected = false;
      this.open = true;
      this.emit("open", this.id);
    }

    on(event: string, listener: (...args: unknown[]) => void): this {
      const set = this.listeners.get(event) ?? new Set();
      set.add(listener);
      this.listeners.set(event, set);
      return this;
    }

    removeAllListeners(): void {
      this.listeners.clear();
    }

    emit(event: string, ...args: unknown[]): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
    }

    connect(targetId: string, options?: { label?: string }): FakeDataConnection {
      const label = options?.label ?? SHARE_CHANNEL_LABEL;
      const local = new FakeDataConnection(targetId, label);
      this.connections.add(local);
      queueMicrotask(() => {
        if (this.destroyed) return;
        const target = registry.get(targetId);
        if (!target || target.destroyed || target.disconnected) {
          this.emit("error", Object.assign(new Error(`Could not connect to peer ${targetId}`), { type: "peer-unavailable" }));
          return;
        }
        const remote = new FakeDataConnection(this.id, label);
        local.peerEnd = remote;
        remote.peerEnd = local;
        target.connections.add(remote);
        target.emit("connection", remote);
        queueMicrotask(() => {
          if (local.dataChannel.readyState === "closed" || remote.dataChannel.readyState === "closed") return;
          local.markOpen();
          remote.markOpen();
        });
      });
      return local;
    }

    simulateSignalingDisconnect(): void {
      if (this.destroyed || this.disconnected) return;
      this.disconnected = true;
      this.open = false;
      if (registry.get(this.id) === this) registry.delete(this.id);
      this.emit("disconnected");
    }

    reconnect(): void {
      if (this.destroyed || !this.disconnected) return;
      queueMicrotask(() => this.register());
    }

    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      this.open = false;
      this.disconnected = true;
      if (registry.get(this.id) === this) registry.delete(this.id);
      for (const conn of [...this.connections]) conn.close();
      this.connections.clear();
      this.emit("close");
    }
  }

  const created: FakePeer[] = [];
  const createPeer: PeerFactory = (id?: string) => {
    const peer = new FakePeer(id);
    created.push(peer);
    return peer;
  };
  return { createPeer, registry, created };
}

describe("wire chunking", () => {
  it("wraps small frames in a single chunk and splits frames larger than 15.5 KiB", async () => {
    const received: Uint8Array[] = [];
    const bad = vi.fn();
    const decode = createChunkDecoder(frame => received.push(frame), bad);

    const small = new Uint8Array([1, 2, 3, 4, 5]);
    const smallChunks = encodeWireChunks(small);
    expect(smallChunks).toHaveLength(1);
    decode(smallChunks[0]);

    const large = new Uint8Array(CHUNK_PAYLOAD_BYTES * 3 + 123);
    for (let i = 0; i < large.length; i += 1) large[i] = i & 0xff;
    const largeChunks = encodeWireChunks(large);
    expect(largeChunks).toHaveLength(4);
    for (const chunk of largeChunks) expect(chunk.byteLength).toBeLessThanOrEqual(CHUNK_PAYLOAD_BYTES + 1);
    for (const chunk of largeChunks) decode(chunk);

    // Also supports Blob delivery (Safari/Firefox WebRTC fallback).
    const blobFrame = new Uint8Array([9, 8, 7]);
    decode(new Blob([encodeWireChunks(blobFrame)[0]!]));

    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[0]).toEqual(small);
    expect(received[1]).toEqual(large);
    expect(received[2]).toEqual(blobFrame);
    expect(bad).not.toHaveBeenCalled();
  });

  it("rejects empty and oversize frames cleanly", async () => {
    expect(encodeWireChunks(new Uint8Array(0))).toEqual([]);
    expect(encodeWireChunks(new Uint8Array(MAX_PEER_FRAME_BYTES + 1))).toEqual([]);

    const received: Uint8Array[] = [];
    const bad = vi.fn();
    const decode = createChunkDecoder(frame => received.push(frame), bad);
    // Feed chunks whose total exceeds MAX_PEER_FRAME_BYTES.
    const hugeChunk = new Uint8Array(1 + 100_000);
    hugeChunk[0] = 1; // TAG_MORE
    decode(hugeChunk);
    decode(hugeChunk);
    decode(hugeChunk);
    await vi.waitFor(() => expect(bad).toHaveBeenCalledTimes(1));
    expect(received).toHaveLength(0);
  });
});

describe("ICE configuration", () => {
  it("falls back to public Google and Cloudflare STUN servers and honors device TURN overrides", () => {
    const memory = new Map<string, string>();
    const storage = { getItem: (key: string) => memory.get(key) ?? null };
    expect(resolveIceServers(storage)).toEqual({ servers: DEFAULT_ICE_SERVERS, origin: "default" });

    memory.set(SHARE_ICE_SERVERS_STORAGE_KEY, JSON.stringify([{ urls: "turns:turn.example:5349", username: "u", credential: "p" }]));
    expect(resolveIceServers(storage)).toEqual({
      servers: [{ urls: "turns:turn.example:5349", username: "u", credential: "p" }],
      origin: "device",
    });

    // Rejects invalid schemes and broken JSON.
    expect(parseIceServers("not json")).toBeNull();
    expect(parseIceServers(JSON.stringify([{ urls: "https://not-ice.example" }]))).toBeNull();
    memory.set(SHARE_ICE_SERVERS_STORAGE_KEY, "{broken");
    expect(resolveIceServers(storage)).toEqual({ servers: DEFAULT_ICE_SERVERS, origin: "default" });
  });
});

describe("PeerJS room transport", () => {
  it("connects host and guests directly, chunks large frames, and caps guest count at 7", async () => {
    const server = createFakePeerServer();
    const clock = fakeTimers();
    const hostFrames: Uint8Array[] = [];
    const hostPeerCounts: number[] = [];
    const host = connectPeerRoom({
      role: "host",
      hostPeerId: "fe-share-0123456789abcdef0123456789abcdef",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: {
        open() {},
        frame(frame) { hostFrames.push(frame); },
        peers(count) { hostPeerCounts.push(count); },
        down() {},
      },
    });
    await vi.waitFor(() => expect(host.state()).toBe("open"));
    expect(hostPeerCounts.at(-1)).toBe(1);

    const guestFrames: Uint8Array[] = [];
    const guest = connectPeerRoom({
      role: "guest",
      hostPeerId: "fe-share-0123456789abcdef0123456789abcdef",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: {
        open() {},
        frame(frame) { guestFrames.push(frame); },
        peers() {},
        down() {},
      },
    });
    await vi.waitFor(() => expect(guest.state()).toBe("open"));
    await vi.waitFor(() => expect(hostPeerCounts.at(-1)).toBe(2));

    // Exchange both a large (>16 KiB) host frame and a guest frame.
    const big = new Uint8Array(40_000);
    big.fill(42);
    expect(host.send(big)).toBe(true);
    expect(guest.send(new Uint8Array([7, 8, 9]))).toBe(true);
    await vi.waitFor(() => expect(guestFrames).toHaveLength(1));
    await vi.waitFor(() => expect(hostFrames).toHaveLength(1));
    expect(guestFrames[0]).toEqual(big);
    expect(hostFrames[0]).toEqual(new Uint8Array([7, 8, 9]));

    // Connect 6 more guests (total 7) and verify an 8th is rejected.
    const extraGuests = [];
    for (let i = 0; i < MAX_PEER_GUESTS - 1; i += 1) {
      extraGuests.push(connectPeerRoom({
        role: "guest",
        hostPeerId: "fe-share-0123456789abcdef0123456789abcdef",
        createPeer: server.createPeer,
        timers: clock.timers,
        random: () => 0.5,
        events: { open() {}, frame() {}, peers() {}, down() {} },
      }));
    }
    await vi.waitFor(() => expect(hostPeerCounts.at(-1)).toBe(1 + MAX_PEER_GUESTS));

    const rejectedDown = vi.fn();
    const eighth = connectPeerRoom({
      role: "guest",
      hostPeerId: "fe-share-0123456789abcdef0123456789abcdef",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: { open() {}, frame() {}, peers() {}, down: rejectedDown },
    });
    await vi.waitFor(() => expect(rejectedDown).toHaveBeenCalled());
    expect(hostPeerCounts.at(-1)).toBe(1 + MAX_PEER_GUESTS);

    eighth.close(true);
    for (const extra of extraGuests) extra.close(true);
    guest.close(true);
    host.close(true);
  });

  it("waits cleanly for a host that has not started yet, then connects on retry", async () => {
    const server = createFakePeerServer();
    const clock = fakeTimers();
    const downReasons: string[] = [];
    const guest = connectPeerRoom({
      role: "guest",
      hostPeerId: "fe-share-host-later",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: {
        open() {},
        frame() {},
        peers() {},
        down(reason) { downReasons.push(reason); },
      },
    });
    await vi.waitFor(() => expect(downReasons).toContain("Waiting for the sharer."));
    expect(guest.state()).toBe("waiting");

    // Host starts now; guest redials on timer without needing a brand new anonymous Peer.
    const peersBefore = server.created.length;
    const host = connectPeerRoom({
      role: "host",
      hostPeerId: "fe-share-host-later",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: { open() {}, frame() {}, peers() {}, down() {} },
    });
    await vi.waitFor(() => expect(host.state()).toBe("open"));
    clock.advance(2000);
    await vi.waitFor(() => expect(guest.state()).toBe("open"));
    expect(server.created.length).toBe(peersBefore + 1);

    guest.close(true);
    host.close(true);
  });

  it("grants reload grace on unavailable-id before reporting conflict, then recovers when the other host leaves", async () => {
    const server = createFakePeerServer();
    const clock = fakeTimers();
    const hostA = connectPeerRoom({
      role: "host",
      hostPeerId: "fe-share-conflict",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: { open() {}, frame() {}, peers() {}, down() {} },
    });
    await vi.waitFor(() => expect(hostA.state()).toBe("open"));

    const conflicts: boolean[] = [];
    const hostB = connectPeerRoom({
      role: "host",
      hostPeerId: "fe-share-conflict",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: {
        open() {},
        frame() {},
        peers() {},
        down() {},
        conflict(active) { conflicts.push(active); },
      },
    });

    // Attempts 1 and 2 are silent reload grace retries.
    await vi.waitFor(() => expect(server.created.length).toBe(2));
    expect(conflicts).toEqual([]);
    clock.advance(1600);
    await vi.waitFor(() => expect(server.created.length).toBe(3));
    expect(conflicts).toEqual([]);

    // Attempt 3 triggers conflict(true).
    clock.advance(1600);
    await vi.waitFor(() => expect(conflicts).toEqual([true]));

    // Once hostA closes, hostB registers and clears conflict.
    hostA.close(true);
    clock.advance(6000);
    await vi.waitFor(() => expect(hostB.state()).toBe("open"));
    expect(conflicts).toEqual([true, false]);

    hostB.close(true);
  });

  it("keeps live DataChannels open across a PeerJS signaling blip and flushes on graceful close", async () => {
    const server = createFakePeerServer();
    const clock = fakeTimers();
    const hostDown = vi.fn();
    const guestFrames: Uint8Array[] = [];

    const host = connectPeerRoom({
      role: "host",
      hostPeerId: "fe-share-blip",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      closeFlushMs: 80,
      events: { open() {}, frame() {}, peers() {}, down: hostDown },
    });
    await vi.waitFor(() => expect(host.state()).toBe("open"));
    const hostPeer = server.created[0]!;

    const guest = connectPeerRoom({
      role: "guest",
      hostPeerId: "fe-share-blip",
      createPeer: server.createPeer,
      timers: clock.timers,
      random: () => 0.5,
      events: { open() {}, frame(frame) { guestFrames.push(frame); }, peers() {}, down() {} },
    });
    await vi.waitFor(() => expect(guest.state()).toBe("open"));

    // Signaling drops on host, but DataChannel stays alive and still carries frames.
    hostPeer.simulateSignalingDisconnect();
    expect(hostDown).not.toHaveBeenCalled();
    expect(host.send(new Uint8Array([11, 22]))).toBe(true);
    await vi.waitFor(() => expect(guestFrames).toEqual([new Uint8Array([11, 22])]));

    // Signaling reconnects quietly after 2s.
    clock.advance(2100);
    await vi.waitFor(() => expect(hostPeer.open).toBe(true));

    // Graceful close waits closeFlushMs before destroying the peer; close(true) destroys immediately.
    host.close();
    expect(hostPeer.destroyed).toBe(false);
    clock.advance(90);
    expect(hostPeer.destroyed).toBe(true);

    guest.close(true);
  });
});

describe("share panel status precedence", () => {
  const baseState = (): ShareState => ({
    role: "guest",
    starting: false,
    error: null,
    host: null,
    guest: { connection: "waiting", problem: "The connection to the sharer was lost.", others: 0, host: "ended", incompatible: false, otherBuild: false, left: false },
    invite: { key: "k", relay: null },
  });

  it("keeps the stopped-sharing message after a P2P host closes the data channel", () => {
    expect(guestLine(baseState())).toBe("The sharer stopped sharing. This stays as they left it.");
  });

  it("shows waiting cleanly without a Reconnecting prefix when the host has not started yet", () => {
    const state = baseState();
    state.guest!.host = "unknown";
    state.guest!.problem = "Waiting for the sharer.";
    expect(guestLine(state)).toBe("Waiting for the sharer.");
  });

  it("shows host conflict even while PeerJS registration is retrying", () => {
    const state: ShareState = {
      role: "host",
      starting: false,
      error: null,
      host: { connection: "waiting", problem: "Another page is sharing with this link too.", others: 0, conflict: true },
      guest: null,
      invite: null,
    };
    expect(hostLine(state)).toBe("Another page is sharing with this link too. Stop one of them.");
  });
});
