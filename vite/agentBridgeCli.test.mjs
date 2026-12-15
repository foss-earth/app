import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { agentBridgeMain, planAgentCommand, shouldTryHttp } from "../scripts/agent-bridge.mjs";

const scratch = [];
afterEach(() => { for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true }); });

function temporary() {
  const folder = mkdtempSync(path.join(tmpdir(), "agent-cli-"));
  scratch.push(folder);
  return folder;
}

function capture() {
  const out = [];
  const err = [];
  return {
    stdout: { write: chunk => { out.push(String(chunk)); } },
    stderr: { write: chunk => { err.push(String(chunk)); } },
    text: () => out.join(""),
    error: () => err.join(""),
  };
}

it("plans reads and refuses an action without confirmation", () => {
  const settings = planAgentCommand(["settings", "--inspect", "map.ocean", "--client", "abc"]);
  const url = new URL(settings.path, "http://localhost");
  expect(url.searchParams.get("scope")).toBe("inspect");
  expect(url.searchParams.get("id")).toBe("map.ocean");
  expect(url.searchParams.get("client")).toBe("abc");
  expect(() => planAgentCommand(["set-setting", "map.ocean", "off"])).toThrow(/allow-actions/);
  expect(planAgentCommand(["set-setting", "map.ocean", "true", "--allow-actions"]).body.value).toBe(true);
  expect(planAgentCommand(["set-setting", "map.ocean", "2500", "--allow-actions"]).body.value).toBe(2500);
  expect(planAgentCommand(["set-setting", "map.range", "{\"min\":1,\"max\":2}", "--allow-actions"]).body.value).toEqual({ min: 1, max: 2 });
  const view = planAgentCommand(["set-view", "--lat", "44.9", "--zoom", "2500", "--allow-actions"]);
  expect(view.body).toMatchObject({ latDeg: 44.9, zoomMeters: 2500, confirm: true });
  expect(() => planAgentCommand(["screenshot", "--allow-actions"])).toThrow(/--out/);
  const defaultShot = planAgentCommand(["screenshot", "--out", "frame.jpg", "--allow-actions"]);
  expect(defaultShot.body).toEqual({ confirm: true });
  const rerenderShot = planAgentCommand(["screenshot", "--out", "frame.jpg", "--max-edge", "640", "--rerender", "--allow-actions"]);
  expect(rerenderShot.body).toEqual({ confirm: true, maxEdge: 640, rerender: true });
  expect(shouldTryHttp(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), false)).toBe(true);
  expect(shouldTryHttp(Object.assign(new Error("plain http"), { code: "EPROTO" }), false)).toBe(true);
  expect(shouldTryHttp(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }), true)).toBe(false);
  expect(shouldTryHttp(Object.assign(new Error("slow"), { code: "ETIMEDOUT" }), false)).toBe(false);
});

it("requires a bearer off-loopback and does not follow a refused explicit origin", async () => {
  const io = capture();
  const code = await agentBridgeMain(["clients", "--origin", "http://10.1.2.3:3600"], {}, temporary(), io);
  expect(code).toBe(1);
  expect(io.error()).toMatch(/bearer/);
  const refused = capture();
  const again = await agentBridgeMain(["clients", "--origin", "http://127.0.0.1:1"], {}, temporary(), refused);
  expect(again).toBe(1);
  expect(refused.error()).not.toMatch(/bearer/);
});

it("reads a local server with the cached bearer and writes a screenshot without printing it", async () => {
  const dir = temporary();
  const token = "t".repeat(64);
  const cache = path.join(dir, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(path.join(cache, "foss-earth-agent-bridge.json"), JSON.stringify({ agentToken: token }));
  let authorization = "";
  const server = createServer((req, res) => {
    authorization = req.headers.authorization ?? "";
    const body = req.url?.includes("screenshot")
      ? { ok: true, result: { width: 4, height: 2, dataUrl: "data:image/jpeg;base64,YQ==" } }
      : { ok: true, clients: [] };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", () => resolve()); });
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const listed = capture();
    expect(await agentBridgeMain(["clients", "--origin", origin], {}, dir, listed)).toBe(0);
    expect(authorization).toBe(`Bearer ${token}`);
    expect(JSON.parse(listed.text()).ok).toBe(true);
    const shot = capture();
    expect(await agentBridgeMain(["screenshot", "--out", "frame.jpg", "--allow-actions", "--origin", origin], {}, dir, shot)).toBe(0);
    const printed = JSON.parse(shot.text());
    expect(printed.dataUrl).toBeUndefined();
    expect(shot.text()).not.toContain("YQ==");
    expect(readFileSync(printed.path).toString("utf8")).toBe("a");
    expect(printed).toMatchObject({ width: 4, height: 2, bytes: 1 });
  } finally {
    await new Promise(resolve => { server.close(() => resolve()); });
  }
});

it("auto-discovers an active peer session in node_modules/.cache/foss-earth-agent-peer.json", async () => {
  const dir = temporary();
  const cache = path.join(dir, "node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, active: "peer-host", clients: [{ id: "peer-host" }] }));
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", () => resolve()); });
  const port = server.address().port;
  writeFileSync(path.join(cache, "foss-earth-agent-peer.json"), JSON.stringify({ origin: `http://127.0.0.1:${port}` }));
  try {
    const io = capture();
    expect(await agentBridgeMain(["clients"], {}, dir, io)).toBe(0);
    expect(JSON.parse(io.text()).active).toBe("peer-host");
  } finally {
    await new Promise(resolve => { server.close(() => resolve()); });
  }
});

it("prints help", async () => {
  const io = capture();
  expect(await agentBridgeMain(["--help"], {}, temporary(), io)).toBe(0);
  expect(io.text()).toContain("map.ocean");
  expect(io.text()).toContain("agent:connect");
  expect(io.text()).toContain("--rerender");
});

it("uses custom defaultPort and appName for consumer apps like 0SFS and UMN-VR", async () => {
  const planned = planAgentCommand(["state"], {}, { defaultPort: 7470, appName: "0SFS" });
  expect(planned.origin).toBe("https://127.0.0.1:7470");
  expect(planned.defaultPort).toBe(7470);
  const io = capture();
  expect(await agentBridgeMain(["--help"], {}, temporary(), io, { defaultPort: 8660, appName: "UMN Campus Tour" })).toBe(0);
  expect(io.text()).toContain("UMN Campus Tour");
  expect(io.text()).toContain("https://127.0.0.1:8660");
});
