/**
 * Dev-server relay between running FOSS Earth tabs and a local agent.
 * `apply` is development serve only: preview and production builds skip it.
 * Tabs connect out over SSE because a phone cannot listen. The agent calls
 * loopback HTTP, or LAN HTTP with the bearer when that is turned on.
 */
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Connect, HtmlTagDescriptor, Plugin } from "vite";
import { isSensitiveSettingId, redactBridgeData, redactPageUrl } from "../src/dev/agentBridgeRedact.ts";

export const AGENT_PREFIX = "/__foss-earth/agent";
const PAGE_TOKEN_PLACEHOLDER = "FOSS_EARTH_AGENT_PAGE_TOKEN";
const CLIENT = fileURLToPath(new URL("../src/dev/agentBridgeClient.ts", import.meta.url));
const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METHODS = new Set(["settings", "state", "diagnostics", "logs", "set-setting", "set-view", "screenshot"]);
const ACTIONS = new Set(["set-setting", "set-view", "screenshot"]);

export class AgentBridgeError extends Error {
  readonly status: number;
  readonly clients?: unknown;
  constructor(message: string, status: number, clients?: unknown) {
    super(message);
    this.status = status;
    this.clients = clients;
  }
}

export type AgentBridgeMode = "off" | "local" | "lan";
export type AgentBridgeActions = "off" | "loopback" | "on";

export interface AgentBridgeSessionFile {
  agentToken: string;
  mode: Exclude<AgentBridgeMode, "off">;
  actions: AgentBridgeActions;
}

export function bridgeMode(env: NodeJS.ProcessEnv): AgentBridgeMode {
  const raw = env.FOSS_EARTH_AGENT_BRIDGE?.trim() || "local";
  if (raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "local" || raw === "lan") return raw;
  throw new TypeError("FOSS_EARTH_AGENT_BRIDGE must be local, lan, or off.");
}

export function actionsMode(env: NodeJS.ProcessEnv): AgentBridgeActions {
  const raw = env.FOSS_EARTH_AGENT_BRIDGE_ACTIONS?.trim() || "loopback";
  if (raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "loopback" || raw === "on") return raw;
  throw new TypeError("FOSS_EARTH_AGENT_BRIDGE_ACTIONS must be loopback, on, or off.");
}

/** Preview, production, and the test runner never install the relay. Invalid values throw only for a dev serve. */
export function agentBridgeApplies(env: { command: string; mode?: string; isPreview?: boolean }, processEnv: NodeJS.ProcessEnv): boolean {
  if (env.command !== "serve" || env.isPreview || env.mode === "test" || processEnv.VITEST) return false;
  return bridgeMode(processEnv) !== "off";
}

export function randomToken(): string {
  return randomBytes(32).toString("hex");
}

export function tokenMatches(expected: string, presented: string | undefined | null): boolean {
  if (!presented || presented.length > 256 || presented.length !== expected.length) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(presented);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** The socket address, not a forwarded header. A LAN client cannot claim to be loopback. */
export function isLoopbackAddress(address: string | undefined | null): boolean {
  if (!address) return false;
  const bare = address.replace(/^::ffff:/i, "");
  return bare === "127.0.0.1" || bare === "::1";
}

export function writeAgentSession(file: string, session: AgentBridgeSessionFile): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ agentToken: session.agentToken, mode: session.mode, actions: session.actions }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

interface DeviceSummary { userAgent: string; platform: string; language: string; touch: boolean }
interface ViewportSummary { width: number; height: number; devicePixelRatio: number }
interface ClientRecord {
  reconnectToken: string;
  href: string;
  device: DeviceSummary;
  viewport: ViewportSummary;
  focused: boolean;
  visibility: "visible" | "hidden" | "prerender";
  connectedAt: number;
  lastSeen: number;
  generation: number;
}
interface StreamRecord { generation: number; write(chunk: string): void }
interface PendingRpc {
  clientId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve(value: { ok: true; result: unknown } | { ok: false; error: string }): void;
  reject(error: AgentBridgeError): void;
}

export interface AgentRelayOptions {
  mode: Exclude<AgentBridgeMode, "off">;
  actions: AgentBridgeActions;
  agentToken: string;
  pageToken: string;
  rpcTimeoutMs?: number;
  diagnosticsTimeoutMs?: number;
  screenshotTimeoutMs?: number;
  staleMs?: number;
  maxClients?: number;
  maxPending?: number;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function deviceOf(value: unknown): DeviceSummary {
  const record = asObject(value);
  return {
    userAgent: clip(typeof record.userAgent === "string" ? record.userAgent : "", 180),
    platform: clip(typeof record.platform === "string" ? record.platform : "", 80),
    language: clip(typeof record.language === "string" ? record.language : "", 40),
    touch: record.touch === true,
  };
}

function viewportOf(value: unknown): ViewportSummary {
  const record = asObject(value);
  return { width: finite(record.width), height: finite(record.height), devicePixelRatio: finite(record.devicePixelRatio, 1) || 1 };
}

function visibilityOf(value: unknown): ClientRecord["visibility"] {
  return value === "visible" || value === "prerender" ? value : "hidden";
}

export class AgentRelay {
  readonly mode: AgentRelayOptions["mode"];
  readonly actions: AgentBridgeActions;
  readonly agentToken: string;
  readonly pageToken: string;
  private readonly rpcTimeoutMs: number;
  private readonly diagnosticsTimeoutMs: number;
  private readonly screenshotTimeoutMs: number;
  private readonly staleMs: number;
  private readonly maxClients: number;
  private readonly maxPending: number;
  private readonly clients = new Map<string, ClientRecord>();
  private readonly streams = new Map<string, StreamRecord>();
  private readonly pending = new Map<string, PendingRpc>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: AgentRelayOptions) {
    this.mode = options.mode;
    this.actions = options.actions;
    this.agentToken = options.agentToken;
    this.pageToken = options.pageToken;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 4_000;
    this.diagnosticsTimeoutMs = options.diagnosticsTimeoutMs ?? 8_000;
    this.screenshotTimeoutMs = options.screenshotTimeoutMs ?? 8_000;
    this.staleMs = options.staleMs ?? 12_000;
    this.maxClients = options.maxClients ?? 24;
    this.maxPending = options.maxPending ?? 64;
  }

  clientCount(): number { return this.clients.size; }
  pendingCount(): number { return this.pending.size; }
  streamCount(): number { return this.streams.size; }

  hello(input: Record<string, unknown>): { clientId: string; reconnectToken: string; heartbeatMs: number } {
    const clientId = input.clientId;
    if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) throw new AgentBridgeError("The client id is not valid.", 400);
    const patch = this.patchFrom(input);
    const existing = this.clients.get(clientId);
    if (existing) {
      if (!tokenMatches(existing.reconnectToken, typeof input.reconnectToken === "string" ? input.reconnectToken : "")) {
        throw new AgentBridgeError("That tab id is already connected. Reconnect with its token.", 409);
      }
      Object.assign(existing, patch, { lastSeen: Date.now() });
      return { clientId, reconnectToken: existing.reconnectToken, heartbeatMs: 2_000 };
    }
    if (this.clients.size >= this.maxClients) throw new AgentBridgeError("Too many FOSS Earth tabs are connected.", 429);
    const reconnectToken = randomToken();
    this.clients.set(clientId, { ...patch, reconnectToken, connectedAt: Date.now(), lastSeen: Date.now(), generation: 0 });
    return { clientId, reconnectToken, heartbeatMs: 2_000 };
  }

  heartbeat(clientId: string, reconnectToken: string, input: Record<string, unknown>): void {
    const client = this.requireClient(clientId, reconnectToken);
    Object.assign(client, this.patchFrom(input), { lastSeen: Date.now() });
  }

  attach(clientId: string, reconnectToken: string, write: (chunk: string) => void): number {
    const client = this.requireClient(clientId, reconnectToken);
    const generation = client.generation + 1;
    client.generation = generation;
    client.lastSeen = Date.now();
    this.streams.set(clientId, { generation, write });
    return generation;
  }

  detach(clientId: string, generation: number): void {
    const stream = this.streams.get(clientId);
    if (stream?.generation === generation) this.streams.delete(clientId);
  }

  reply(clientId: string, reconnectToken: string, requestId: string, outcome: { ok: boolean; result?: unknown; error?: unknown }): void {
    const client = this.requireClient(clientId, reconnectToken);
    const pending = this.pending.get(requestId);
    if (!pending || pending.clientId !== clientId) throw new AgentBridgeError("That request is not waiting.", 404);
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    client.lastSeen = Date.now();
    if (outcome.ok) pending.resolve({ ok: true, result: redactBridgeData(outcome.result, []) });
    else pending.resolve({ ok: false, error: clip(typeof outcome.error === "string" ? outcome.error : "The tab could not answer.", 500) });
  }

  ask(clientId: string, method: string, params: unknown, timeoutMs?: number): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    const client = this.clients.get(clientId);
    if (!client) throw new AgentBridgeError("That tab is not connected.", 404);
    const stream = this.streams.get(clientId);
    if (!stream) throw new AgentBridgeError("The tab's channel is closed.", 409);
    if (this.pending.size >= this.maxPending) throw new AgentBridgeError("Too many agent requests are waiting.", 429);
    const requestId = randomUUID();
    const timeout = timeoutMs ?? (method === "diagnostics" ? this.diagnosticsTimeoutMs : method === "screenshot" ? this.screenshotTimeoutMs : this.rpcTimeoutMs);
    const hidden = client.visibility !== "visible";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new AgentBridgeError(hidden
          ? "The tab did not answer in time. It is backgrounded or its timers are frozen."
          : "The tab did not answer in time.", 504));
      }, timeout);
      this.pending.set(requestId, { clientId, timer, resolve, reject });
      try {
        stream.write(`event: rpc\ndata: ${JSON.stringify({ requestId, method, params })}\n\n`);
      } catch {
        clearTimeout(timer);
        this.pending.delete(requestId);
        this.detach(clientId, stream.generation);
        reject(new AgentBridgeError("The tab's channel closed.", 409));
      }
    });
  }

  select(requested?: string): { id: string } {
    if (requested) {
      if (!CLIENT_ID.test(requested) || !this.clients.has(requested)) throw new AgentBridgeError("That tab is not connected.", 404);
      return { id: requested };
    }
    if (this.clients.size === 0) throw new AgentBridgeError("No FOSS Earth tab is connected.", 404);
    if (this.clients.size === 1) return { id: [...this.clients.keys()][0]! };
    const focused = [...this.clients.entries()].filter(([id, client]) => client.focused && client.visibility === "visible" && this.streams.has(id));
    if (focused.length === 1) return { id: focused[0]![0] };
    throw new AgentBridgeError("More than one live tab. Pass client.", 409, this.publicClients());
  }

  list(now = Date.now()): { active: string | null; clients: ReturnType<AgentRelay["publicClients"]> } {
    let active: string | null = null;
    try { active = this.select().id; }
    catch (error) { if (!(error instanceof AgentBridgeError)) throw error; }
    return { active, clients: this.publicClients(now) };
  }

  sweep(now = Date.now()): void {
    for (const [id, client] of [...this.clients]) {
      if (this.streams.has(id)) continue;
      if (now - client.lastSeen > this.staleMs) this.drop(id, "The tab disconnected.");
    }
  }

  startMaintenance(): () => void {
    if (this.timer) return () => this.stopMaintenance();
    this.timer = setInterval(() => {
      this.sweep();
      for (const [id, stream] of this.streams) {
        try { stream.write(": ping\n\n"); }
        catch { this.detach(id, stream.generation); }
      }
    }, 5_000);
    this.timer.unref?.();
    return () => this.stopMaintenance();
  }

  close(): void {
    this.stopMaintenance();
    for (const id of [...this.clients.keys()]) this.drop(id, "The dev server closed the agent bridge.");
  }

  private stopMaintenance(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private drop(id: string, reason: string): void {
    this.streams.delete(id);
    this.clients.delete(id);
    for (const [requestId, pending] of [...this.pending]) {
      if (pending.clientId !== id) continue;
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.reject(new AgentBridgeError(reason, 409));
    }
  }

  private requireClient(clientId: string, reconnectToken: string): ClientRecord {
    if (!CLIENT_ID.test(clientId)) throw new AgentBridgeError("The client id is not valid.", 400);
    const client = this.clients.get(clientId);
    if (!client) throw new AgentBridgeError("That tab is not registered.", 404);
    if (!tokenMatches(client.reconnectToken, reconnectToken)) throw new AgentBridgeError("Unauthorized.", 401);
    return client;
  }

  private patchFrom(input: Record<string, unknown>): Pick<ClientRecord, "href" | "device" | "viewport" | "focused" | "visibility"> {
    return {
      href: redactPageUrl(typeof input.href === "string" ? input.href : ""),
      device: deviceOf(input.device),
      viewport: viewportOf(input.viewport),
      focused: input.focused === true,
      visibility: visibilityOf(input.visibility),
    };
  }

  private publicClients(now = Date.now()) {
    return [...this.clients.entries()].map(([id, client]) => ({
      id,
      href: client.href,
      device: client.device,
      viewport: client.viewport,
      focused: client.focused,
      visibility: client.visibility,
      channel: this.streams.has(id) ? "open" as const : "closed" as const,
      connectedAt: client.connectedAt,
      lastSeen: client.lastSeen,
      ageMs: Math.max(0, now - client.lastSeen),
    }));
  }
}

function header(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first.slice(0, 256) : "";
}

function bearer(req: IncomingMessage): string {
  const value = header(req, "authorization");
  return /^bearer\s+/i.test(value) ? value.replace(/^bearer\s+/i, "").trim() : "";
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(payload);
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: AgentBridgeError) => { if (settled) return; settled = true; reject(error); };
    const ok = (value: string) => { if (settled) return; settled = true; resolve(value); };
    req.on("data", (chunk: Buffer | string) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += bytes.length;
      if (size > limit) { fail(new AgentBridgeError("The request is too large.", 413)); req.destroy(); return; }
      chunks.push(bytes);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => fail(new AgentBridgeError("The request could not be read.", 400)));
  });
}

async function readJson(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const type = header(req, "content-type").split(";")[0]?.trim();
  if (type !== "application/json") throw new AgentBridgeError("Send JSON.", 415);
  let parsed: unknown;
  try { parsed = JSON.parse(await readBody(req, limit)) as unknown; }
  catch (error) { if (error instanceof AgentBridgeError) throw error; throw new AgentBridgeError("The body was not valid JSON.", 400); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new AgentBridgeError("The body must be a JSON object.", 400);
  return parsed as Record<string, unknown>;
}

function authorizeAgent(req: IncomingMessage, relay: AgentRelay): { loopback: boolean } {
  const loopback = isLoopbackAddress(req.socket?.remoteAddress);
  if (loopback) return { loopback: true };
  if (relay.mode !== "lan") {
    throw new AgentBridgeError("The agent bridge is open on this computer only. Restart the dev server with FOSS_EARTH_AGENT_BRIDGE=lan to allow a token-authenticated agent on the LAN.", 403);
  }
  if (!tokenMatches(relay.agentToken, bearer(req))) throw new AgentBridgeError("Unauthorized.", 401);
  return { loopback: false };
}

function authorizePage(req: IncomingMessage, relay: AgentRelay): void {
  if (!tokenMatches(relay.pageToken, header(req, "x-foss-earth-agent-page"))) throw new AgentBridgeError("Unauthorized.", 401);
}

function assertAction(relay: AgentRelay, loopback: boolean, body: Record<string, unknown>): void {
  if (body.confirm !== true) throw new AgentBridgeError("Pass confirm: true to change the running app. The CLI does this with --allow-actions.", 403);
  if (relay.actions === "off") throw new AgentBridgeError("Agent actions are off (FOSS_EARTH_AGENT_BRIDGE_ACTIONS=off).", 403);
  if (!loopback && relay.actions !== "on") throw new AgentBridgeError("LAN actions require FOSS_EARTH_AGENT_BRIDGE_ACTIONS=on.", 403);
}

function agentPath(pathname: string): boolean {
  return pathname === AGENT_PREFIX || pathname.startsWith(`${AGENT_PREFIX}/`);
}

/** HTTP adapter. Tests await the returned promise; Connect ignores it. */
export function handleAgentBridgeRequest(req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction, relay: AgentRelay): Promise<void> {
  return run(req, res, next, relay).catch((error: unknown) => {
    if (res.headersSent || res.writableEnded) return;
    const status = error instanceof AgentBridgeError ? error.status : 500;
    const message = error instanceof AgentBridgeError ? error.message : "The agent bridge failed.";
    if (!(error instanceof AgentBridgeError)) console.error("[foss-earth agent bridge]", error);
    send(res, status, error instanceof AgentBridgeError && error.clients !== undefined ? { ok: false, error: message, clients: error.clients } : { ok: false, error: message });
  });
}

async function run(req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction, relay: AgentRelay): Promise<void> {
  const raw = (req as IncomingMessage & { originalUrl?: string }).originalUrl ?? req.url ?? "";
  const url = new URL(raw, "http://localhost");
  const pathname = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  if (!agentPath(pathname)) { next(); return; }
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "POST") throw new AgentBridgeError("Method not allowed.", 405);

  if ((pathname === AGENT_PREFIX || pathname === `${AGENT_PREFIX}/health`) && method === "GET") {
    authorizeAgent(req, relay);
    send(res, 200, { ok: true, mode: relay.mode, actions: relay.actions, clients: relay.clientCount() });
    return;
  }
  if (pathname === `${AGENT_PREFIX}/hello` && method === "POST") {
    authorizePage(req, relay);
    const body = await readJson(req, 16_384);
    const hello = relay.hello(body);
    send(res, 200, { ok: true, ...hello });
    return;
  }
  if (pathname === `${AGENT_PREFIX}/events` && method === "GET") {
    authorizePage(req, relay);
    const clientId = url.searchParams.get("clientId") ?? "";
    const generation = relay.attach(clientId, header(req, "x-foss-earth-agent-reconnect"), chunk => { res.write(chunk); });
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-accel-buffering", "no");
    res.flushHeaders?.();
    if (!req.closed) await new Promise<void>(resolve => { req.on("close", () => resolve()); });
    relay.detach(clientId, generation);
    try { res.end(); } catch { /* The tab already hung up. */ }
    return;
  }
  if (pathname === `${AGENT_PREFIX}/heartbeat` && method === "POST") {
    authorizePage(req, relay);
    const body = await readJson(req, 16_384);
    if (typeof body.clientId !== "string") throw new AgentBridgeError("The client id is not valid.", 400);
    relay.heartbeat(body.clientId, header(req, "x-foss-earth-agent-reconnect"), body);
    send(res, 200, { ok: true });
    return;
  }
  if (pathname === `${AGENT_PREFIX}/reply` && method === "POST") {
    authorizePage(req, relay);
    const body = await readJson(req, 8_000_000);
    if (typeof body.clientId !== "string" || typeof body.requestId !== "string" || !CLIENT_ID.test(body.requestId)) {
      throw new AgentBridgeError("The reply does not name a request.", 400);
    }
    relay.reply(body.clientId, header(req, "x-foss-earth-agent-reconnect"), body.requestId, { ok: body.ok === true, result: body.result, error: body.error });
    send(res, 200, { ok: true });
    return;
  }

  const access = authorizeAgent(req, relay);
  if (pathname === `${AGENT_PREFIX}/clients` && method === "GET") {
    send(res, 200, { ok: true, ...relay.list() });
    return;
  }
  const route = pathname.slice(AGENT_PREFIX.length + 1);
  if (!METHODS.has(route)) throw new AgentBridgeError("Unknown agent route.", 404);
  if (ACTIONS.has(route) && method !== "POST") throw new AgentBridgeError("Method not allowed.", 405);
  if (!ACTIONS.has(route) && method !== "GET") throw new AgentBridgeError("Method not allowed.", 405);

  const body = method === "POST" ? await readJson(req, 64_000) : {};
  if (ACTIONS.has(route)) assertAction(relay, access.loopback, body);
  const requested = method === "GET" ? url.searchParams.get("client") ?? undefined : typeof body.client === "string" ? body.client : undefined;
  const client = relay.select(requested || undefined);
  const params = routeParams(route, method === "GET" ? url : body);
  if (route === "set-setting" && isSensitiveSettingId(String(params.id ?? ""))) {
    throw new AgentBridgeError("That setting is sensitive and cannot be read or changed through the agent bridge.", 403);
  }
  const outcome = await relay.ask(client.id, route, params);
  if (!outcome.ok) { send(res, 400, { ok: false, client: client.id, error: outcome.error }); return; }
  send(res, 200, { ok: true, client: client.id, result: outcome.result });
}

function routeParams(route: string, source: URL | Record<string, unknown>): Record<string, unknown> {
  if (source instanceof URL) {
    if (route === "settings") {
      const scope = source.searchParams.get("scope") ?? "effective";
      if (scope !== "effective" && scope !== "changed" && scope !== "inspect") throw new AgentBridgeError("scope must be effective, changed, or inspect.", 400);
      const id = source.searchParams.get("id") ?? "";
      if (scope === "inspect" && !id) throw new AgentBridgeError("inspect needs an id.", 400);
      return { scope, ...(id ? { id } : {}) };
    }
    if (route === "logs") {
      const level = source.searchParams.get("level") ?? "all";
      if (level !== "all" && level !== "warning" && level !== "error") throw new AgentBridgeError("level must be all, warning, or error.", 400);
      const limit = Number(source.searchParams.get("limit") ?? "80");
      return { level, limit: Number.isFinite(limit) ? limit : 80 };
    }
    if (route === "diagnostics") return { allSettings: source.searchParams.get("all") === "1" };
    return {};
  }
  if (route === "set-setting") return { id: source.id, value: source.value };
  if (route === "set-view") {
    const params: Record<string, unknown> = {};
    for (const field of ["latDeg", "lonDeg", "zoomMeters", "headingDeg", "pitchDeg"]) {
      if (source[field] !== undefined) params[field] = source[field];
    }
    return params;
  }
  if (route === "screenshot") return { maxEdge: source.maxEdge ?? 960 };
  return {};
}

export function createAgentRelay(options: AgentRelayOptions): AgentRelay {
  return new AgentRelay(options);
}

export function agentBridgeTag(base: string, client = CLIENT): HtmlTagDescriptor {
  const prefix = base.endsWith("/") ? base : `${base}/`;
  return { tag: "script", attrs: { type: "module", src: `${prefix}@fs${client.split(path.sep).join("/")}` }, injectTo: "head-prepend" };
}

export interface AgentBridgePluginOptions {
  env?: NodeJS.ProcessEnv;
  /** Overrides the gitignored bearer file. Tests use a temporary path. */
  sessionFile?: string;
}

/** Installs the relay on `npm run dev` only. */
export function agentBridge(options: AgentBridgePluginOptions = {}): Plugin {
  const env = options.env ?? process.env;
  let session: { agentToken: string; pageToken: string; mode: Exclude<AgentBridgeMode, "off">; actions: AgentBridgeActions; file: string } | null = null;
  let base = "/";
  return {
    name: "foss-earth-agent-bridge",
    apply(_config, context) { return agentBridgeApplies(context, env); },
    configResolved(config) {
      const mode = bridgeMode(env);
      if (mode === "off") return;
      const pageToken = randomToken();
      const agentToken = randomToken();
      const actions = actionsMode(env);
      const file = options.sessionFile ?? path.resolve(config.root, "node_modules/.cache/foss-earth-agent-bridge.json");
      writeAgentSession(file, { agentToken, mode, actions });
      session = { agentToken, pageToken, mode, actions, file };
      base = config.base;
    },
    transform(code, id) {
      const file = id.split("?")[0] ?? id;
      if (!file.endsWith(`${path.sep}src${path.sep}dev${path.sep}agentBridgeClient.ts`) || !session) return;
      return code.replace(
        `const pageToken = "${PAGE_TOKEN_PLACEHOLDER}";`,
        `const pageToken = ${JSON.stringify(session.pageToken)};`,
      );
    },
    transformIndexHtml() {
      return session ? [agentBridgeTag(base)] : undefined;
    },
    configureServer(server) {
      if (!session) return;
      const current = session;
      const relay = new AgentRelay(current);
      const stop = relay.startMaintenance();
      server.middlewares.use((req, res, next) => {
        void handleAgentBridgeRequest(req, res, next, relay);
      });
      const announce = () => {
        const relative = path.relative(server.config.root, current.file);
        server.config.logger.info(`Agent bridge: ${current.mode === "lan" ? "this computer, and LAN agents with the bearer" : "this computer only"}.`);
        server.config.logger.info(`Agent bridge bearer: ${current.agentToken}`);
        server.config.logger.info(`Agent bridge file: ${relative || current.file}`);
        server.config.logger.info("Inspect with: npm run agent:inspect -- clients");
      };
      if (server.httpServer?.listening) announce();
      else server.httpServer?.once("listening", announce);
      server.httpServer?.once("close", () => { stop(); relay.close(); });
    },
  };
}
