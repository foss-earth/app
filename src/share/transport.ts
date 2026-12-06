/**
 * One page's connection to a share's room on the relay (vite/shareRelay.ts). It reconnects by itself,
 * sooner when the device wakes or comes back online, so a page left open keeps following.
 */
export type RelayState = "connecting" | "open" | "waiting" | "closed";

export interface RelayEvents {
  open(): void;
  frame(frame: Uint8Array): void;
  /** How many pages are in the room, this one included. */
  peers(count: number): void;
  /** The connection ended. `retryMs`: when it tries again; null when it will not. */
  down(reason: string, retryMs: number | null): void;
}

export interface RelayTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RelayConnection {
  /** Sends a frame to the room. False when it was not sent: not connected, or too much is waiting. */
  send(frame: Uint8Array<ArrayBuffer>): boolean;
  state(): RelayState;
  /** Tries again now, when waiting. */
  retry(): void;
  close(immediate?: boolean): void;
}

type SocketLike = Pick<WebSocket, "readyState" | "bufferedAmount" | "binaryType" | "send" | "close" | "addEventListener">;

export interface RelayOptions {
  /** The relay's ws(s) address, without the room. */
  url: string;
  room: string;
  createSocket(url: string): SocketLike;
  events: RelayEvents;
  timers?: RelayTimers;
  /** Calls back when the device wakes or comes online; returns its removal. */
  onWake?(callback: () => void): () => void;
  random?(): number;
}

const RETRY_MS = [500, 1000, 2000, 4000, 8000, 15000];
/** The relay says something every 20 s; this long without a word means the connection is gone. */
const SILENCE_MS = 50_000;
/** More than this waiting to be sent: drop a frame rather than fall further behind. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const OPEN = 1;

/** Why the relay closed, in words, and how long to wait before trying again. */
export function relayCloseReason(code: number, attempt: number, random: () => number): { reason: string; retryMs: number } {
  const backoff = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
  const jittered = Math.round(backoff * (0.8 + random() * 0.4));
  if (code === 4001) return { reason: "This share is full.", retryMs: 15_000 };
  if (code === 4002) return { reason: "The relay is busy.", retryMs: Math.max(jittered, 10_000) };
  if (code === 4003) return { reason: "Too many messages.", retryMs: Math.max(jittered, 5_000) };
  if (code === 4004) return { reason: "The connection is too slow to follow.", retryMs: jittered };
  if (code === 1001) return { reason: "The relay stopped.", retryMs: jittered };
  return { reason: "The connection to the relay was lost.", retryMs: jittered };
}

export function connectRelay(options: RelayOptions): RelayConnection {
  const timers: RelayTimers = options.timers ?? { setTimeout: (callback, ms) => setTimeout(callback, ms), clearTimeout: handle => clearTimeout(handle as number) };
  const random = options.random ?? Math.random;
  let socket: SocketLike | null = null;
  let state: RelayState = "connecting";
  let attempt = 0;
  let retryTimer: unknown = null;
  let silenceTimer: unknown = null;
  let stopped = false;

  const address = (() => {
    const url = new URL(options.url);
    url.searchParams.set("room", options.room);
    return url.href;
  })();

  function heard(): void {
    if (silenceTimer !== null) timers.clearTimeout(silenceTimer);
    silenceTimer = timers.setTimeout(() => { silenceTimer = null; socket?.close(4000, "silent"); lost(1006); }, SILENCE_MS);
  }

  function lost(code: number): void {
    if (stopped || state === "waiting") return;
    socket = null;
    if (silenceTimer !== null) { timers.clearTimeout(silenceTimer); silenceTimer = null; }
    const { reason, retryMs } = relayCloseReason(code, attempt, random);
    attempt += 1;
    state = "waiting";
    retryTimer = timers.setTimeout(() => { retryTimer = null; open(); }, retryMs);
    options.events.down(reason, retryMs);
  }

  function open(): void {
    if (stopped) return;
    state = "connecting";
    let current: SocketLike;
    try { current = options.createSocket(address); }
    catch { lost(1006); return; }
    socket = current;
    current.binaryType = "arraybuffer";
    current.addEventListener("open", () => {
      if (socket !== current) return;
      attempt = 0;
      state = "open";
      heard();
      options.events.open();
    });
    current.addEventListener("message", event => {
      if (socket !== current) return;
      heard();
      const data = (event as MessageEvent).data as unknown;
      if (data instanceof ArrayBuffer) { options.events.frame(new Uint8Array(data)); return; }
      if (typeof data !== "string") return;
      try {
        const control = JSON.parse(data) as { type?: unknown; count?: unknown };
        if (control.type === "peers" && typeof control.count === "number") options.events.peers(control.count);
      } catch { /* The relay's own words only. */ }
    });
    current.addEventListener("close", event => {
      if (socket !== current) return;
      lost((event as CloseEvent).code);
    });
  }

  const stopWake = options.onWake?.(() => {
    if (state === "waiting") connection.retry();
  }) ?? (() => {});

  const connection: RelayConnection = {
    send(frame) {
      if (!socket || state !== "open" || socket.readyState !== OPEN || socket.bufferedAmount > MAX_BUFFERED_BYTES) return false;
      socket.send(frame);
      return true;
    },
    state: () => state,
    retry() {
      if (stopped || state !== "waiting") return;
      if (retryTimer !== null) { timers.clearTimeout(retryTimer); retryTimer = null; }
      open();
    },
    close() {
      if (stopped) return;
      stopped = true;
      state = "closed";
      stopWake();
      if (retryTimer !== null) timers.clearTimeout(retryTimer);
      if (silenceTimer !== null) timers.clearTimeout(silenceTimer);
      const current = socket;
      socket = null;
      try { current?.close(1000, "left"); } catch { /* Already closed. */ }
    },
  };
  open();
  return connection;
}
