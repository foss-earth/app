/**
 * Wire protocol and shared route definitions for agent control over PeerJS
 * (or an optional WebSocket relay) and the local dev bridge. Shared by the
 * browser host, Vite dev bridge, and the Node CLI connector.
 */

export const AGENT_PROTOCOL_VERSION = 1;
/** PeerJS data channel label keeping agent control separate from live screen sharing. */
export const AGENT_CHANNEL_LABEL = "foss-earth-agent-v1";
/** Hard cap on a single encrypted agent frame (4 MiB comfortably holds high-res JPEG screenshots). */
export const AGENT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Maximum concurrent agent connections accepted by one tab. */
export const AGENT_MAX_PEERS = 4;

/** Mutating/capture methods that require explicit action confirmation (`confirm: true`). */
export const AGENT_ACTION_METHODS: ReadonlySet<string> = new Set([
  "set-setting",
  "set-view",
  "screenshot",
  "record-load",
  "record-play",
  "record-step",
  "record-stop",
]);
/** All RPC methods supported by the agent host. */
export const AGENT_METHODS: ReadonlySet<string> = new Set([
  "settings",
  "state",
  "diagnostics",
  "logs",
  "set-setting",
  "set-view",
  "screenshot",
  "record-status",
  "record-load",
  "record-play",
  "record-step",
  "record-stop",
]);

export interface AgentHostSummary {
  href: string;
  build: string;
  viewport: { width: number; height: number; devicePixelRatio: number };
}

export type AgentToHostMessage =
  | { type: "hello"; protocol: number; clientId: string; label: string }
  | { type: "rpc"; requestId: string; method: string; params?: Record<string, unknown>; confirm?: boolean }
  | { type: "bye" };

export type HostToAgentMessage =
  | { type: "hello-ack"; status: "pending" | "approved" | "denied" | "blocked"; host?: AgentHostSummary; reason?: string }
  | { type: "reply"; requestId: string; ok: true; result: unknown }
  | { type: "reply"; requestId: string; ok: false; error: string }
  | { type: "revoked"; reason: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SAFE_ID = /^[A-Za-z0-9._:-]{6,128}$/;

/** Parses HTTP query parameters or JSON body fields into validated RPC params. Throws an Error on invalid input. */
export function parseAgentRouteParams(route: string, source: URL | Record<string, unknown>): Record<string, unknown> {
  if (source instanceof URL) {
    if (route === "settings") {
      const scope = source.searchParams.get("scope") ?? "effective";
      if (scope !== "effective" && scope !== "changed" && scope !== "inspect") {
        throw new Error("scope must be effective, changed, or inspect.");
      }
      const id = source.searchParams.get("id") ?? "";
      if (scope === "inspect" && !id) throw new Error("inspect needs an id.");
      return { scope, ...(id ? { id } : {}) };
    }
    if (route === "logs") {
      const level = source.searchParams.get("level") ?? "all";
      if (level !== "all" && level !== "warning" && level !== "error") {
        throw new Error("level must be all, warning, or error.");
      }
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
  if (route === "screenshot") {
    return {
      maxEdge: source.maxEdge ?? 960,
      ...(source.rerender === true ? { rerender: true } : {}),
    };
  }
  if (route === "record-load") {
    const params: Record<string, unknown> = {};
    if (source.track !== undefined) params.track = source.track;
    if (typeof source.restoreSkyTime === "boolean") params.restoreSkyTime = source.restoreSkyTime;
    if (typeof source.applySettingsSnapshot === "boolean") params.applySettingsSnapshot = source.applySettingsSnapshot;
    return params;
  }
  if (route === "record-play") {
    const params: Record<string, unknown> = {};
    for (const field of [
      "mode",
      "speed",
      "loop",
      "fixedDtMs",
      "waitForTiles",
      "restoreSkyTime",
      "applySettingsSnapshot",
      "captureDuringPlayback",
      "startTimeMs",
    ]) {
      if (source[field] !== undefined) params[field] = source[field];
    }
    return params;
  }
  if (route === "record-step") {
    const params: Record<string, unknown> = {};
    for (const field of ["sampleIndex", "timeMs", "delta"]) {
      if (source[field] !== undefined) params[field] = source[field];
    }
    return params;
  }
  if (route === "record-stop") return {};
  return {};
}

export function encodeAgentMessage(message: AgentToHostMessage | HostToAgentMessage): Uint8Array<ArrayBuffer> {
  const bytes = encoder.encode(JSON.stringify(message));
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function cleanLabel(value: unknown): string {
  if (typeof value !== "string") return "Remote agent";
  const trimmed = value.replace(/\s+/g, " ").trim().slice(0, 80);
  return trimmed || "Remote agent";
}

export function decodeAgentToHost(bytes: Uint8Array): AgentToHostMessage | null {
  let raw: unknown;
  try { raw = JSON.parse(decoder.decode(bytes)); } catch { return null; }
  const obj = asObject(raw);
  if (!obj || typeof obj.type !== "string") return null;
  if (obj.type === "hello") {
    if (obj.protocol !== AGENT_PROTOCOL_VERSION) return null;
    if (typeof obj.clientId !== "string" || !SAFE_ID.test(obj.clientId)) return null;
    return { type: "hello", protocol: AGENT_PROTOCOL_VERSION, clientId: obj.clientId, label: cleanLabel(obj.label) };
  }
  if (obj.type === "rpc") {
    if (typeof obj.requestId !== "string" || !SAFE_ID.test(obj.requestId)) return null;
    if (typeof obj.method !== "string" || obj.method.length === 0 || obj.method.length > 64) return null;
    const params = obj.params === undefined ? undefined : asObject(obj.params);
    if (obj.params !== undefined && !params) return null;
    return {
      type: "rpc",
      requestId: obj.requestId,
      method: obj.method,
      ...(params ? { params } : {}),
      ...(obj.confirm === true ? { confirm: true } : {}),
    };
  }
  if (obj.type === "bye") return { type: "bye" };
  return null;
}

export function decodeHostToAgent(bytes: Uint8Array): HostToAgentMessage | null {
  let raw: unknown;
  try { raw = JSON.parse(decoder.decode(bytes)); } catch { return null; }
  const obj = asObject(raw);
  if (!obj || typeof obj.type !== "string") return null;
  if (obj.type === "hello-ack") {
    const status = obj.status;
    if (status !== "pending" && status !== "approved" && status !== "denied" && status !== "blocked") return null;
    return {
      type: "hello-ack",
      status,
      ...(asObject(obj.host) ? { host: obj.host as unknown as AgentHostSummary } : {}),
      ...(typeof obj.reason === "string" ? { reason: obj.reason.slice(0, 300) } : {}),
    };
  }
  if (obj.type === "reply" && typeof obj.requestId === "string" && SAFE_ID.test(obj.requestId)) {
    if (obj.ok === true) return { type: "reply", requestId: obj.requestId, ok: true, result: obj.result };
    return { type: "reply", requestId: obj.requestId, ok: false, error: typeof obj.error === "string" ? obj.error.slice(0, 400) : "Request failed." };
  }
  if (obj.type === "revoked") {
    return { type: "revoked", reason: typeof obj.reason === "string" ? obj.reason.slice(0, 300) : "Disconnected." };
  }
  return null;
}
