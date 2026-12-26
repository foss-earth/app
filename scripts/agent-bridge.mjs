/**
 * Talks to a FOSS Earth agent bridge — either an active remote peer session
 * (`npm run agent:connect -- --code ...`) or the dev server's local bridge.
 * Zero dependencies. Trusts the dev certificate as a CA without disabling TLS.
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function helpText(appName, defaultPort) {
  return `Inspect a running ${appName} page (dev server or paired remote tab).

  npm run agent:connect -- --code XXXXX-XXXXX-XXXXX-XXXXX
  npm run agent:inspect -- clients
  npm run agent:inspect -- state
  npm run agent:inspect -- settings --changed
  npm run agent:inspect -- settings --inspect map.ocean
  npm run agent:inspect -- logs --level warning
  npm run agent:inspect -- set-setting map.ocean off --allow-actions
  npm run agent:inspect -- set-view --lat 44.9778 --lon -93.2650 --zoom 2500 --pitch -35 --allow-actions
  npm run agent:inspect -- screenshot --out build/agent-frame.jpg --allow-actions [--rerender]

screenshot returns the last rendered frame by default without rendering a new
frame; pass --rerender to explicitly render a fresh frame.

When --origin and FOSS_EARTH_AGENT_ORIGIN are unset, an active peer session
in node_modules/.cache/foss-earth-agent-peer.json is used first, falling back
to https://127.0.0.1:${defaultPort}. The dev certificate is
node_modules/.cache/foss-earth-dev-https/cert.pem. The bearer is read from
--token, FOSS_EARTH_AGENT_TOKEN, or node_modules/.cache/foss-earth-agent-bridge.json.
A non-loopback origin requires that bearer. --client picks one tab.
`;
}

const CERT_OR_REFUSED = new Set([
  "ECONNREFUSED",
  "EPROTO",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
]);

function take(args, index, name) {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
}

function parseValue(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) {
    const number = Number(raw);
    if (Number.isFinite(number)) return number;
  }
  if (raw.startsWith("{")) {
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch { throw new Error("The value was not valid JSON."); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("A range value must be a JSON object.");
    return parsed;
  }
  return raw;
}

function withClient(pathname, client) {
  if (!client) return pathname;
  const url = new URL(pathname, "http://localhost");
  url.searchParams.set("client", client);
  return `${url.pathname}${url.search}`;
}

/** Turns argv into one HTTP call, or help text. Throws on a bad command. */
export function planAgentCommand(argv, env = process.env, options = {}) {
  const defaultPort = options.defaultPort ?? 3600;
  const appName = options.appName || "FOSS Earth";
  const help = helpText(appName, defaultPort);
  const args = [...argv];
  const envOrigin = env.FOSS_EARTH_AGENT_ORIGIN?.trim() || "";
  let origin = envOrigin || `https://127.0.0.1:${defaultPort}`;
  let explicitOrigin = Boolean(envOrigin);
  let token = env.FOSS_EARTH_AGENT_TOKEN?.trim() || "";
  let client = "";
  let allow = false;
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true, helpText: help };
    if (arg === "--origin") { origin = take(args, index += 1, "--origin"); explicitOrigin = true; continue; }
    if (arg === "--token") { token = take(args, index += 1, "--token"); continue; }
    if (arg === "--client") { client = take(args, index += 1, "--client"); continue; }
    if (arg === "--allow-actions") { allow = true; continue; }
    rest.push(arg);
  }
  if (rest.length === 0) return { help: true, helpText: help };
  const [command, ...tail] = rest;
  const request = commandRequest(command, tail, { client, allow });
  return { help: false, origin, explicitOrigin, defaultPort, token, ...request };
}

function commandRequest(command, tail, { client, allow }) {
  if (command === "clients") {
    if (tail.length) throw new Error("clients does not take extra arguments.");
    return { method: "GET", path: "/__foss-earth/agent/clients", body: null, screenshotOut: "" };
  }
  if (command === "state") return { method: "GET", path: withClient("/__foss-earth/agent/state", client), body: null, screenshotOut: "" };
  if (command === "settings") return settingsRequest(tail, client);
  if (command === "diagnostics") return diagnosticsRequest(tail, client);
  if (command === "logs") return logsRequest(tail, client);
  if (command === "set-setting" || command === "set-view" || command === "screenshot") {
    if (!allow) throw new Error(`${command} changes the running app. Pass --allow-actions.`);
  }
  if (command === "set-setting") return settingRequest(tail, client);
  if (command === "set-view") return viewRequest(tail, client);
  if (command === "screenshot") return screenshotRequest(tail, client);
  throw new Error(`Unknown command ${command}.`);
}

function settingsRequest(tail, client) {
  let scope = "effective";
  let id = "";
  for (let index = 0; index < tail.length; index += 1) {
    const arg = tail[index];
    if (arg === "--changed") { scope = "changed"; continue; }
    if (arg === "--inspect") { scope = "inspect"; id = take(tail, index += 1, "--inspect"); continue; }
    throw new Error(`Unknown settings argument ${arg}.`);
  }
  if (scope === "inspect" && !id) throw new Error("settings --inspect needs a setting id.");
  const url = new URL("/__foss-earth/agent/settings", "http://localhost");
  if (scope !== "effective") url.searchParams.set("scope", scope);
  if (id) url.searchParams.set("id", id);
  if (client) url.searchParams.set("client", client);
  return { method: "GET", path: `${url.pathname}${url.search}`, body: null, screenshotOut: "" };
}

function diagnosticsRequest(tail, client) {
  let all = false;
  for (const arg of tail) {
    if (arg === "--all") { all = true; continue; }
    throw new Error(`Unknown diagnostics argument ${arg}.`);
  }
  const url = new URL("/__foss-earth/agent/diagnostics", "http://localhost");
  if (all) url.searchParams.set("all", "1");
  if (client) url.searchParams.set("client", client);
  return { method: "GET", path: `${url.pathname}${url.search}`, body: null, screenshotOut: "" };
}

function logsRequest(tail, client) {
  const url = new URL("/__foss-earth/agent/logs", "http://localhost");
  for (let index = 0; index < tail.length; index += 1) {
    const arg = tail[index];
    if (arg === "--level") { url.searchParams.set("level", take(tail, index += 1, "--level")); continue; }
    if (arg === "--limit") { url.searchParams.set("limit", take(tail, index += 1, "--limit")); continue; }
    throw new Error(`Unknown logs argument ${arg}.`);
  }
  if (client) url.searchParams.set("client", client);
  return { method: "GET", path: `${url.pathname}${url.search}`, body: null, screenshotOut: "" };
}

function settingRequest(tail, client) {
  if (tail.length !== 2) throw new Error("set-setting needs a setting id and a value.");
  const body = { id: tail[0], value: parseValue(tail[1]), confirm: true };
  if (client) body.client = client;
  return { method: "POST", path: "/__foss-earth/agent/set-setting", body, screenshotOut: "" };
}

function viewRequest(tail, client) {
  const fields = { "--lat": "latDeg", "--lon": "lonDeg", "--zoom": "zoomMeters", "--heading": "headingDeg", "--pitch": "pitchDeg" };
  const body = { confirm: true };
  for (let index = 0; index < tail.length; index += 1) {
    const arg = tail[index];
    const field = fields[arg];
    if (!field) throw new Error(`Unknown set-view argument ${arg}.`);
    const raw = take(tail, index += 1, arg);
    const number = Number(raw);
    if (!Number.isFinite(number)) throw new Error(`${arg} must be a number.`);
    body[field] = number;
  }
  if (Object.keys(body).length === 1) throw new Error("Name a camera field to move.");
  if (client) body.client = client;
  return { method: "POST", path: "/__foss-earth/agent/set-view", body, screenshotOut: "" };
}

function screenshotRequest(tail, client) {
  let out = "";
  let maxEdge;
  let rerender = false;
  for (let index = 0; index < tail.length; index += 1) {
    const arg = tail[index];
    if (arg === "--out") { out = take(tail, index += 1, "--out"); continue; }
    if (arg === "--max-edge") { maxEdge = Number(take(tail, index += 1, "--max-edge")); continue; }
    if (arg === "--rerender") { rerender = true; continue; }
    throw new Error(`Unknown screenshot argument ${arg}.`);
  }
  if (!out) throw new Error("screenshot needs --out.");
  if (maxEdge !== undefined && !Number.isFinite(maxEdge)) throw new Error("--max-edge must be a number.");
  const body = {
    confirm: true,
    ...(maxEdge !== undefined ? { maxEdge } : {}),
    ...(rerender ? { rerender: true } : {}),
  };
  if (client) body.client = client;
  return { method: "POST", path: "/__foss-earth/agent/screenshot", body, screenshotOut: out };
}

export function isLoopbackHost(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

export function shouldTryHttp(error, explicitOrigin) {
  if (explicitOrigin) return false;
  const code = error && typeof error === "object" ? error.code || error.cause?.code : "";
  return CERT_OR_REFUSED.has(code);
}

function cachedToken(cwd) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(cwd, "node_modules/.cache/foss-earth-agent-bridge.json"), "utf8"));
    return typeof parsed.agentToken === "string" ? parsed.agentToken : "";
  } catch {
    return "";
  }
}

function cachedPeerOrigin(cwd) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(cwd, "node_modules/.cache/foss-earth-agent-peer.json"), "utf8"));
    if (typeof parsed.origin !== "string" || !parsed.origin) return "";
    const url = new URL(parsed.origin);
    if (url.protocol !== "http:" || !isLoopbackHost(url.hostname)) return "";
    return url.origin;
  } catch {
    return "";
  }
}

function devCertificate(cwd) {
  try { return readFileSync(path.join(cwd, "node_modules/.cache/foss-earth-dev-https/cert.pem")); }
  catch { return undefined; }
}

function messageOf(error) {
  return error instanceof Error ? error.message : "The agent bridge could not be reached.";
}

function call(origin, { method, requestPath, headers, body, ca }) {
  return new Promise((resolve, reject) => {
    const url = new URL(requestPath, origin);
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    // A remote dev connection can wait for the tab owner to return and approve it.
    const timeout = isLoopbackHost(url.hostname) ? 20_000 : 320_000;
    const req = transport(url, { method, headers, ca, timeout }, (res) => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(Object.assign(new Error("The agent bridge did not answer."), { code: "ETIMEDOUT" })));
    if (body) req.write(body);
    req.end();
  });
}

function decodeJpeg(dataUrl) {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!match) throw new Error("The screenshot was not a JPEG.");
  return Buffer.from(match[1].replace(/\s/g, ""), "base64");
}

/** Runs one command. Returns the process exit code. */
export async function agentBridgeMain(
  argv,
  env = process.env,
  cwd = process.cwd(),
  io = { stdout: process.stdout, stderr: process.stderr },
  options = {},
) {
  let planned;
  try { planned = planAgentCommand(argv, env, options); }
  catch (error) { io.stderr.write(`${messageOf(error)}\n`); return 1; }
  if (planned.help) { io.stdout.write(planned.helpText); return 0; }
  let origin;
  try { origin = new URL(planned.origin); }
  catch { io.stderr.write("The origin is not a valid URL.\n"); return 1; }
  const token = planned.token || cachedToken(cwd);
  if (!isLoopbackHost(origin.hostname) && !token) {
    io.stderr.write("A LAN agent needs the bearer from the dev server (--token or FOSS_EARTH_AGENT_TOKEN).\n");
    return 1;
  }
  const baseHeaders = { accept: "application/json" };
  const payload = planned.body ? JSON.stringify(planned.body) : "";
  if (payload) baseHeaders["content-type"] = "application/json";
  const devHeaders = token ? { ...baseHeaders, authorization: `Bearer ${token}` } : baseHeaders;
  const ca = devCertificate(cwd);
  const once = (nextOrigin, headers = devHeaders) => call(nextOrigin, {
    method: planned.method,
    requestPath: planned.path,
    headers,
    body: payload,
    ca: nextOrigin.startsWith("https:") ? ca : undefined,
  });

  let response = null;
  const peerOrigin = planned.explicitOrigin ? "" : cachedPeerOrigin(cwd);
  if (peerOrigin) {
    try { response = await once(peerOrigin, baseHeaders); }
    catch (error) {
      if (!shouldTryHttp(error, false)) { io.stderr.write(`${messageOf(error)}\n`); return 1; }
    }
  }
  if (!response) {
    try { response = await once(planned.origin); }
    catch (error) {
      if (!shouldTryHttp(error, planned.explicitOrigin)) { io.stderr.write(`${messageOf(error)}\n`); return 1; }
      try { response = await once(`http://127.0.0.1:${planned.defaultPort}`); }
      catch (again) { io.stderr.write(`${messageOf(again)}\n`); return 1; }
    }
  }

  let parsed;
  try { parsed = JSON.parse(response.body); }
  catch {
    io.stdout.write(response.body.endsWith("\n") ? response.body : `${response.body}\n`);
    return response.status >= 400 ? 1 : 0;
  }
  if (planned.screenshotOut && parsed && parsed.ok && parsed.result && typeof parsed.result.dataUrl === "string") {
    try {
      const bytes = decodeJpeg(parsed.result.dataUrl);
      const file = path.resolve(cwd, planned.screenshotOut);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      io.stdout.write(`${JSON.stringify({ ok: true, path: file, width: parsed.result.width, height: parsed.result.height, bytes: bytes.length })}\n`);
      return 0;
    } catch (error) { io.stderr.write(`${messageOf(error)}\n`); return 1; }
  }
  io.stdout.write(`${JSON.stringify(parsed)}\n`);
  return response.status >= 400 || parsed.ok === false ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  agentBridgeMain(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
