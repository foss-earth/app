/**
 * The live-sharing relay (docs/docs/proposals/live-sharing.html): a WebSocket pipe that passes each
 * peer's frames to the other peers in its room. Pages seal every frame end to end, so the relay
 * sees a room name derived from the share's key, never the key, and keeps nothing once a room
 * empties. `shareRelay()` serves it from `npm run dev` and `npm run preview`, on the page's own
 * origin; `scripts/share-relay.mjs` runs it on its own. It depends on nothing outside Node.
 */
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";

/** Where pages connect, on the origin that serves them unless a share names another relay. */
export const SHARE_RELAY_PATH = "/__foss-earth/share";
const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** A room name: base64url, as the pages derive it from the key. */
const ROOM = /^[A-Za-z0-9_-]{16,64}$/;
const CLIENT_KEY = /^[A-Za-z0-9+/]{22}==$/;

/** Close codes a page shows as a reason; 1000–1015 are the protocol's own. */
export const RELAY_CLOSE = { roomFull: 4001, busy: 4002, tooFast: 4003, tooSlow: 4004, tooLarge: 1009, protocol: 1002, goingAway: 1001 } as const;

export interface ShareRelayOptions {
  /** The path the relay answers on. Default SHARE_RELAY_PATH. */
  path?: string;
  /** Default 8: a host and the people watching. */
  maxPeersPerRoom?: number;
  /** Default 256. */
  maxRooms?: number;
  /** The largest message a peer may send, in bytes. Default 256 KiB. */
  maxMessageBytes?: number;
  /** The frames a peer may send each second, on average over two seconds. Default 120. */
  framesPerSecond?: number;
  /** A peer whose unsent frames exceed this is dropped as too slow; it reconnects and starts again. Default 8 MiB. */
  maxBufferedBytes?: number;
  /** How often the relay pings each peer and tells it the room is alive. Default 20 s. */
  heartbeatMs?: number;
  /** Whether a page from `origin` may connect. The default allows a page served by the same host only. */
  allowOrigin?(origin: string | undefined, request: IncomingMessage): boolean;
  /** Milliseconds, for the rate limit. Default performance.now. */
  now?(): number;
}

export interface ShareRelay {
  /** Takes a WebSocket upgrade on the relay's path. False leaves the request to another handler. */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** Rooms and peers now. */
  stats(): { rooms: number; peers: number };
  /** Closes every peer and stops the heartbeat. */
  close(): void;
}

interface Peer {
  socket: Duplex;
  room: string;
  buffer: Buffer;
  /** A fragmented message being received: its opcode and parts. */
  fragments: { opcode: number; parts: Buffer[]; bytes: number } | null;
  alive: boolean;
  tokens: number;
  refilled: number;
  closed: boolean;
}

/** The host of a request as the browser addressed it: a proxy's forwarded host first. */
function requestHost(request: IncomingMessage): string | undefined {
  const forwarded = request.headers["x-forwarded-host"];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
  return first || request.headers.host;
}

/** True when the page connecting was served by the host it connects to. */
export function sameHostOrigin(origin: string | undefined, request: IncomingMessage): boolean {
  if (origin === undefined) return true;
  let host: string;
  try { host = new URL(origin).host; } catch { return false; }
  const hosts = [requestHost(request), request.headers.host].filter((entry): entry is string => Boolean(entry));
  return hosts.some(entry => entry.toLowerCase() === host.toLowerCase());
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

function closePayload(code: number, reason: string): Buffer {
  const text = Buffer.from(reason.slice(0, 120), "utf8");
  const payload = Buffer.alloc(2 + text.length);
  payload.writeUInt16BE(code, 0);
  text.copy(payload, 2);
  return payload;
}

function refuse(socket: Duplex, status: number, text: string, headers: Record<string, string> = {}): void {
  const lines = [`HTTP/1.1 ${status} ${text}`, "Connection: close", "Content-Length: 0", ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
  socket.end(`${lines.join("\r\n")}\r\n\r\n`);
}

export function createShareRelay(options: ShareRelayOptions = {}): ShareRelay {
  const path = options.path ?? SHARE_RELAY_PATH;
  const maxPeers = options.maxPeersPerRoom ?? 8;
  const maxRooms = options.maxRooms ?? 256;
  const maxMessageBytes = options.maxMessageBytes ?? 256 * 1024;
  const rate = options.framesPerSecond ?? 120;
  const maxBuffered = options.maxBufferedBytes ?? 8 * 1024 * 1024;
  const allowOrigin = options.allowOrigin ?? sameHostOrigin;
  const now = options.now ?? (() => performance.now());
  const rooms = new Map<string, Set<Peer>>();
  let closed = false;

  const heartbeat = setInterval(() => {
    const tick = encodeFrame(0x1, Buffer.from(JSON.stringify({ type: "tick" })));
    const ping = encodeFrame(0x9, Buffer.alloc(0));
    for (const peers of rooms.values()) {
      for (const peer of peers) {
        if (!peer.alive) { drop(peer); continue; }
        peer.alive = false;
        write(peer, ping);
        write(peer, tick);
      }
    }
  }, options.heartbeatMs ?? 20_000);
  heartbeat.unref?.();

  function write(peer: Peer, data: Buffer): void {
    if (peer.closed) return;
    if (peer.socket.writableLength > maxBuffered) { close(peer, RELAY_CLOSE.tooSlow, "The connection is too slow to follow."); return; }
    peer.socket.write(data);
  }

  function announce(room: string): void {
    const peers = rooms.get(room);
    if (!peers) return;
    const message = encodeFrame(0x1, Buffer.from(JSON.stringify({ type: "peers", count: peers.size })));
    for (const peer of peers) write(peer, message);
  }

  /** Forgets a peer, and its room once empty. */
  function leave(peer: Peer): void {
    const peers = rooms.get(peer.room);
    if (!peers?.delete(peer)) return;
    if (peers.size === 0) rooms.delete(peer.room);
    else announce(peer.room);
  }

  function drop(peer: Peer): void {
    if (!peer.closed) { peer.closed = true; peer.socket.destroy(); }
    leave(peer);
  }

  function close(peer: Peer, code: number, reason: string): void {
    if (peer.closed) return;
    peer.socket.write(encodeFrame(0x8, closePayload(code, reason)));
    peer.closed = true;
    peer.socket.end();
    // A peer that does not answer the close is let go.
    setTimeout(() => peer.socket.destroy(), 2000).unref?.();
    leave(peer);
  }

  function forward(from: Peer, payload: Buffer): void {
    const peers = rooms.get(from.room);
    if (!peers || peers.size < 2) return;
    const message = encodeFrame(0x2, payload);
    for (const peer of peers) if (peer !== from) write(peer, message);
  }

  /** Whether the peer may send another frame now. */
  function allowed(peer: Peer): boolean {
    const at = now();
    peer.tokens = Math.min(rate * 2, peer.tokens + (at - peer.refilled) * rate / 1000);
    peer.refilled = at;
    if (peer.tokens < 1) return false;
    peer.tokens -= 1;
    return true;
  }

  function message(peer: Peer, opcode: number, payload: Buffer): void {
    // Pages send binary frames only; text is the relay's own.
    if (opcode !== 0x2) return;
    if (!allowed(peer)) { close(peer, RELAY_CLOSE.tooFast, "Too many messages."); return; }
    forward(peer, payload);
  }

  function receive(peer: Peer, chunk: Buffer): void {
    peer.alive = true;
    peer.buffer = peer.buffer.length ? Buffer.concat([peer.buffer, chunk]) : chunk;
    while (!peer.closed) {
      const buffer = peer.buffer;
      if (buffer.length < 2) return;
      const fin = (buffer[0] & 0x80) !== 0, reserved = buffer[0] & 0x70, opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f, offset = 2;
      // Browsers mask every frame and use no extension the handshake did not offer.
      if (reserved || !masked) { close(peer, RELAY_CLOSE.protocol, "Malformed frame."); return; }
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        if (buffer.readUInt32BE(2) !== 0) { close(peer, RELAY_CLOSE.tooLarge, "Message too large."); return; }
        length = buffer.readUInt32BE(6);
        offset = 10;
      }
      const control = opcode >= 0x8;
      if (control && (!fin || length > 125)) { close(peer, RELAY_CLOSE.protocol, "Malformed control frame."); return; }
      if (length > maxMessageBytes || (peer.fragments?.bytes ?? 0) + length > maxMessageBytes) { close(peer, RELAY_CLOSE.tooLarge, "Message too large."); return; }
      if (buffer.length < offset + 4 + length) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index & 3];
      peer.buffer = buffer.subarray(offset + 4 + length);
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        close(peer, code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, "");
        return;
      }
      if (opcode === 0x9) { write(peer, encodeFrame(0xa, payload)); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) {
        if (!peer.fragments) { close(peer, RELAY_CLOSE.protocol, "Unexpected continuation."); return; }
        peer.fragments.parts.push(payload);
        peer.fragments.bytes += payload.length;
        if (fin) {
          const whole = Buffer.concat(peer.fragments.parts), first = peer.fragments.opcode;
          peer.fragments = null;
          message(peer, first, whole);
        }
        continue;
      }
      if (opcode !== 0x1 && opcode !== 0x2) { close(peer, RELAY_CLOSE.protocol, "Unknown frame."); return; }
      if (peer.fragments) { close(peer, RELAY_CLOSE.protocol, "Interleaved message."); return; }
      if (fin) message(peer, opcode, payload);
      else peer.fragments = { opcode, parts: [payload], bytes: payload.length };
    }
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://relay.invalid"); } catch { return false; }
    if (url.pathname !== path) return false;
    if (closed) { refuse(socket, 503, "Service Unavailable"); return true; }
    const key = request.headers["sec-websocket-key"];
    if (request.method !== "GET" || request.headers.upgrade?.toLowerCase() !== "websocket" || typeof key !== "string" || !CLIENT_KEY.test(key)) {
      refuse(socket, 400, "Bad Request");
      return true;
    }
    if (request.headers["sec-websocket-version"] !== "13") { refuse(socket, 426, "Upgrade Required", { "Sec-WebSocket-Version": "13" }); return true; }
    const origin = request.headers.origin;
    if (!allowOrigin(typeof origin === "string" ? origin : undefined, request)) { refuse(socket, 403, "Forbidden"); return true; }
    const room = url.searchParams.get("room") ?? "";
    if (!ROOM.test(room)) { refuse(socket, 400, "Bad Request"); return true; }
    const accept = createHash("sha1").update(key + WEBSOCKET_GUID).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    const net = socket as Duplex & { setNoDelay?(noDelay: boolean): void; setKeepAlive?(enable: boolean, delay?: number): void; setTimeout?(ms: number): void };
    // Each camera sample leaves at once rather than waiting to fill a packet.
    net.setNoDelay?.(true);
    net.setKeepAlive?.(true, 30_000);
    net.setTimeout?.(0);
    const peer: Peer = { socket, room, buffer: Buffer.alloc(0), fragments: null, alive: true, tokens: rate * 2, refilled: now(), closed: false };
    socket.on("data", (chunk: Buffer) => receive(peer, chunk));
    socket.on("error", () => drop(peer));
    socket.on("close", () => drop(peer));
    socket.on("end", () => drop(peer));
    const peers = rooms.get(room);
    if (!peers && rooms.size >= maxRooms) { close(peer, RELAY_CLOSE.busy, "The relay is busy."); return true; }
    if (peers && peers.size >= maxPeers) { close(peer, RELAY_CLOSE.roomFull, "This share is full."); return true; }
    if (peers) peers.add(peer);
    else rooms.set(room, new Set([peer]));
    announce(room);
    if (head.length) receive(peer, Buffer.from(head));
    return true;
  }

  return {
    handleUpgrade,
    stats: () => ({ rooms: rooms.size, peers: [...rooms.values()].reduce((sum, peers) => sum + peers.size, 0) }),
    close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      for (const peers of [...rooms.values()]) for (const peer of [...peers]) close(peer, RELAY_CLOSE.goingAway, "The relay stopped.");
      rooms.clear();
    },
  };
}

type UpgradeListener = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
interface UpgradeServer {
  on(event: "upgrade", listener: UpgradeListener): unknown;
  off(event: "upgrade", listener: UpgradeListener): unknown;
  once(event: "close", listener: () => void): unknown;
}

/** Serves the relay from the dev and preview servers, on the page's own origin. */
export function shareRelay(options: ShareRelayOptions = {}): Plugin {
  const attach = (server: unknown): void => {
    if (!server) return;
    const http = server as UpgradeServer;
    const relay = createShareRelay(options);
    const listener: UpgradeListener = (request, socket, head) => { relay.handleUpgrade(request, socket, head); };
    http.on("upgrade", listener);
    http.once("close", () => { http.off("upgrade", listener); relay.close(); });
  };
  return {
    name: "foss-earth-share-relay",
    configureServer(server) { attach(server.httpServer); },
    configurePreviewServer(server) { attach(server.httpServer); },
  };
}
