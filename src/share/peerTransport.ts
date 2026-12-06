/**
 * Peer-to-peer WebRTC transport for live sharing (docs/docs/proposals/live-sharing.html), using
 * PeerJS just like 0SFS remote control: both ends open the static site (such as GitHub Pages) with
 * no local server or tunnel, discover each other through PeerJS signaling using an ID derived from
 * the share key, and exchange end-to-end encrypted frames over reliable WebRTC data channels.
 */
import Peer, { type DataConnection, type PeerConnectOption, type PeerOptions } from "peerjs";
import type { ShareRole } from "./crypto";
import { resolveIceServers } from "./iceConfig";
import type { RelayConnection, RelayEvents, RelayState, RelayTimers } from "./transport";

/** Data channel label; keeps unrelated PeerJS connections off the share. */
export const SHARE_CHANNEL_LABEL = "foss-earth-share-v1";
/** Host + 7 guests = 8 peers per share, matching the WebSocket relay limit. */
export const MAX_PEER_GUESTS = 7;
/** Below WebRTC's 16 KiB safe SCTP message size across Chrome, Firefox and Safari. */
export const CHUNK_PAYLOAD_BYTES = 15_500;
/** Hard cap on a reassembled frame, matching vite/shareRelay.ts. */
export const MAX_PEER_FRAME_BYTES = 256 * 1024;
/** Drop a frame for a slow guest rather than letting its send queue grow unbounded. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const REGISTRATION_TIMEOUT_MS = 10_000;
const SETUP_TIMEOUT_MS = 15_000;
const RETRY_MS = [1000, 2000, 4000, 8000, 15_000];
const WAITING_FOR_HOST_MS = [1500, 2500, 4000, 6000, 8000];
/** Quietly retry a freshly reloaded host tab's peer ID before warning of a second host. */
const RELOAD_GRACE_ATTEMPTS = 2;

const TAG_WHOLE = 0;
const TAG_MORE = 1;
const TAG_LAST = 2;

const FATAL_PEER_ERRORS = new Set(["browser-incompatible", "invalid-id", "invalid-key", "ssl-unavailable"]);

const PEER_ERROR_DETAIL: Readonly<Record<string, string>> = {
  "browser-incompatible": "This browser does not support peer-to-peer WebRTC sharing.",
  "peer-unavailable": "Waiting for the sharer.",
  "unavailable-id": "Another page is sharing with this link too.",
  "invalid-id": "The share link's peer ID was rejected by the pairing service.",
  "invalid-key": "The pairing service rejected this application.",
  "network": "Lost the connection to the pairing service.",
  "server-error": "The pairing service returned an error.",
  "socket-error": "Could not reach the pairing service.",
  "socket-closed": "The pairing service closed the connection.",
  "ssl-unavailable": "The pairing service requires https.",
  "webrtc": "Could not connect directly. A firewall may be blocking peer-to-peer connections.",
};

/** Minimal DataConnection surface used by peerTransport, for clean unit testing without WebRTC. */
export interface PeerDataConnectionLike {
  readonly peer: string;
  readonly label: string;
  readonly open: boolean;
  readonly serialization?: string;
  readonly dataChannel?: Pick<RTCDataChannel, "readyState" | "bufferedAmount"> | null;
  readonly peerConnection?: Pick<RTCPeerConnection, "iceConnectionState" | "addEventListener" | "removeEventListener"> | null;
  send(data: Uint8Array<ArrayBuffer>): void;
  close(): void;
  on(event: "open" | "close", listener: () => void): unknown;
  on(event: "data", listener: (data: unknown) => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  off?(event: string, listener: (...args: never[]) => void): unknown;
}

/** Minimal PeerJS Peer surface used by peerTransport. */
export interface PeerEndpointLike {
  readonly id?: string;
  readonly open: boolean;
  readonly disconnected: boolean;
  readonly destroyed: boolean;
  connect(peer: string, options?: PeerConnectOption): PeerDataConnectionLike;
  reconnect(): void;
  destroy(): void;
  on(event: "open", listener: (id: string) => void): unknown;
  on(event: "connection", listener: (connection: PeerDataConnectionLike) => void): unknown;
  on(event: "disconnected" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  removeAllListeners?(): unknown;
}

export type PeerFactory = (id?: string) => PeerEndpointLike;

/** Splits a sealed binary frame into SCTP-safe chunks (<= 15.5 KiB payload each). */
export function encodeWireChunks(frame: Uint8Array): Uint8Array<ArrayBuffer>[] {
  if (frame.byteLength === 0 || frame.byteLength > MAX_PEER_FRAME_BYTES) return [];
  if (frame.byteLength <= CHUNK_PAYLOAD_BYTES) {
    const out = new Uint8Array(1 + frame.byteLength);
    out[0] = TAG_WHOLE;
    out.set(frame, 1);
    return [out];
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0; offset < frame.byteLength; offset += CHUNK_PAYLOAD_BYTES) {
    const end = Math.min(offset + CHUNK_PAYLOAD_BYTES, frame.byteLength);
    const slice = frame.subarray(offset, end);
    const out = new Uint8Array(1 + slice.byteLength);
    out[0] = end >= frame.byteLength ? TAG_LAST : TAG_MORE;
    out.set(slice, 1);
    chunks.push(out);
  }
  return chunks;
}

/** Reassembles ordered wire chunks back into complete sealed frames, bounded by MAX_PEER_FRAME_BYTES. */
export function createChunkDecoder(onFrame: (frame: Uint8Array) => void, onBadFrame?: () => void): (raw: unknown) => void {
  let parts: Uint8Array[] = [];
  let total = 0;
  let queue: Promise<void> = Promise.resolve();

  const feed = (bytes: Uint8Array): void => {
    if (bytes.byteLength < 2) { parts = []; total = 0; onBadFrame?.(); return; }
    const tag = bytes[0];
    const payload = bytes.subarray(1);
    if (tag === TAG_WHOLE) {
      parts = []; total = 0;
      if (payload.byteLength > MAX_PEER_FRAME_BYTES) { onBadFrame?.(); return; }
      onFrame(payload);
      return;
    }
    if (tag !== TAG_MORE && tag !== TAG_LAST) {
      parts = []; total = 0;
      onBadFrame?.();
      return;
    }
    if (total + payload.byteLength > MAX_PEER_FRAME_BYTES) {
      parts = []; total = 0;
      onBadFrame?.();
      return;
    }
    parts.push(payload.slice());
    total += payload.byteLength;
    if (tag === TAG_LAST) {
      const full = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) { full.set(part, offset); offset += part.byteLength; }
      parts = []; total = 0;
      onFrame(full);
    }
  };

  return (raw: unknown) => {
    if (raw instanceof Uint8Array) { queue = queue.then(() => feed(raw)); return; }
    if (raw instanceof ArrayBuffer) { queue = queue.then(() => feed(new Uint8Array(raw))); return; }
    if (ArrayBuffer.isView(raw)) {
      const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      queue = queue.then(() => feed(view));
      return;
    }
    if (typeof Blob !== "undefined" && raw instanceof Blob) {
      queue = queue.then(() => raw.arrayBuffer()).then(buffer => feed(new Uint8Array(buffer))).catch(() => { onBadFrame?.(); });
      return;
    }
    onBadFrame?.();
  };
}

/** Browser PeerJS factory configured like 0SFS remote: HTTPS signaling on 443, no referrer, STUN + optional TURN. */
export function createBrowserPeerFactory(storage?: Pick<Storage, "getItem"> | null): PeerFactory {
  return (id?: string) => {
    const options: PeerOptions = {
      secure: true,
      port: 443,
      debug: 0,
      referrerPolicy: "no-referrer",
      config: { iceServers: resolveIceServers(storage).servers },
    };
    const peer = id ? new Peer(id, options) : new Peer(options);
    return peer as unknown as PeerEndpointLike;
  };
}

export interface PeerRoomEvents extends RelayEvents {
  /** Called on the host when another page already holds this share's deterministic peer ID. */
  conflict?(active: boolean): void;
}

export interface PeerRoomOptions {
  role: ShareRole;
  /** Deterministic PeerJS ID of the host (derived from the share key). */
  hostPeerId: string;
  createPeer: PeerFactory;
  events: PeerRoomEvents;
  timers?: RelayTimers;
  onWake?(callback: () => void): () => void;
  random?(): number;
  /** Brief delay before tearing down open DataChannels on close(), so final end/leave frames flush. */
  closeFlushMs?: number;
}

function errorTypeOf(error: unknown): string {
  const value = (error as { type?: unknown } | undefined)?.type;
  return typeof value === "string" ? value : "unknown";
}

function errorMessageOf(error: unknown): string {
  const value = (error as { message?: unknown } | undefined)?.message;
  return typeof value === "string" ? value : "";
}

function backoffMs(schedule: readonly number[], attempt: number, random: () => number): number {
  const base = schedule[Math.min(attempt, schedule.length - 1)]!;
  return Math.round(base * (0.8 + random() * 0.4));
}

function channelCanSend(connection: PeerDataConnectionLike): boolean {
  if (!connection.open) return false;
  const channel = connection.dataChannel;
  if (!channel) return true;
  return channel.readyState === "open" && channel.bufferedAmount <= MAX_BUFFERED_BYTES;
}

function attachIceFailureWatch(connection: PeerDataConnectionLike, onFailed: () => void): () => void {
  const pc = connection.peerConnection;
  if (!pc || typeof pc.addEventListener !== "function") return () => {};
  const check = (): void => {
    if (pc.iceConnectionState === "failed") onFailed();
  };
  pc.addEventListener("iceconnectionstatechange", check);
  return () => { pc.removeEventListener("iceconnectionstatechange", check); };
}

/**
 * Connects one end of a live share over PeerJS WebRTC data channels.
 *
 * Host registers under `hostPeerId` and fans out encrypted frames to up to 7 guests.
 * Guest registers anonymously and dials `hostPeerId`, retrying cleanly whenever the host is offline,
 * reloads, or the network blips.
 */
export function connectPeerRoom(options: PeerRoomOptions): RelayConnection {
  const timers: RelayTimers = options.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: handle => clearTimeout(handle as number),
  };
  const random = options.random ?? Math.random;
  const flushMs = options.closeFlushMs ?? 0;

  let peer: PeerEndpointLike | null = null;
  let state: RelayState = "connecting";
  let stopped = false;
  let attempt = 0;
  let idTakenCount = 0;
  let retryTimer: unknown = null;
  let regTimer: unknown = null;
  let setupTimer: unknown = null;
  let signalTimer: unknown = null;
  let flushTimer: unknown = null;

  // Host state: open + pending guest data connections.
  const pendingGuests = new Set<PeerDataConnectionLike>();
  const openGuests = new Set<PeerDataConnectionLike>();
  // Guest state: single data connection to the host.
  let hostConn: PeerDataConnectionLike | null = null;
  let detachGuestIce: (() => void) | null = null;

  const clearTimer = (handle: unknown): null => {
    if (handle !== null) timers.clearTimeout(handle);
    return null;
  };

  const clearAllTimers = (): void => {
    retryTimer = clearTimer(retryTimer);
    regTimer = clearTimer(regTimer);
    setupTimer = clearTimer(setupTimer);
    signalTimer = clearTimer(signalTimer);
    flushTimer = clearTimer(flushTimer);
  };

  const destroyPeer = (target: PeerEndpointLike | null): void => {
    if (!target) return;
    try { target.removeAllListeners?.(); } catch { /* ignore */ }
    try { target.destroy(); } catch { /* ignore */ }
  };

  const announceHostPeers = (): void => {
    if (!stopped && options.role === "host") options.events.peers(1 + openGuests.size);
  };

  const closeGuestConn = (): void => {
    setupTimer = clearTimer(setupTimer);
    detachGuestIce?.();
    detachGuestIce = null;
    const current = hostConn;
    hostConn = null;
    if (current) {
      try { current.close(); } catch { /* ignore */ }
    }
  };

  const scheduleRestart = (reason: string, schedule: readonly number[], fatal = false): void => {
    if (stopped) return;
    regTimer = clearTimer(regTimer);
    signalTimer = clearTimer(signalTimer);
    closeGuestConn();
    for (const guest of [...pendingGuests, ...openGuests]) {
      try { guest.close(); } catch { /* ignore */ }
    }
    pendingGuests.clear();
    openGuests.clear();
    const current = peer;
    peer = null;
    destroyPeer(current);

    if (fatal) {
      state = "waiting";
      options.events.down(reason, null);
      return;
    }
    const wait = backoffMs(schedule, attempt, random);
    attempt += 1;
    state = "waiting";
    retryTimer = clearTimer(retryTimer);
    retryTimer = timers.setTimeout(() => { retryTimer = null; startPeer(); }, wait);
    options.events.down(reason, wait);
  };

  const scheduleGuestRedial = (reason: string, schedule: readonly number[]): void => {
    if (stopped) return;
    closeGuestConn();
    const wait = backoffMs(schedule, attempt, random);
    attempt += 1;
    state = "waiting";
    retryTimer = clearTimer(retryTimer);
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      if (stopped) return;
      if (peer && peer.open && !peer.destroyed && !peer.disconnected) dialHost();
      else startPeer();
    }, wait);
    options.events.down(reason, wait);
  };

  const scheduleSignalingReconnect = (target: PeerEndpointLike): void => {
    if (stopped || peer !== target || target.destroyed || signalTimer !== null) return;
    signalTimer = timers.setTimeout(() => {
      signalTimer = null;
      if (stopped || peer !== target || target.destroyed || target.open) return;
      try { if (target.disconnected) target.reconnect(); } catch { /* Retry on next cycle. */ }
    }, 2000);
  };

  const attachHostGuest = (conn: PeerDataConnectionLike): void => {
    if (stopped || conn.label !== SHARE_CHANNEL_LABEL || openGuests.size + pendingGuests.size >= MAX_PEER_GUESTS) {
      try { conn.close(); } catch { /* ignore */ }
      return;
    }
    pendingGuests.add(conn);
    const decode = createChunkDecoder(
      frame => { if (!stopped && openGuests.has(conn)) options.events.frame(frame); },
      () => { try { conn.close(); } catch { /* ignore */ } },
    );
    const drop = (): void => {
      const wasOpen = openGuests.delete(conn);
      pendingGuests.delete(conn);
      detachIce();
      if (wasOpen) announceHostPeers();
    };
    const detachIce = attachIceFailureWatch(conn, () => { try { conn.close(); } catch { /* ignore */ } drop(); });
    const onOpen = (): void => {
      if (stopped || !pendingGuests.has(conn)) return;
      pendingGuests.delete(conn);
      openGuests.add(conn);
      announceHostPeers();
    };
    conn.on("open", onOpen);
    conn.on("data", decode);
    conn.on("close", drop);
    conn.on("error", drop);
    if (conn.open) onOpen();
  };

  const dialHost = (): void => {
    if (stopped || options.role !== "guest" || !peer || peer.destroyed || !peer.open) return;
    closeGuestConn();
    state = "connecting";
    let conn: PeerDataConnectionLike;
    try {
      conn = peer.connect(options.hostPeerId, {
        label: SHARE_CHANNEL_LABEL,
        reliable: true,
        serialization: "raw",
      });
    } catch {
      scheduleGuestRedial("Could not reach the sharer.", RETRY_MS);
      return;
    }
    hostConn = conn;
    const decode = createChunkDecoder(
      frame => { if (!stopped && hostConn === conn) options.events.frame(frame); },
      () => { if (hostConn === conn) scheduleGuestRedial("Received a damaged frame from the sharer.", RETRY_MS); },
    );
    detachGuestIce = attachIceFailureWatch(conn, () => {
      if (hostConn === conn) scheduleGuestRedial(PEER_ERROR_DETAIL.webrtc!, RETRY_MS);
    });
    setupTimer = timers.setTimeout(() => {
      setupTimer = null;
      if (hostConn === conn && !conn.open) scheduleGuestRedial(PEER_ERROR_DETAIL.webrtc!, RETRY_MS);
    }, SETUP_TIMEOUT_MS);

    const onOpen = (): void => {
      if (stopped || hostConn !== conn) return;
      setupTimer = clearTimer(setupTimer);
      attempt = 0;
      state = "open";
      options.events.open();
      options.events.peers(2);
    };
    conn.on("open", onOpen);
    conn.on("data", decode);
    conn.on("close", () => {
      if (stopped || hostConn !== conn) return;
      scheduleGuestRedial("The connection to the sharer was lost.", RETRY_MS);
    });
    conn.on("error", error => {
      if (stopped || hostConn !== conn) return;
      const type = errorTypeOf(error);
      const detail = type === "negotiation-failed"
        ? PEER_ERROR_DETAIL.webrtc!
        : PEER_ERROR_DETAIL[type] ?? (errorMessageOf(error) || "The connection to the sharer failed.");
      scheduleGuestRedial(detail, RETRY_MS);
    });
    if (conn.open) onOpen();
  };

  const startPeer = (): void => {
    if (stopped) return;
    retryTimer = clearTimer(retryTimer);
    regTimer = clearTimer(regTimer);
    signalTimer = clearTimer(signalTimer);
    state = "connecting";

    let created: PeerEndpointLike;
    try {
      created = options.createPeer(options.role === "host" ? options.hostPeerId : undefined);
    } catch (error) {
      scheduleRestart(error instanceof Error ? error.message : "Could not start peer-to-peer sharing.", RETRY_MS);
      return;
    }
    peer = created;
    let registered = false;

    regTimer = timers.setTimeout(() => {
      regTimer = null;
      if (peer === created && !registered) {
        scheduleRestart("Pairing service did not answer in time.", RETRY_MS);
      }
    }, REGISTRATION_TIMEOUT_MS);

    created.on("open", () => {
      if (stopped || peer !== created) return;
      registered = true;
      regTimer = clearTimer(regTimer);
      signalTimer = clearTimer(signalTimer);
      if (options.role === "host") {
        const wasOpen = state === "open";
        attempt = 0;
        idTakenCount = 0;
        options.events.conflict?.(false);
        state = "open";
        if (!wasOpen) {
          options.events.open();
          announceHostPeers();
        }
      } else if (!hostConn?.open) {
        dialHost();
      }
    });

    if (options.role === "host") {
      created.on("connection", conn => {
        if (stopped || peer !== created) { try { conn.close(); } catch { /* ignore */ } return; }
        attachHostGuest(conn);
      });
    }

    created.on("disconnected", () => {
      if (stopped || peer !== created) return;
      // Existing direct WebRTC data channels survive a signaling blip; reconnect signaling quietly.
      const hasLiveChannel = options.role === "host" ? openGuests.size > 0 : Boolean(hostConn?.open);
      if (hasLiveChannel) {
        scheduleSignalingReconnect(created);
        return;
      }
      scheduleRestart(PEER_ERROR_DETAIL.network!, RETRY_MS);
    });

    created.on("error", error => {
      if (stopped || peer !== created) return;
      const type = errorTypeOf(error);
      const detail = PEER_ERROR_DETAIL[type] ?? (errorMessageOf(error) || "The pairing service reported an error.");

      if (type === "unavailable-id" && options.role === "host") {
        idTakenCount += 1;
        if (idTakenCount <= RELOAD_GRACE_ATTEMPTS) {
          // A host tab that just reloaded may still be releasing its ID on the server.
          regTimer = clearTimer(regTimer);
          const stale = peer;
          peer = null;
          destroyPeer(stale);
          retryTimer = clearTimer(retryTimer);
          retryTimer = timers.setTimeout(() => { retryTimer = null; startPeer(); }, 1500);
          return;
        }
        options.events.conflict?.(true);
        scheduleRestart(detail, [5000, 8000, 10_000]);
        return;
      }

      if (type === "peer-unavailable" && options.role === "guest") {
        scheduleGuestRedial(PEER_ERROR_DETAIL["peer-unavailable"]!, WAITING_FOR_HOST_MS);
        return;
      }

      if (FATAL_PEER_ERRORS.has(type)) {
        scheduleRestart(detail, RETRY_MS, true);
        return;
      }

      const hasLiveChannel = options.role === "host" ? openGuests.size > 0 : Boolean(hostConn?.open);
      if (registered && hasLiveChannel) {
        scheduleSignalingReconnect(created);
        return;
      }
      scheduleRestart(detail, RETRY_MS);
    });

    created.on("close", () => {
      if (stopped || peer !== created) return;
      const hasLiveChannel = options.role === "host" ? openGuests.size > 0 : Boolean(hostConn?.open);
      if (!hasLiveChannel) scheduleRestart("The pairing service connection closed.", RETRY_MS);
    });
  };

  const stopWake = options.onWake?.(() => {
    if (stopped) return;
    if (state === "waiting") connection.retry();
    else if (peer && peer.disconnected && !peer.destroyed) {
      try { peer.reconnect(); } catch { /* ignore */ }
    }
  }) ?? (() => {});

  const teardownNow = (): void => {
    clearAllTimers();
    closeGuestConn();
    for (const guest of [...pendingGuests, ...openGuests]) {
      try { guest.close(); } catch { /* ignore */ }
    }
    pendingGuests.clear();
    openGuests.clear();
    const current = peer;
    peer = null;
    destroyPeer(current);
  };

  const connection: RelayConnection = {
    send(frame) {
      if (stopped || state !== "open") return false;
      const chunks = encodeWireChunks(frame);
      if (chunks.length === 0) return false;
      if (options.role === "guest") {
        if (!hostConn || !channelCanSend(hostConn)) return false;
        try { for (const chunk of chunks) hostConn.send(chunk); return true; }
        catch { return false; }
      }
      // Host broadcasts to every open guest.
      let sent = 0;
      for (const guest of [...openGuests]) {
        if (!channelCanSend(guest)) continue;
        try { for (const chunk of chunks) guest.send(chunk); sent += 1; }
        catch { /* Drop will be handled by the connection's close/error event. */ }
      }
      return sent > 0 || openGuests.size === 0;
    },
    state: () => state,
    retry() {
      if (stopped || state !== "waiting") return;
      retryTimer = clearTimer(retryTimer);
      if (options.role === "guest" && peer && peer.open && !peer.destroyed && !peer.disconnected) dialHost();
      else startPeer();
    },
    close(immediate = false) {
      if (stopped) {
        if (immediate) teardownNow();
        return;
      }
      stopped = true;
      state = "closed";
      stopWake();
      const hasOpen = options.role === "host" ? openGuests.size > 0 : Boolean(hostConn?.open);
      if (!immediate && flushMs > 0 && hasOpen) {
        clearAllTimers();
        flushTimer = timers.setTimeout(() => { flushTimer = null; teardownNow(); }, flushMs);
      } else {
        teardownNow();
      }
    },
  };

  startPeer();
  return connection;
}

export type { DataConnection };
