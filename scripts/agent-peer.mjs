#!/usr/bin/env node
/**
 * Connects a local agent to any running FOSS Earth tab (GitHub Pages production, preview, or dev)
 * using the pairing code shown in the Share tab under Agent control.
 *
 * Reuses the exact same HKDF/AES-256-GCM pairing cipher (src/share/pairingCode.ts), SCTP wire
 * chunking (src/share/wireChunks.ts), protocol & route parsing (src/agent/protocol.ts), redaction
 * (src/agent/redact.ts), and loopback /__foss-earth/agent/* HTTP routes so `npm run agent:inspect`
 * works identically against any build.
 *
 * Usage:
 *   npm run agent:connect -- --code XXXXX-XXXXX-XXXXX-XXXXX [--label "my-agent"] [--relay wss://...] [--port 3602]
 */
import { randomBytes, randomUUID, webcrypto } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openHeadlessChrome } from "@foss-earth/browser-testing/chrome";
import {
  AGENT_ACTION_METHODS,
  AGENT_CHANNEL_LABEL,
  AGENT_MAX_FRAME_BYTES,
  AGENT_METHODS,
  AGENT_PROTOCOL_VERSION,
  decodeHostToAgent,
  encodeAgentMessage,
  parseAgentRouteParams,
} from "../src/agent/protocol.ts";
import { isSensitiveSettingId } from "../src/agent/redact.ts";
import { DEFAULT_ICE_SERVERS } from "../src/share/iceConfig.ts";
import { relaySocketUrl } from "../src/share/link.ts";
import { createAgentCipher, normalizePairingCode } from "../src/share/pairingCode.ts";
import { connectRelay } from "../src/share/transport.ts";
import { createChunkDecoder, encodeWireChunks } from "../src/share/wireChunks.ts";
import { AGENT_PREFIX, isLoopbackAddress } from "../vite/agentBridge.ts";

function helpText(appName) {
  return `Connect to any ${appName} tab using its Share tab pairing code.

  npm run agent:connect -- --code XXXXX-XXXXX-XXXXX-XXXXX
  npm run agent:connect -- --code XXXXX-XXXXX-XXXXX-XXXXX --label "my-agent"
  npm run agent:connect -- --code XXXXX-XXXXX-XXXXX-XXXXX --relay wss://relay.example.org/__foss-earth/share

While connected, run ordinary inspect commands in another terminal:
  npm run agent:inspect -- state
  npm run agent:inspect -- settings --changed
  npm run agent:inspect -- screenshot --out build/frame.jpg --allow-actions
`;
}

export function parseAgentPeerArgs(argv, defaults = {}) {
  const defaultLabel = defaults.defaultLabel || "foss-earth-cli";
  const options = {
    help: false,
    code: "",
    label: `${defaultLabel} (${hostname()})`,
    clientId: "",
    relay: "",
    port: 0,
    chrome: process.env.CHROME_BINARY || (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : ""),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") { options.help = true; return options; }
    const take = name => {
      const value = argv[++index];
      if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value.`);
      return value;
    };
    if (arg === "--code") { options.code = take("--code"); continue; }
    if (arg === "--label") { options.label = take("--label"); continue; }
    if (arg === "--client-id") { options.clientId = take("--client-id"); continue; }
    if (arg === "--relay") { options.relay = take("--relay"); continue; }
    if (arg === "--port") {
      const port = Number(take("--port"));
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a valid port number.");
      options.port = port;
      continue;
    }
    if (arg === "--chrome") { options.chrome = take("--chrome"); continue; }
    if (!arg.startsWith("--") && !options.code) { options.code = arg; continue; }
    throw new Error(`Unknown option ${arg}.`);
  }
  const normalized = normalizePairingCode(options.code);
  if (!normalized) throw new Error("Provide a valid 20-character pairing code from the Share tab (--code XXXXX-XXXXX-XXXXX-XXXXX).");
  options.code = normalized;
  return options;
}

function loadOrCreateClientId(cwd) {
  const file = path.join(cwd, "node_modules/.cache/foss-earth-agent-client.json");
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed.clientId === "string" && parsed.clientId.length >= 8) return parsed.clientId;
  } catch { /* Create a persistent client ID on first use. */ }
  const clientId = randomUUID();
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ clientId }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  } catch { /* Still works for this session. */ }
  return clientId;
}

/**
 * End-to-end encrypted agent client over an abstract binary frame transport.
 * Used for both PeerJS (via headless Chrome shim) and WebSocket relay, and unit-tested directly.
 */
export async function createPeerAgentClient({
  code,
  clientId,
  label,
  crypto = webcrypto,
  sendFrame,
  closeTransport,
  onStatus,
}) {
  const cipher = await createAgentCipher(code, crypto);
  const pending = new Map();
  let status = "connecting";
  let hostSummary = null;
  let closed = false;
  let opening = Promise.resolve();
  let sealing = Promise.resolve();

  let resolveApproved;
  let rejectApproved;
  const approved = new Promise((resolve, reject) => {
    resolveApproved = resolve;
    rejectApproved = reject;
  });

  const setStatus = (next, detail = "") => {
    status = next;
    onStatus?.(next, detail);
  };

  const failPending = reason => {
    for (const [id, entry] of [...pending]) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(reason));
    }
  };

  const sendMessage = message => {
    if (closed) return Promise.resolve(false);
    const plaintext = encodeAgentMessage(message);
    sealing = sealing.then(async () => {
      if (closed) return false;
      const frame = await cipher.seal("guest", plaintext);
      if (closed) return false;
      return sendFrame(frame);
    }).catch(() => false);
    return sealing;
  };

  return {
    peerId: cipher.peerId,
    room: cipher.room,
    approved,
    status: () => ({ status, host: hostSummary }),
    async onOpen() {
      if (closed) return;
      setStatus("handshaking");
      await sendMessage({ type: "hello", protocol: AGENT_PROTOCOL_VERSION, clientId, label });
    },
    onFrame(frame) {
      opening = opening.then(async () => {
        if (closed) return;
        const opened = await cipher.open(frame);
        if (!opened || opened.role !== "host") return;
        const msg = decodeHostToAgent(opened.plaintext);
        if (!msg) return;
        if (msg.type === "hello-ack") {
          if (msg.status === "pending") {
            setStatus("pending", msg.reason || "Waiting for approval in the browser popup.");
            return;
          }
          if (msg.status === "approved") {
            hostSummary = msg.host ?? null;
            setStatus("approved");
            resolveApproved(hostSummary);
            return;
          }
          const reason = msg.reason || (msg.status === "blocked" ? "This client has been blocked." : "The connection request was denied.");
          setStatus(msg.status, reason);
          rejectApproved(new Error(reason));
          return;
        }
        if (msg.type === "reply") {
          const entry = pending.get(msg.requestId);
          if (!entry) return;
          clearTimeout(entry.timer);
          pending.delete(msg.requestId);
          if (msg.ok) entry.resolve({ ok: true, result: msg.result });
          else entry.resolve({ ok: false, error: msg.error });
          return;
        }
        if (msg.type === "revoked") {
          setStatus("revoked", msg.reason);
          failPending(msg.reason || "Disconnected by host.");
          rejectApproved(new Error(msg.reason || "Disconnected by host."));
        }
      }).catch(() => {});
    },
    onTransportDown(reason) {
      if (closed) return;
      setStatus("waiting", reason);
      failPending(reason || "Connection lost.");
    },
    rpc(method, params = {}, confirm = false, timeoutMs = 12_000) {
      if (closed) return Promise.reject(new Error("Agent connection is closed."));
      if (status !== "approved") return Promise.reject(new Error("Agent is not approved yet."));
      const requestId = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("The FOSS Earth tab did not answer in time."));
        }, timeoutMs);
        pending.set(requestId, { resolve, reject, timer });
        void sendMessage({ type: "rpc", requestId, method, params, ...(confirm ? { confirm: true } : {}) });
      });
    },
    async close() {
      if (closed) return;
      try { await sendMessage({ type: "bye" }); } catch { /* ignore */ }
      closed = true;
      setStatus("closed");
      failPending("Agent connection closed.");
      rejectApproved(new Error("Agent connection closed."));
      await closeTransport?.();
    },
  };
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.end(JSON.stringify(body));
}

function readJsonBody(req, limit = 64_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error("The request is too large.")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject(new Error("The body must be a JSON object."));
        else resolve(parsed);
      } catch {
        reject(new Error("The body was not valid JSON."));
      }
    });
    req.on("error", () => reject(new Error("The request could not be read.")));
  });
}

function peerShimHtml(hostPeerId, iceServers) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>FOSS Earth Agent Peer</title></head>
<body>
<script src="/__peer/peerjs.min.js"></script>
<script>
(() => {
  const HOST_ID = ${JSON.stringify(hostPeerId)};
  const LABEL = ${JSON.stringify(AGENT_CHANNEL_LABEL)};
  const ICE = ${JSON.stringify(iceServers)};
  const out = (msg) => window.fossEarthPeerOut(JSON.stringify(msg));
  let peer = null;
  let conn = null;
  let retryTimer = null;

  function toBase64(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function fromBase64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function scheduleDial(ms) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; dial(); }, ms);
  }

  function dial() {
    if (!peer || peer.destroyed || !peer.open) return;
    if (conn) { try { conn.close(); } catch {} conn = null; }
    const next = peer.connect(HOST_ID, { label: LABEL, reliable: true, serialization: "raw" });
    conn = next;
    next.on("open", () => {
      if (conn !== next) return;
      out({ type: "open" });
    });
    next.on("data", async (data) => {
      if (conn !== next) return;
      let bytes;
      if (data instanceof Uint8Array) bytes = data;
      else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
      else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      else if (data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
      else return;
      out({ type: "chunk", data: toBase64(bytes) });
    });
    next.on("close", () => {
      if (conn !== next) return;
      out({ type: "down", reason: "Peer connection closed." });
    });
    next.on("error", (err) => {
      if (conn !== next) return;
      out({ type: "down", reason: (err && (err.message || err.type)) || "Peer connection error." });
    });
  }

  window.__fossEarthPeerSend = (b64) => {
    if (!conn || !conn.open) return false;
    conn.send(fromBase64(b64));
    return true;
  };
  window.__fossEarthPeerClose = () => {
    if (retryTimer) clearTimeout(retryTimer);
    try { conn && conn.close(); } catch {}
    try { peer && peer.destroy(); } catch {}
  };

  peer = new window.Peer({
    secure: true,
    port: 443,
    debug: 0,
    referrerPolicy: "no-referrer",
    config: { iceServers: ICE },
  });
  peer.on("open", () => dial());
  peer.on("error", (err) => {
    const type = err && err.type;
    if (type === "peer-unavailable") {
      out({ type: "waiting", reason: "Pairing code unavailable. Check the current code in Share and whether the tab uses a relay. Retrying…" });
      scheduleDial(2000);
      return;
    }
    out({ type: "error", reason: (err && (err.message || err.type)) || "PeerJS error." });
  });
})();
</script>
</body></html>`;
}

/** Exposes the exact same loopback /__foss-earth/agent/* HTTP contract over an approved peer client. */
export function createPeerBridgeServer({ client, peerId, peerJsBundle, iceServers = DEFAULT_ICE_SERVERS }) {
  const server = createServer(async (req, res) => {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: "Loopback only." });
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname.length > 1 && url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
    const method = req.method ?? "GET";

    if (pathname === "/__peer/peerjs.min.js" && method === "GET" && peerJsBundle) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/javascript; charset=utf-8");
      res.end(peerJsBundle);
      return;
    }
    if (pathname === "/__peer/shim.html" && method === "GET" && peerId) {
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(peerShimHtml(peerId, iceServers));
      return;
    }

    if (pathname === AGENT_PREFIX || pathname === `${AGENT_PREFIX}/health`) {
      const current = client.status();
      sendJson(res, 200, { ok: true, mode: "peer", status: current.status, clients: current.status === "approved" ? 1 : 0 });
      return;
    }
    if (pathname === `${AGENT_PREFIX}/clients` && method === "GET") {
      const current = client.status();
      const list = current.status === "approved"
        ? [{
          id: "peer-host",
          href: current.host?.href ?? "",
          build: current.host?.build ?? "",
          viewport: current.host?.viewport ?? { width: 0, height: 0, devicePixelRatio: 1 },
          focused: true,
          visibility: "visible",
          channel: "open",
        }]
        : [];
      sendJson(res, 200, { ok: true, active: list[0]?.id ?? null, clients: list });
      return;
    }

    if (!pathname.startsWith(`${AGENT_PREFIX}/`)) {
      sendJson(res, 404, { ok: false, error: "Not found." });
      return;
    }
    const route = pathname.slice(AGENT_PREFIX.length + 1);
    if (!AGENT_METHODS.has(route)) { sendJson(res, 404, { ok: false, error: "Unknown agent route." }); return; }
    if (AGENT_ACTION_METHODS.has(route) && method !== "POST") { sendJson(res, 405, { ok: false, error: "Method not allowed." }); return; }
    if (!AGENT_ACTION_METHODS.has(route) && method !== "GET") { sendJson(res, 405, { ok: false, error: "Method not allowed." }); return; }

    let body = {};
    if (method === "POST") {
      try { body = await readJsonBody(req); }
      catch (error) { sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Bad request." }); return; }
      if (AGENT_ACTION_METHODS.has(route) && body.confirm !== true) {
        sendJson(res, 403, { ok: false, error: "Pass confirm: true to change the running app. The CLI does this with --allow-actions." });
        return;
      }
    }
    let params;
    try { params = parseAgentRouteParams(route, method === "GET" ? url : body); }
    catch (error) { sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : "Bad parameters." }); return; }

    if (route === "set-setting" && isSensitiveSettingId(String(params.id ?? ""))) {
      sendJson(res, 403, { ok: false, error: "That setting is sensitive and cannot be read or changed through the agent bridge." });
      return;
    }
    try {
      const timeoutMs = route === "screenshot" || route === "diagnostics" ? 15_000 : 8_000;
      const outcome = await client.rpc(route, params, body.confirm === true, timeoutMs);
      if (!outcome.ok) sendJson(res, 400, { ok: false, client: "peer-host", error: outcome.error });
      else sendJson(res, 200, { ok: true, client: "peer-host", result: outcome.result });
    } catch (error) {
      sendJson(res, 504, { ok: false, error: error instanceof Error ? error.message : "The tab did not answer." });
    }
  });
  return server;
}

export async function runAgentPeer(argv, cliOptions = {}, cwd = process.cwd()) {
  const appName = cliOptions.appName || "FOSS Earth";
  let options;
  try { options = parseAgentPeerArgs(argv, cliOptions); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); return 1; }
  if (options.help) { process.stdout.write(helpText(appName)); return 0; }

  const clientId = options.clientId || loadOrCreateClientId(cwd);
  const peerSessionFile = path.join(cwd, "node_modules/.cache/foss-earth-agent-peer.json");
  const removeSessionFile = () => { try { rmSync(peerSessionFile, { force: true }); } catch { /* ignore */ } };

  let relayConn = null;
  let chrome = null;
  let chromeSessionId = null;
  let profileDir = "";
  let sendQueue = Promise.resolve();

  const sendRawToChrome = chunk => {
    if (!chrome || !chromeSessionId) return false;
    const b64 = Buffer.from(chunk).toString("base64");
    sendQueue = sendQueue.then(() =>
      chrome.send("Runtime.evaluate", {
        expression: `window.__fossEarthPeerSend(${JSON.stringify(b64)})`,
        returnByValue: true,
      }, chromeSessionId),
    ).catch(() => {});
    return true;
  };

  let client;
  const sendFrame = frame => {
    if (options.relay) return relayConn ? relayConn.send(frame) : false;
    const chunks = encodeWireChunks(frame, AGENT_MAX_FRAME_BYTES);
    if (chunks.length === 0) return false;
    for (const chunk of chunks) sendRawToChrome(chunk);
    return true;
  };

  let shutdownStarted = false;
  let server = null;
  const shutdown = async (code = 0) => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    removeSessionFile();
    try { await client?.close(); } catch { /* ignore */ }
    try { relayConn?.close(true); } catch { /* ignore */ }
    if (chrome && chromeSessionId) {
      try { await chrome.send("Runtime.evaluate", { expression: "window.__fossEarthPeerClose && window.__fossEarthPeerClose()" }, chromeSessionId, 1500); } catch { /* ignore */ }
    }
    try { await chrome?.close(); } catch { /* ignore */ }
    if (profileDir) { try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (server) { try { await new Promise(resolve => server.close(() => resolve())); } catch { /* ignore */ } }
    process.exit(code);
  };

  client = await createPeerAgentClient({
    code: options.code,
    clientId,
    label: options.label,
    sendFrame,
    closeTransport: async () => { relayConn?.close(true); },
    onStatus(next, detail) {
      if (next === "handshaking") console.log("Connected to peer. Sending control request…");
      else if (next === "pending") console.log(detail || "Waiting for approval in the browser popup…");
      else if (next === "approved") console.log("Agent connection authorized.");
      else if (next === "denied" || next === "blocked" || next === "revoked") {
        console.error(detail || `Connection ${next}.`);
        void shutdown(1);
      }
    },
  });

  const peerJsPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/peerjs/dist/peerjs.min.js");
  const peerJsBundle = options.relay ? null : readFileSync(peerJsPath, "utf8");
  server = createPeerBridgeServer({ client, peerId: client.peerId, peerJsBundle });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;

  process.on("SIGINT", () => { void shutdown(0); });
  process.on("SIGTERM", () => { void shutdown(0); });

  if (options.relay) {
    const relayUrl = relaySocketUrl(options.relay, "https://localhost/");
    if (!relayUrl) {
      console.error("Invalid relay address. Use wss:// or https://.");
      await shutdown(1);
      return 1;
    }
    console.log(`Connecting via relay ${relayUrl}…`);
    relayConn = connectRelay({
      url: relayUrl,
      room: client.room,
      createSocket: url => new WebSocket(url),
      events: {
        open() { void client.onOpen(); },
        frame(frame) { client.onFrame(frame); },
        peers() {},
        down(reason) { client.onTransportDown(reason); },
      },
    });
  } else {
    if (!options.chrome) {
      console.error("No Chrome binary found for WebRTC peer transport. Set CHROME_BINARY, pass --chrome, or use --relay.");
      await shutdown(1);
      return 1;
    }
    profileDir = path.join(cwd, "build", "agent-peer-profile", `${process.pid}-${randomBytes(4).toString("hex")}`);
    console.log("Opening PeerJS transport…");
    chrome = await openHeadlessChrome(profileDir, options.chrome, ["--disable-gpu"]);
    const { targetId } = await chrome.send("Target.createTarget", { url: "about:blank" });
    const attached = await chrome.send("Target.attachToTarget", { targetId, flatten: true });
    chromeSessionId = attached.sessionId;
    await chrome.send("Runtime.enable", {}, chromeSessionId);
    await chrome.send("Page.enable", {}, chromeSessionId);
    await chrome.send("Runtime.addBinding", { name: "fossEarthPeerOut" }, chromeSessionId);

    const decodeChunk = createChunkDecoder(
      frame => client.onFrame(frame),
      () => client.onTransportDown("Received a damaged frame."),
      AGENT_MAX_FRAME_BYTES,
    );

    chrome.onEvent(event => {
      if (event.method !== "Runtime.bindingCalled" || event.params?.name !== "fossEarthPeerOut") return;
      let msg;
      try { msg = JSON.parse(event.params.payload); } catch { return; }
      if (msg.type === "open") void client.onOpen();
      else if (msg.type === "chunk" && typeof msg.data === "string") decodeChunk(Buffer.from(msg.data, "base64"));
      else if (msg.type === "waiting") console.log(msg.reason || `Waiting for ${appName} tab…`);
      else if (msg.type === "down" || msg.type === "error") client.onTransportDown(msg.reason || "Peer connection lost.");
    });
    await chrome.send("Page.navigate", { url: `${origin}/__peer/shim.html` }, chromeSessionId);
  }

  try {
    await client.approved;
  } catch {
    await shutdown(1);
    return 1;
  }

  mkdirSync(path.dirname(peerSessionFile), { recursive: true });
  writeFileSync(peerSessionFile, `${JSON.stringify({ origin, clientId, pid: process.pid }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(peerSessionFile, 0o600);
  console.log(`Remote agent bridge listening on ${origin}`);
  console.log("Inspect with: npm run agent:inspect -- state");
  return new Promise(() => {});
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  runAgentPeer(process.argv.slice(2)).then(code => { if (typeof code === "number") process.exitCode = code; });
}
