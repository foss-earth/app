import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, expect, it } from "vitest";
import { AgentRelay, agentBridge, agentBridgeApplies, agentBridgeTag, handleAgentBridgeRequest } from "./agentBridge.ts";

const PAGE = "p".repeat(64);
const AGENT = "a".repeat(64);
const KEY = "AIzaSyA1234567890123456789012";
const scratch: string[] = [];
const open: { close(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map(tab => tab.close()));
  for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function temporary(): string {
  const build = path.resolve(import.meta.dirname, "../build");
  mkdirSync(build, { recursive: true });
  const folder = realpathSync(mkdtempSync(path.join(build, "agent-bridge-")));
  scratch.push(folder);
  return folder;
}

function relay(extra: Partial<ConstructorParameters<typeof AgentRelay>[0]> = {}): AgentRelay {
  return new AgentRelay({
    mode: "local", actions: "loopback", pageToken: PAGE, agentToken: AGENT,
    rpcTimeoutMs: 200, diagnosticsTimeoutMs: 200, screenshotTimeoutMs: 200, staleMs: 1_000,
    ...extra,
  });
}

interface MockResponse {
  statusCode: number;
  payload: string;
  chunks: string[];
  headersSent: boolean;
  writableEnded: boolean;
  finished: Promise<void>;
  setHeader(): this;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(body?: string): void;
}

function reply(): ServerResponse & MockResponse {
  let finish = (): void => {};
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const value: MockResponse = {
    statusCode: 0, payload: "", chunks: [], headersSent: false, writableEnded: false, finished,
    setHeader() { return this; },
    flushHeaders() { this.headersSent = true; },
    write(chunk) { this.chunks.push(String(chunk)); return true; },
    end(body) { this.writableEnded = true; this.headersSent = true; if (body) this.payload = body; finish(); },
  };
  return value as unknown as ServerResponse & MockResponse;
}

function request(method: string, url: string, body = "", extras: { address?: string; headers?: Record<string, string>; open?: boolean } = {}): IncomingMessage {
  const stream = (extras.open ? new PassThrough() : Readable.from(body ? [body] : [])) as IncomingMessage & { originalUrl?: string };
  stream.method = method;
  stream.url = url;
  stream.originalUrl = url;
  stream.headers = extras.headers ?? {};
  Object.defineProperty(stream, "socket", { value: { remoteAddress: extras.address ?? "127.0.0.1" } });
  return stream;
}

function pageHeaders(reconnect?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-foss-earth-agent-page": PAGE,
    ...(reconnect ? { "x-foss-earth-agent-reconnect": reconnect } : {}),
  };
}

function handle(req: IncomingMessage, res: ServerResponse, bridge: AgentRelay, next: () => void = () => { throw new Error("passed through"); }): Promise<void> {
  return handleAgentBridgeRequest(req, res, next, bridge);
}

async function connect(bridge: AgentRelay, patch: Record<string, unknown> = {}) {
  const id = randomUUID();
  const helloRes = reply();
  await handle(request("POST", "/__foss-earth/agent/hello", JSON.stringify({
    clientId: id, href: "https://localhost:3600/app/?gkey=secret-value&set.map.ocean=off", focused: false, visibility: "visible", ...patch,
  }), { headers: pageHeaders() }), helloRes, bridge);
  const hello = JSON.parse(helloRes.payload) as { ok: boolean; reconnectToken: string };
  expect(hello.ok).toBe(true);
  const eventsReq = request("GET", `/__foss-earth/agent/events?clientId=${id}`, "", { headers: pageHeaders(hello.reconnectToken), open: true });
  const eventsRes = reply();
  const done = handle(eventsReq, eventsRes, bridge);
  const tab = {
    id, token: hello.reconnectToken, eventsReq, eventsRes, done,
    close: async () => { eventsReq.emit("close"); await done; },
  };
  open.push(tab);
  return tab;
}

function rpcOf(res: MockResponse): { requestId: string } | null {
  const match = res.chunks.join("").match(/data: (\{.*\})/);
  return match?.[1] ? JSON.parse(match[1]) as { requestId: string } : null;
}

async function answer(bridge: AgentRelay, tab: Awaited<ReturnType<typeof connect>>, result: unknown): Promise<void> {
  const rpc = rpcOf(tab.eventsRes);
  expect(rpc).not.toBeNull();
  const res = reply();
  await handle(request("POST", "/__foss-earth/agent/reply", JSON.stringify({
    clientId: tab.id, requestId: rpc?.requestId, ok: true, result,
  }), { headers: pageHeaders(tab.token) }), res, bridge);
  expect(res.statusCode).toBe(200);
}

it("stays out of build, preview, and the test runner", () => {
  expect(agentBridgeApplies({ command: "build" }, { FOSS_EARTH_AGENT_BRIDGE: "nope" })).toBe(false);
  expect(agentBridgeApplies({ command: "serve", isPreview: true }, { FOSS_EARTH_AGENT_BRIDGE: "nope" })).toBe(false);
  expect(agentBridgeApplies({ command: "serve", mode: "test" }, {})).toBe(false);
  expect(agentBridgeApplies({ command: "serve", mode: "development" }, { VITEST: "1" })).toBe(false);
  expect(agentBridgeApplies({ command: "serve", mode: "development" }, { FOSS_EARTH_AGENT_BRIDGE: "off" })).toBe(false);
  expect(agentBridgeApplies({ command: "serve", mode: "development" }, {})).toBe(true);
  expect(() => agentBridgeApplies({ command: "serve", mode: "development" }, { FOSS_EARTH_AGENT_BRIDGE: "nope" })).toThrow(/local, lan, or off/);
});

it("loads the optional agent bridge independently after the boot error listener is installed", () => {
  expect(agentBridgeTag("/app", "/dev/agentBridgeClient.ts")).toEqual({
    tag: "script",
    injectTo: "body",
    attrs: { type: "module", src: "/app/@fs/dev/agentBridgeClient.ts", async: true, "data-boot-optional": "Agent bridge" },
  });
});

it("writes the bearer without the page token and replaces only the assignment", () => {
  const root = temporary();
  const file = path.join(root, "session.json");
  const plugin = agentBridge({ env: {}, sessionFile: file }) as unknown as {
    apply(config: unknown, env: { command: string; mode?: string }): boolean;
    configResolved(config: { root: string; base: string }): void;
    transform(code: string, id: string): string | undefined;
    transformIndexHtml(): { attrs: { src: string } }[] | undefined;
  };
  expect(plugin.apply({}, { command: "serve", mode: "development" })).toBe(true);
  plugin.configResolved({ root, base: "/app/" });
  const saved = JSON.parse(readFileSync(file, "utf8")) as { agentToken?: string; pageToken?: string };
  expect(saved.pageToken).toBeUndefined();
  expect(saved.agentToken).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const source = `const pageToken = "FOSS_EARTH_AGENT_PAGE_TOKEN";\nif (pageToken !== "FOSS_EARTH_AGENT_PAGE_TOKEN") start();\n`;
  const transformed = plugin.transform(source, path.join(root, "src", "dev", "agentBridgeClient.ts"));
  expect(transformed).toContain('if (pageToken !== "FOSS_EARTH_AGENT_PAGE_TOKEN")');
  expect(transformed).not.toContain('const pageToken = "FOSS_EARTH_AGENT_PAGE_TOKEN"');
  const pageToken = transformed?.match(/const pageToken = "([0-9a-f]{64})"/)?.[1];
  expect(pageToken).toBeTruthy();
  expect(readFileSync(file, "utf8")).not.toContain(pageToken);
  expect(plugin.transform(source, path.join(root, "src", "main.tsx"))).toBeUndefined();
  expect(plugin.transformIndexHtml()?.[0]?.attrs.src).toContain("/app/@fs");
  expect(plugin.transformIndexHtml()?.[0]?.attrs.src).toContain("agentBridgeClient.ts");
});

it("accepts loopback, including IPv6, and refuses a spoofed forwarded header", async () => {
  const bridge = relay();
  for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    const res = reply();
    await handle(request("GET", "/__foss-earth/agent/health", "", { address }), res, bridge);
    expect(res.statusCode).toBe(200);
  }
  const remote = reply();
  await handle(request("GET", "/__foss-earth/agent/health", "", { address: "10.0.0.8", headers: { "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${AGENT}` } }), remote, bridge);
  expect(remote.statusCode).toBe(403);
  const lan = relay({ mode: "lan" });
  const denied = reply();
  await handle(request("GET", "/__foss-earth/agent/health", "", { address: "10.0.0.8" }), denied, lan);
  expect(denied.statusCode).toBe(401);
  const allowed = reply();
  await handle(request("GET", "/__foss-earth/agent/health", "", { address: "10.0.0.8", headers: { authorization: `Bearer ${AGENT}` } }), allowed, lan);
  expect(allowed.statusCode).toBe(200);
});

it("prompts an authenticated network socket without a pairing code before sending any tab command", async () => {
  const bridge = relay({ mode: "lan" });
  const tab = await connect(bridge);
  const network = () => request("GET", "/__foss-earth/agent/state", "", {
    address: "10.0.0.8", headers: { authorization: "Bearer " + AGENT, "x-forwarded-for": "127.0.0.1" },
  });
  const denied = reply();
  const first = handle(network(), denied, bridge);
  expect(tab.eventsRes.chunks.join("")).toContain("approve-connection");
  expect(tab.eventsRes.chunks.join("")).toContain("10.0.0.8");
  expect(tab.eventsRes.chunks.join("")).not.toContain('"method":"state"');
  await answer(bridge, tab, false);
  await first;
  expect(denied.statusCode).toBe(403);

  tab.eventsRes.chunks.length = 0;
  const accepted = reply();
  const second = handle(network(), accepted, bridge);
  const permission = rpcOf(tab.eventsRes)!;
  bridge.reply(tab.id, tab.token, permission.requestId, { ok: true, result: true });
  tab.eventsRes.chunks.length = 0;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(tab.eventsRes.chunks.join("")).toContain('"method":"state"');
  await answer(bridge, tab, { granted: true });
  await second;
  expect(accepted.statusCode).toBe(200);
});

it("requires the page token, routes one tab, and redacts the page address", async () => {
  const bridge = relay();
  const rejected = reply();
  await handle(request("POST", "/__foss-earth/agent/hello", "{}", { headers: { "content-type": "text/plain", "x-foss-earth-agent-page": PAGE } }), rejected, bridge);
  expect(rejected.statusCode).toBe(415);
  const missing = reply();
  await handle(request("POST", "/__foss-earth/agent/hello", "{}", { headers: { "content-type": "application/json" } }), missing, bridge);
  expect(missing.statusCode).toBe(401);
  const tab = await connect(bridge);
  const listed = reply();
  await handle(request("GET", "/__foss-earth/agent/clients"), listed, bridge);
  const clients = JSON.parse(listed.payload) as { active: string; clients: { href: string }[] };
  expect(clients.active).toBe(tab.id);
  expect(clients.clients[0]?.href).toContain("set.map.ocean=off");
  expect(decodeURIComponent(clients.clients[0]?.href ?? "")).toContain("[redacted]");
  expect(clients.clients[0]?.href).not.toContain("secret-value");
  const state = reply();
  const pending = handle(request("GET", "/__foss-earth/agent/state"), state, bridge);
  await answer(bridge, tab, { mode: "raster-basemap", note: KEY });
  await pending;
  expect(state.statusCode).toBe(200);
  expect(state.payload).not.toContain(KEY);
  expect(state.payload).toContain("[redacted]");
  expect(JSON.parse(state.payload).result.mode).toBe("raster-basemap");
});

it("does not let one tab complete another's request", async () => {
  const bridge = relay();
  const first = await connect(bridge);
  const second = await connect(bridge);
  const state = reply();
  const pending = handle(request("GET", `/__foss-earth/agent/state?client=${first.id}`), state, bridge);
  const rpc = rpcOf(first.eventsRes);
  const wrong = reply();
  await handle(request("POST", "/__foss-earth/agent/reply", JSON.stringify({
    clientId: second.id, requestId: rpc?.requestId, ok: true, result: { stolen: true },
  }), { headers: pageHeaders(second.token) }), wrong, bridge);
  expect(wrong.statusCode).toBe(404);
  expect(state.writableEnded).toBe(false);
  await answer(bridge, first, { mode: "kept" });
  await pending;
  expect(JSON.parse(state.payload).result).toEqual({ mode: "kept" });
});

it("rejects a reconnect with the wrong token and keeps the new channel when the old one closes", async () => {
  const bridge = relay();
  const tab = await connect(bridge);
  const hijack = reply();
  await handle(request("POST", "/__foss-earth/agent/hello", JSON.stringify({
    clientId: tab.id, reconnectToken: "x".repeat(64), href: "https://localhost:3600/app/",
  }), { headers: pageHeaders() }), hijack, bridge);
  expect(hijack.statusCode).toBe(409);
  const again = request("GET", `/__foss-earth/agent/events?clientId=${tab.id}`, "", { headers: pageHeaders(tab.token), open: true });
  const againRes = reply();
  const againDone = handle(again, againRes, bridge);
  open.push({ close: async () => { again.emit("close"); await againDone; } });
  tab.eventsReq.emit("close");
  await tab.done;
  const state = reply();
  const pending = handle(request("GET", `/__foss-earth/agent/state?client=${tab.id}`), state, bridge);
  expect(againRes.chunks.join("")).toContain("event: rpc");
  const rpc = rpcOf(againRes);
  const res = reply();
  await handle(request("POST", "/__foss-earth/agent/reply", JSON.stringify({
    clientId: tab.id, requestId: rpc?.requestId, ok: true, result: { ok: true },
  }), { headers: pageHeaders(tab.token) }), res, bridge);
  await pending;
  expect(state.statusCode).toBe(200);
});

it("times out a quiet tab without dropping it, and drops one whose channel has closed", async () => {
  const bridge = relay({ rpcTimeoutMs: 40, staleMs: 500 });
  const hidden = await connect(bridge, { visibility: "hidden", focused: true });
  const timed = reply();
  await handle(request("GET", "/__foss-earth/agent/state"), timed, bridge);
  expect(timed.statusCode).toBe(504);
  expect(JSON.parse(timed.payload).error).toMatch(/backgrounded/);
  const listed = reply();
  await handle(request("GET", "/__foss-earth/agent/clients"), listed, bridge);
  expect(JSON.parse(listed.payload).clients).toHaveLength(1);
  bridge.sweep(Date.now() + 10_000);
  expect(bridge.clientCount()).toBe(1);
  const pending = handle(request("GET", `/__foss-earth/agent/state?client=${hidden.id}`), reply(), bridge);
  expect(rpcOf(hidden.eventsRes)).not.toBeNull();
  await hidden.close();
  bridge.sweep(Date.now() + 10_000);
  await pending;
  expect(bridge.clientCount()).toBe(0);
});

it("refuses sensitive writes and unconfirmed actions before asking the tab", async () => {
  const bridge = relay();
  const tab = await connect(bridge);
  const secret = reply();
  await handle(request("POST", "/__foss-earth/agent/set-setting", JSON.stringify({
    id: "map.source.googleKey", value: KEY, confirm: true,
  }), { headers: { "content-type": "application/json" } }), secret, bridge);
  expect(secret.statusCode).toBe(403);
  expect(secret.payload).not.toContain(KEY);
  const plain = reply();
  await handle(request("POST", "/__foss-earth/agent/set-setting", JSON.stringify({ id: "map.ocean", value: "off" }), { headers: { "content-type": "application/json" } }), plain, bridge);
  expect(plain.statusCode).toBe(403);
  expect(tab.eventsRes.chunks.join("")).not.toContain("rpc");
  const off = relay({ actions: "off" });
  await connect(off);
  const blocked = reply();
  await handle(request("POST", "/__foss-earth/agent/set-setting", JSON.stringify({ id: "map.ocean", value: "off", confirm: true }), { headers: { "content-type": "application/json" } }), blocked, off);
  expect(blocked.statusCode).toBe(403);
  const lan = relay({ mode: "lan", actions: "loopback" });
  await connect(lan);
  const remote = reply();
  await handle(request("POST", "/__foss-earth/agent/set-setting", JSON.stringify({ id: "map.ocean", value: "off", confirm: true }), {
    address: "10.0.0.8", headers: { "content-type": "application/json", authorization: `Bearer ${AGENT}` },
  }), remote, lan);
  expect(remote.statusCode).toBe(403);
});

it("uses the only focused tab and asks which one when several are", async () => {
  const bridge = relay();
  const idle = await connect(bridge, { focused: false, visibility: "visible" });
  const focused = await connect(bridge, { focused: true, visibility: "visible" });
  const state = reply();
  const pending = handle(request("GET", "/__foss-earth/agent/state"), state, bridge);
  expect(rpcOf(focused.eventsRes)).not.toBeNull();
  expect(idle.eventsRes.chunks.join("")).not.toContain("rpc");
  await answer(bridge, focused, { picked: focused.id });
  await pending;
  expect(JSON.parse(state.payload).client).toBe(focused.id);
  await connect(bridge, { focused: true, visibility: "visible" });
  const ambiguous = reply();
  await handle(request("GET", "/__foss-earth/agent/state"), ambiguous, bridge);
  expect(ambiguous.statusCode).toBe(409);
  expect(JSON.parse(ambiguous.payload).clients).toHaveLength(3);
});

it("leaves ordinary paths to Vite and answers unknown bridge paths as JSON", async () => {
  const bridge = relay();
  let passed = false;
  const page = reply();
  await handle(request("GET", "/app/"), page, bridge, () => { passed = true; });
  expect(passed).toBe(true);
  expect(page.statusCode).toBe(0);
  let extra = false;
  const near = reply();
  await handle(request("GET", "/__foss-earth/agent-extra"), near, bridge, () => { extra = true; });
  expect(extra).toBe(true);
  const missing = reply();
  let called = false;
  await handle(request("GET", "/__foss-earth/agent/missing"), missing, bridge, () => { called = true; });
  expect(called).toBe(false);
  expect(missing.statusCode).toBe(404);
  expect(JSON.parse(missing.payload).ok).toBe(false);
});
