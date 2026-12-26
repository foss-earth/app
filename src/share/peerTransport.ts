/**
 * Peer-to-peer WebRTC transport shared by live sharing (docs/docs/proposals/live-sharing.html)
 * and remote agent control, using PeerJS just like 0SFS remote control: both ends open the static
 * site (such as GitHub Pages) with no local server or tunnel, discover each other through PeerJS
 * signaling using an ID derived from a shared secret, and exchange end-to-end encrypted frames
 * over reliable WebRTC data channels.
 */
import Peer, { type DataConnection, type PeerConnectOption, type PeerOptions } from "peerjs";
import type { ShareRole } from "./crypto";
import { resolveIceServers } from "./iceConfig";
import type { RelayConnection, RelayEvents, RelayState, RelayTimers } from "./transport";
import { CHUNK_PAYLOAD_BYTES, MAX_PEER_FRAME_BYTES, createChunkDecoder, encodeWireChunks } from "./wireChunks";
export { CHUNK_PAYLOAD_BYTES, MAX_PEER_FRAME_BYTES, createChunkDecoder, encodeWireChunks };

/** Data channel label; keeps unrelated PeerJS connections off the share. */
export const SHARE_CHANNEL_LABEL = "foss-earth-share-v1";
/** Host + 7 guests = 8 peers per share, matching the WebSocket relay limit. */
export const MAX_PEER_GUESTS = 7;
/** Drop a frame for a slow guest rather than letting its send queue grow unbounded. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const REGISTRATION_TIMEOUT_MS = 10_000;
const SETUP_TIMEOUT_MS = 15_000;
const RETRY_MS = [1000, 2000, 4000, 8000, 15_000];
const WAITING_FOR_HOST_MS = [1500, 2500, 4000, 6000, 8000];
/** Quietly retry a freshly reloaded host tab's peer ID before warning of a second host. */
const RELOAD_GRACE_ATTEMPTS = 2;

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

/** Minimal RTC stats surface needed to inspect the selected remote ICE candidate address. */
export interface PeerStatsReportLike {
  forEach(callback: (stat: Record<string, unknown>, key?: string) => void): void;
}

/** Minimal DataConnection surface used by peerTransport, for clean unit testing without WebRTC. */
export interface PeerDataConnectionLike {
  readonly peer: string;
  readonly label: string;
  readonly open: boolean;
  readonly serialization?: string;
  readonly dataChannel?: Pick<RTCDataChannel, "readyState" | "bufferedAmount"> | null;
  readonly peerConnection?: (Pick<RTCPeerConnection, "iceConnectionState" | "addEventListener" | "removeEventListener"> & {
    getStats?(): Promise<PeerStatsReportLike>;
  }) | null;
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

export interface PeerRoute {
  readonly address: string | null;
  readonly directLan: boolean;
}

const unknownRoute: PeerRoute = { address: null, directLan: false };

function localIp(address: string): boolean {
  // Only numeric addresses from the browser. A name, including an mDNS name,
  // or an address withheld by the browser cannot establish local access.
  if (address.includes(":")) {
    if (!/^[a-f0-9:.]+$/i.test(address)) return false;
    let ip: string;
    try { ip = new URL(`http://[${address}]/`).hostname.slice(1, -1); }
    catch { return false; }
    if (ip === "::1" || /^(?:f[cd][a-f0-9]{2}|fe[89ab][a-f0-9]):/.test(ip)) return true;
    const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(ip);
    if (!mapped) return false;
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return localIp([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/** Use only the pair carrying data. An unused private ICE candidate is not evidence of a LAN connection. */
export async function readPeerRoute(connection: PeerDataConnectionLike): Promise<PeerRoute> {
  const pc = connection.peerConnection;
  if (!pc?.getStats) return unknownRoute;
  try {
    const report = await pc.getStats();
    const stats = new Map<string, Record<string, unknown>>();
    const selected = new Set<string>();
    const nominated: string[] = [];
    report.forEach((stat, key) => {
      const id = typeof stat.id === "string" ? stat.id : key;
      if (id) stats.set(id, stat);
      if (stat.type === "transport" && typeof stat.selectedCandidatePairId === "string") {
        selected.add(stat.selectedCandidatePairId);
      }
      if (id && stat.type === "candidate-pair" && stat.state === "succeeded") {
        if (stat.selected === true) selected.add(id);
        else if (stat.nominated === true && stat.selected !== false) nominated.push(id);
      }
    });
    // Some browsers report only the nominated pair. Ambiguity requires approval.
    const ids = selected.size ? [...selected] : nominated;
    if (ids.length !== 1) return unknownRoute;
    const pair = stats.get(ids[0]!);
    if (pair?.type !== "candidate-pair" || pair.state !== "succeeded" || typeof pair.remoteCandidateId !== "string") return unknownRoute;
    const remote = stats.get(pair.remoteCandidateId);
    if (remote?.type !== "remote-candidate") return unknownRoute;
    const raw = typeof remote.address === "string" ? remote.address : remote.ip;
    const address = typeof raw === "string" ? raw.trim() || null : null;
    const local = typeof pair.localCandidateId === "string" ? stats.get(pair.localCandidateId) : null;
    const directLan = local?.type === "local-candidate" && local.candidateType === "host"
      && remote.candidateType === "host" && address !== null && localIp(address);
    return { address, directLan };
  } catch {
    return unknownRoute;
  }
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

export interface PeerRoomEvents extends Omit<RelayEvents, "frame"> {
  frame(frame: Uint8Array, peerId?: string): void;
  /** Called on the host when another page already holds this channel's deterministic peer ID. */
  conflict?(active: boolean): void;
  /** Called on the host when a guest data channel opens. */
  peerOpen?(peerId: string, connection: PeerDataConnectionLike): void;
  /** Called on the host when a guest data channel closes. */
  peerClose?(peerId: string): void;
}

export interface PeerRoomConnection extends RelayConnection {
  /** Sends a sealed frame to one open guest on the host. */
  sendTo(peerId: string, frame: Uint8Array<ArrayBuffer>): boolean;
  /** Immediately closes one guest connection on the host. */
  disconnectPeer(peerId: string): void;
}

export interface PeerRoomOptions {
  role: ShareRole;
  /** Deterministic PeerJS ID of the host (derived from the shared secret). */
  hostPeerId: string;
  createPeer: PeerFactory;
  events: PeerRoomEvents;
  /** Data channel label; defaults to SHARE_CHANNEL_LABEL. */
  channelLabel?: string;
  /** Maximum reassembled frame size in bytes; defaults to MAX_PEER_FRAME_BYTES. */
  maxFrameBytes?: number;
  /** Maximum concurrent guests on the host; defaults to MAX_PEER_GUESTS. */
  maxGuests?: number;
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

function channelCanSend(connection: PeerDataConnectionLike, maxBufferedBytes: number): boolean {
  if (!connection.open) return false;
  const channel = connection.dataChannel;
  if (!channel) return true;
  return channel.readyState === "open" && channel.bufferedAmount <= maxBufferedBytes;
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
 * Connects one end of a peer-to-peer room over PeerJS WebRTC data channels.
 *
 * Host registers under `hostPeerId` and accepts up to `maxGuests` guests (broadcast via `send` or
 * point-to-point via `sendTo`). Guest registers anonymously and dials `hostPeerId`, retrying
 * cleanly whenever the host is offline, reloads, or the network blips.
 */
export function connectPeerRoom(options: PeerRoomOptions): PeerRoomConnection {
  const channelLabel = options.channelLabel ?? SHARE_CHANNEL_LABEL;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_PEER_FRAME_BYTES;
  const maxGuests = options.maxGuests ?? MAX_PEER_GUESTS;
  const maxBufferedBytes = Math.max(MAX_BUFFERED_BYTES, maxFrameBytes * 2);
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

  // Host state: open + pending guest data connections, keyed by unique connection key.
  const pendingGuests = new Set<PeerDataConnectionLike>();
  const openGuests = new Set<PeerDataConnectionLike>();
  const guestById = new Map<string, PeerDataConnectionLike>();
  const idByGuest = new Map<PeerDataConnectionLike, string>();
  let nextGuestKey = 1;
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

  const clearHostGuests = (): void => {
    const previouslyOpen = [...openGuests].map(conn => idByGuest.get(conn)).filter((id): id is string => Boolean(id));
    for (const guest of [...pendingGuests, ...openGuests]) {
      try { guest.close(); } catch { /* ignore */ }
    }
    pendingGuests.clear();
    openGuests.clear();
    guestById.clear();
    idByGuest.clear();
    for (const peerId of previouslyOpen) options.events.peerClose?.(peerId);
  };

  const scheduleRestart = (reason: string, schedule: readonly number[], fatal = false): void => {
    if (stopped) return;
    regTimer = clearTimer(regTimer);
    signalTimer = clearTimer(signalTimer);
    closeGuestConn();
    clearHostGuests();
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
    if (stopped || conn.label !== channelLabel || openGuests.size + pendingGuests.size >= maxGuests) {
      try { conn.close(); } catch { /* ignore */ }
      return;
    }
    const basePeerId = conn.peer || `peer-${nextGuestKey}`;
    const connId = guestById.has(basePeerId) ? `${basePeerId}#${nextGuestKey++}` : basePeerId;
    nextGuestKey += 1;
    pendingGuests.add(conn);
    guestById.set(connId, conn);
    idByGuest.set(conn, connId);
    const decode = createChunkDecoder(
      frame => { if (!stopped && openGuests.has(conn)) options.events.frame(frame, connId); },
      () => { try { conn.close(); } catch { /* ignore */ } },
      maxFrameBytes,
    );
    const drop = (): void => {
      const wasOpen = openGuests.delete(conn);
      pendingGuests.delete(conn);
      if (guestById.get(connId) === conn) guestById.delete(connId);
      idByGuest.delete(conn);
      detachIce();
      if (wasOpen) {
        options.events.peerClose?.(connId);
        announceHostPeers();
      }
    };
    const detachIce = attachIceFailureWatch(conn, () => { try { conn.close(); } catch { /* ignore */ } drop(); });
    const onOpen = (): void => {
      if (stopped || !pendingGuests.has(conn)) return;
      pendingGuests.delete(conn);
      openGuests.add(conn);
      options.events.peerOpen?.(connId, conn);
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
        label: channelLabel,
        reliable: true,
        serialization: "raw",
      });
    } catch {
      scheduleGuestRedial("Could not reach the sharer.", RETRY_MS);
      return;
    }
    hostConn = conn;
    const decode = createChunkDecoder(
      frame => { if (!stopped && hostConn === conn) options.events.frame(frame, options.hostPeerId); },
      () => { if (hostConn === conn) scheduleGuestRedial("Received a damaged frame from the sharer.", RETRY_MS); },
      maxFrameBytes,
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
    clearHostGuests();
    const current = peer;
    peer = null;
    destroyPeer(current);
  };

  const sendChunks = (target: PeerDataConnectionLike, chunks: readonly Uint8Array<ArrayBuffer>[]): boolean => {
    if (!channelCanSend(target, maxBufferedBytes)) return false;
    try { for (const chunk of chunks) target.send(chunk); return true; }
    catch { return false; }
  };

  const connection: PeerRoomConnection = {
    send(frame) {
      if (stopped || state !== "open") return false;
      const chunks = encodeWireChunks(frame, maxFrameBytes);
      if (chunks.length === 0) return false;
      if (options.role === "guest") {
        return hostConn ? sendChunks(hostConn, chunks) : false;
      }
      // Host broadcasts to every open guest.
      let sent = 0;
      for (const guest of [...openGuests]) {
        if (sendChunks(guest, chunks)) sent += 1;
      }
      return sent > 0 || openGuests.size === 0;
    },
    sendTo(peerId, frame) {
      if (stopped || state !== "open" || options.role !== "host") return false;
      const target = guestById.get(peerId);
      if (!target || !openGuests.has(target)) return false;
      const chunks = encodeWireChunks(frame, maxFrameBytes);
      if (chunks.length === 0) return false;
      return sendChunks(target, chunks);
    },
    disconnectPeer(peerId) {
      const target = guestById.get(peerId);
      if (!target) return;
      try { target.close(); } catch { /* ignore */ }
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
