/**
 * Connects this dev page back to the Vite server so an agent can inspect it.
 * The dev server replaces the placeholder token. A production import of this
 * file would keep the placeholder and would not connect; the app does not
 * import it.
 */
import { createLastFrameCache, type LastFrameCache } from "../agent/frameCache.ts";
import { exposedAgentApp, handleAgentCall, type ExposedAgentApp } from "./agentBridgeHost.ts";
import { redactPageUrl } from "./agentBridgeRedact.ts";

const PAGE_TOKEN_PLACEHOLDER = "FOSS_EARTH_AGENT_PAGE_TOKEN";
const STORAGE_KEY = "foss-earth-agent-client";
const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface AgentPage {
  href(): string;
  userAgent: string;
  platform: string;
  language: string;
  touch: boolean;
  viewport(): { width: number; height: number; devicePixelRatio: number };
  visibility(): "visible" | "hidden" | "prerender";
  focused(): boolean;
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  setInterval(fn: () => void, ms: number): number;
  clearInterval(id: number): void;
  onVisibility(cb: () => void): () => void;
  onPageHide?(cb: () => void): void;
}

export interface AgentBridgeControl { stop(): void }

function browserPage(): AgentPage {
  const storage = browserStorage();
  return {
    href: () => location.href,
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    language: navigator.language,
    touch: navigator.maxTouchPoints > 0,
    viewport: () => ({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 }),
    visibility: () => document.visibilityState === "visible" ? "visible" : "hidden",
    focused: () => document.hasFocus(),
    storage,
    setInterval: (fn, ms) => window.setInterval(fn, ms),
    clearInterval: id => window.clearInterval(id),
    onVisibility: cb => {
      document.addEventListener("visibilitychange", cb);
      return () => document.removeEventListener("visibilitychange", cb);
    },
    onPageHide: cb => window.addEventListener("pagehide", cb),
  };
}

function browserStorage(): AgentPage["storage"] {
  try {
    const probe = `${STORAGE_KEY}-probe`;
    sessionStorage.setItem(probe, "1");
    sessionStorage.removeItem(probe);
    return sessionStorage;
  } catch {
    const memory = new Map<string, string>();
    return {
      getItem: key => memory.get(key) ?? null,
      setItem: (key, value) => { memory.set(key, value); },
      removeItem: key => { memory.delete(key); },
    };
  }
}

function freshId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function loadIdentity(storage: AgentPage["storage"]): { clientId: string; reconnectToken?: string } {
  try {
    const saved = JSON.parse(storage.getItem(STORAGE_KEY) ?? "") as { clientId?: unknown; reconnectToken?: unknown };
    if (saved && typeof saved.clientId === "string" && CLIENT_ID.test(saved.clientId)) {
      return { clientId: saved.clientId, ...(typeof saved.reconnectToken === "string" ? { reconnectToken: saved.reconnectToken } : {}) };
    }
  } catch { /* A damaged record starts a new tab id. */ }
  return { clientId: freshId() };
}

function saveIdentity(storage: AgentPage["storage"], clientId: string, reconnectToken: string): void {
  try { storage.setItem(STORAGE_KEY, JSON.stringify({ clientId, reconnectToken })); }
  catch { /* The tab still works for this page load. */ }
}

function summary(page: AgentPage): Record<string, unknown> {
  const visibility = page.visibility();
  return {
    href: redactPageUrl(page.href()),
    device: {
      userAgent: page.userAgent.slice(0, 180),
      platform: page.platform.slice(0, 80),
      language: page.language.slice(0, 40),
      touch: page.touch,
    },
    viewport: page.viewport(),
    focused: page.focused(),
    visibility: visibility === "visible" || visibility === "prerender" ? visibility : "hidden",
  };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    const abort = () => { clearTimeout(timer); resolve(); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function takeEvents(buffer: string): { events: { event: string; data: string }[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const events: { event: string; data: string }[] = [];
  for (const part of parts) {
    if (!part || part.startsWith(":")) continue;
    let event = "message";
    const data: string[] = [];
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}

/** Registers this page and answers RPCs until `stop`. A second start replaces the previous loop. */
export function startAgentBridge(options: {
  pageToken: string;
  fetch?: typeof fetch;
  heartbeatMs?: number;
  retryMs?: number;
  page?: AgentPage;
}): AgentBridgeControl {
  const page = options.page ?? browserPage();
  const fetchImpl = options.fetch ?? fetch;
  const heartbeatMs = options.heartbeatMs ?? 2000;
  const retryMs = options.retryMs ?? 1000;
  const lifetime = new AbortController();
  let stopped = false;
  let cancelApproval: (() => void) | undefined;
  let heartbeatId = 0;
  let cachedEngine: ExposedAgentApp["runtime"]["engine"] | null = null;
  let frameCache: LastFrameCache | null = null;
  const stopVisibility = page.onVisibility(() => { void beat(); });
  page.onPageHide?.(() => stop());

  function ensureFrameCache(): ExposedAgentApp | null {
    const app = exposedAgentApp();
    if (!app) return null;
    if (app.runtime.engine !== cachedEngine) {
      frameCache?.dispose();
      cachedEngine = app.runtime.engine;
      frameCache = createLastFrameCache(cachedEngine);
    }
    return frameCache ? { ...app, lastFrame: frameCache } : app;
  }

  function headers(reconnectToken?: string): Record<string, string> {
    return {
      "content-type": "application/json",
      "x-foss-earth-agent-page": options.pageToken,
      ...(reconnectToken ? { "x-foss-earth-agent-reconnect": reconnectToken } : {}),
    };
  }

  async function post(path: string, body: unknown, reconnectToken?: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const response = await fetchImpl(`/__foss-earth/agent/${path}`, {
      method: "POST",
      headers: headers(reconnectToken),
      body: JSON.stringify(body),
      signal: lifetime.signal,
    });
    return { status: response.status, body: await readJson(response) };
  }

  let current: { clientId: string; reconnectToken: string } | null = null;

  async function beat(): Promise<void> {
    if (!current || stopped) return;
    ensureFrameCache();
    try {
      await post("heartbeat", { clientId: current.clientId, ...summary(page) }, current.reconnectToken);
    } catch { /* The next loop registers again if the channel died. */ }
  }

  async function approveNetworkClient(requestId: string, params: unknown): Promise<boolean> {
    if (cancelApproval) return false;
    const address = (params as { address?: unknown } | null)?.address;
    const [{ createAgentApprovalModal }] = await Promise.all([
      import("../agent/approvalModal.ts"),
      import("../share/share.css"),
    ]);
    if (stopped || cancelApproval) return false;
    const modal = createAgentApprovalModal(document, { appName: document.title || "development" });
    const request = modal.prompt({
      clientId: requestId, label: "Development bridge without a pairing code",
      address: typeof address === "string" ? address : null, priorDenials: 0, canBlock: false,
    });
    cancelApproval = request.cancel;
    const timer = setTimeout(request.cancel, 300_000);
    try { return await request.promise === "approve"; }
    finally {
      clearTimeout(timer);
      modal.destroy();
      cancelApproval = undefined;
    }
  }

  async function answer(requestId: string, method: string, params: unknown, reconnectToken: string, clientId: string): Promise<void> {
    let payload: { ok: true; result: unknown } | { ok: false; error: string };
    try {
      const result = method === "approve-connection"
        ? await approveNetworkClient(requestId, params)
        : await handleAgentCall(method, params, ensureFrameCache());
      payload = { ok: true, result };
    } catch (error) {
      payload = { ok: false, error: error instanceof Error ? error.message.slice(0, 400) : "The tab could not answer." };
    }
    if (stopped) return;
    await post("reply", { clientId, requestId, ...payload }, reconnectToken);
  }

  async function runSession(): Promise<void> {
    ensureFrameCache();
    const identity = loadIdentity(page.storage);
    const hello = await post("hello", { clientId: identity.clientId, ...summary(page), ...(identity.reconnectToken ? { reconnectToken: identity.reconnectToken } : {}) });
    if (hello.status === 409) page.storage.removeItem(STORAGE_KEY);
    if (hello.status !== 200 || typeof hello.body.reconnectToken !== "string" || typeof hello.body.clientId !== "string") {
      throw new Error("The dev server did not accept this tab.");
    }
    const clientId = hello.body.clientId;
    const reconnectToken = hello.body.reconnectToken;
    saveIdentity(page.storage, clientId, reconnectToken);
    current = { clientId, reconnectToken };
    heartbeatId = page.setInterval(() => { void beat(); }, heartbeatMs);
    try {
      const response = await fetchImpl(`/__foss-earth/agent/events?clientId=${encodeURIComponent(clientId)}`, {
        headers: headers(reconnectToken),
        signal: lifetime.signal,
      });
      if (!response.ok || !response.body) throw new Error("The dev server did not open a channel.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!stopped) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buffer += decoder.decode(chunk.value, { stream: true });
        const parsed = takeEvents(buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          if (event.event !== "rpc") continue;
          let message: { requestId?: unknown; method?: unknown; params?: unknown };
          try { message = JSON.parse(event.data) as { requestId?: unknown; method?: unknown; params?: unknown }; }
          catch { continue; }
          if (typeof message.requestId !== "string" || typeof message.method !== "string") continue;
          const reply = answer(message.requestId, message.method, message.params, reconnectToken, clientId);
          // A pending permission must not hold up the local bridge or stop us seeing a closed stream.
          if (message.method === "approve-connection") void reply.catch(() => {});
          else await reply;
        }
      }
    } finally {
      cancelApproval?.();
      page.clearInterval(heartbeatId);
      current = null;
    }
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    cancelApproval?.();
    lifetime.abort();
    page.clearInterval(heartbeatId);
    stopVisibility();
    frameCache?.dispose();
    frameCache = null;
    cachedEngine = null;
  }

  void (async () => {
    while (!stopped) {
      try { await runSession(); }
      catch { /* Retry until the page goes away. */ }
      if (stopped) return;
      await delay(retryMs, lifetime.signal);
    }
  })();

  return { stop };
}

const pageToken = "FOSS_EARTH_AGENT_PAGE_TOKEN";
if (pageToken !== PAGE_TOKEN_PLACEHOLDER) {
  const root = globalThis as { __fossEarthAgentBridgeStop?: () => void };
  root.__fossEarthAgentBridgeStop?.();
  root.__fossEarthAgentBridgeStop = startAgentBridge({ pageToken }).stop;
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    (globalThis as { __fossEarthAgentBridgeStop?: () => void }).__fossEarthAgentBridgeStop?.();
  });
}
