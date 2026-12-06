// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createShareRelay, RELAY_CLOSE, SHARE_RELAY_PATH, type ShareRelay, type ShareRelayOptions } from "./shareRelay.ts";

interface Client {
  socket: WebSocket;
  received: (string | Uint8Array)[];
  /** The next message received after the ones already read. */
  next(): Promise<string | Uint8Array>;
  closed: Promise<{ code: number; reason: string }>;
}

const running: { relay: ShareRelay; server: Server; clients: WebSocket[] }[] = [];

afterEach(async () => {
  for (const entry of running.splice(0)) {
    for (const socket of entry.clients) socket.close();
    entry.relay.close();
    await new Promise<void>(resolve => { entry.server.closeAllConnections(); entry.server.close(() => resolve()); });
  }
});

async function start(options: ShareRelayOptions = {}) {
  const relay = createShareRelay({ heartbeatMs: 60_000, allowOrigin: () => true, ...options });
  const server = createServer((_request, response) => { response.writeHead(404); response.end(); });
  server.on("upgrade", (request, socket, head) => { if (!relay.handleUpgrade(request, socket, head)) socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const entry = { relay, server, clients: [] as WebSocket[] };
  running.push(entry);
  const connect = async (room: string): Promise<Client> => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${SHARE_RELAY_PATH}?room=${room}`);
    socket.binaryType = "arraybuffer";
    entry.clients.push(socket);
    const received: (string | Uint8Array)[] = [];
    const waiting: ((message: string | Uint8Array) => void)[] = [];
    let read = 0;
    socket.addEventListener("message", event => {
      const message = typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer);
      received.push(message);
      waiting.shift()?.(message);
    });
    const closed = new Promise<{ code: number; reason: string }>(resolve => socket.addEventListener("close", event => resolve({ code: event.code, reason: event.reason })));
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("The socket failed.")), { once: true });
    });
    return {
      socket, received, closed,
      next: () => read < received.length ? Promise.resolve(received[read++]) : new Promise(resolve => waiting.push(message => { read += 1; resolve(message); })),
    };
  };
  return { relay, port, connect };
}

const ROOM_A = "roomAAAAAAAAAAAAAAAAAA";
const ROOM_B = "roomBBBBBBBBBBBBBBBBBB";
const peers = (message: string | Uint8Array): number => (JSON.parse(String(message)) as { count: number }).count;

describe("share relay", () => {
  it("passes a peer's messages to the others in its room and nowhere else", async () => {
    const { connect } = await start();
    const host = await connect(ROOM_A);
    expect(peers(await host.next())).toBe(1);
    const guest = await connect(ROOM_A);
    expect(peers(await guest.next())).toBe(2);
    expect(peers(await host.next())).toBe(2);
    const stranger = await connect(ROOM_B);
    expect(peers(await stranger.next())).toBe(1);

    host.socket.send(new Uint8Array([1, 2, 3, 250]));
    expect([...(await guest.next()) as Uint8Array]).toEqual([1, 2, 3, 250]);
    const large = new Uint8Array(70_000).map((_, index) => index % 251);
    guest.socket.send(large);
    expect(await host.next()).toEqual(large);
    expect(stranger.received).toHaveLength(1);
  });

  it("tells the room when someone leaves", async () => {
    const { connect, relay } = await start();
    const host = await connect(ROOM_A);
    await host.next();
    const guest = await connect(ROOM_A);
    await host.next();
    expect(relay.stats()).toEqual({ rooms: 1, peers: 2 });
    guest.socket.close();
    expect(peers(await host.next())).toBe(1);
    expect(relay.stats()).toEqual({ rooms: 1, peers: 1 });
  });

  it("closes a newcomer to a full room", async () => {
    const { connect } = await start({ maxPeersPerRoom: 1 });
    await connect(ROOM_A);
    const late = await connect(ROOM_A);
    expect((await late.closed).code).toBe(RELAY_CLOSE.roomFull);
  });

  it("closes a peer that sends a message over the limit", async () => {
    const { connect } = await start({ maxMessageBytes: 1024 });
    const host = await connect(ROOM_A);
    host.socket.send(new Uint8Array(2048));
    expect((await host.closed).code).toBe(RELAY_CLOSE.tooLarge);
  });

  it("closes a peer that sends too fast", async () => {
    const { connect } = await start({ framesPerSecond: 5 });
    const host = await connect(ROOM_A);
    for (let index = 0; index < 40; index += 1) host.socket.send(new Uint8Array([index]));
    expect((await host.closed).code).toBe(RELAY_CLOSE.tooFast);
  });

  it("refuses a page from another site by default, and other paths are not its own", async () => {
    const { relay, port } = await start({ allowOrigin: undefined });
    const status = (path: string, origin: string) => new Promise<number>((resolve, reject) => {
      const request = httpRequest({ host: "127.0.0.1", port, path, headers: {
        connection: "Upgrade", upgrade: "websocket", origin, "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      } });
      request.on("response", response => { resolve(response.statusCode ?? 0); response.resume(); });
      request.on("upgrade", (response, socket) => { resolve(response.statusCode ?? 0); socket.destroy(); });
      request.on("error", reject);
      request.end();
    });
    expect(await status(`${SHARE_RELAY_PATH}?room=${ROOM_A}`, "https://elsewhere.example")).toBe(403);
    expect(await status(`${SHARE_RELAY_PATH}?room=${ROOM_A}`, `http://127.0.0.1:${port}`)).toBe(101);
    expect(await status(`${SHARE_RELAY_PATH}?room=short`, `http://127.0.0.1:${port}`)).toBe(400);
    expect(relay.handleUpgrade({ url: "/other", headers: {} } as never, {} as never, Buffer.alloc(0))).toBe(false);
  });
});
