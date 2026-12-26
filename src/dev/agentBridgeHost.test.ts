// @vitest-environment jsdom

import { afterEach, expect, it } from "vitest";
import { createSettingsRegistry, type ParameterSpec } from "@g-ai/tabs-ui/settings";
import { handleAgentCall, resetAgentConsoleTap, type ExposedAgentApp } from "./agentBridgeHost.ts";

const KEY = "AIzaSyA1234567890123456789012";

function spec(partial: Pick<ParameterSpec, "id" | "kind" | "default"> & Partial<ParameterSpec>): ParameterSpec {
  return {
    label: partial.id,
    description: partial.id,
    unit: "none",
    defaultReason: "Test.",
    home: { tab: "map", section: "source", level: "main" },
    appliesLive: true,
    source: "src/dev/agentBridgeHost.test.ts",
    ...partial,
  };
}

function publish() {
  const settings = createSettingsRegistry({ storage: null });
  settings.register([
    spec({
      id: "map.ocean", kind: "choice", default: "surface",
      choices: [{ id: "surface", label: "Sea" }, { id: "off", label: "Off" }],
    }),
    spec({ id: "map.source.googleKey", kind: "text", default: "", sensitive: true }),
  ]);
  settings.set("map.source.googleKey", KEY);
  let view = { latDeg: 44.9, lonDeg: -93.265, headingDeg: 10, pitchDeg: -20, zoomMeters: 2500 };
  let rendered = false;
  const captureCalls: { maxEdge: number; rerender: boolean }[] = [];
  const runtime = {
    status: {
      mode: "raster-basemap",
      rasterBaseMap: { id: "demo", label: "Demo", url: `https://tiles.test/{z}/{x}/{y}.png?key=${KEY}` },
      displayedRasterBaseMap: { id: "demo", label: "Demo" },
      terrainSource: { id: "terrarium", label: "Terrarium" },
      lastError: `tile ${KEY}`,
    },
    renderer: { mode: "webgpu" },
    getViewState: () => view,
    setViewState: (partial: Partial<typeof view>) => { view = { ...view, ...partial }; },
    getTileMetrics: () => ({ visibleTiles: 7, activeTiles: 9 }),
    getOceanTiles: () => ({ sea: 2, land: 5 }),
    getMapImagery: () => ({ path: "atlas", requestedSource: "demo", displayedSource: "demo", atlas: { capacity: 8, freeSlots: 3, estimatedGpuBytes: 100 } }),
    requestRender: () => { rendered = true; },
    captureFrame: async (maxEdge: number, options?: { rerender?: boolean }) => {
      captureCalls.push({ maxEdge, rerender: options?.rerender === true });
      return { mime: "image/jpeg" as const, width: maxEdge, height: 12, dataUrl: "data:image/jpeg;base64,YQ==" };
    },
    engine: { getFps: () => 60 },
    wasRendered: () => rendered,
    captureCalls,
  };
  const diagnostics = {
    report: async () => `latDeg: 44.9\nkey ${KEY}`,
    trail: { steps: () => [{ ms: 4, text: `saw ${KEY}` }] },
  };
  (globalThis as { __fossEarthAgentHost?: unknown }).__fossEarthAgentHost = { settings, runtime, diagnostics };
  return { settings, runtime, diagnostics };
}

afterEach(() => {
  resetAgentConsoleTap();
  delete (globalThis as { __fossEarthAgentHost?: unknown }).__fossEarthAgentHost;
});

it("keeps camera coordinates, hides keys, and counts sea and land", async () => {
  publish();
  const state = await handleAgentCall("state", {}) as { camera: { latDeg: number; zoomMeters: number }; ocean: { sea: number; land: number; setting: string }; lastError: string };
  expect(state.camera.latDeg).toBe(44.9);
  expect(state.camera.zoomMeters).toBe(2500);
  expect(state.camera).not.toHaveProperty("altitudeMeters");
  expect(state.ocean).toEqual({ setting: "surface", sea: 2, land: 5 });
  const text = JSON.stringify(state);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain("tiles.test");
  expect(state.lastError).toContain("[redacted]");
  const listed = await handleAgentCall("settings", {}) as { settings: { id: string; sensitive?: boolean; value?: string }[] };
  const secret = listed.settings.find(row => row.id === "map.source.googleKey");
  expect(secret).toMatchObject({ sensitive: true, set: true });
  expect(secret).not.toHaveProperty("value");
  expect(JSON.stringify(listed)).not.toContain(KEY);
});

it("changes an ordinary setting and refuses a key", async () => {
  const { settings } = publish();
  await expect(handleAgentCall("set-setting", { id: "map.ocean", value: "off" })).resolves.toMatchObject({ id: "map.ocean", provenance: "user" });
  expect(settings.get("map.ocean")).toBe("off");
  await expect(handleAgentCall("set-setting", { id: "map.source.googleKey", value: "next-key" })).rejects.toThrow(/sensitive/);
  expect(settings.get("map.source.googleKey")).toBe(KEY);
  const moved = await handleAgentCall("set-view", { latDeg: 10, zoomMeters: 800 }) as { camera: { latDeg: number; zoomMeters: number } };
  expect(moved.camera).toMatchObject({ latDeg: 10, zoomMeters: 800 });
  await expect(handleAgentCall("set-view", { zoomMeters: 0 })).rejects.toThrow(/greater than 0/);
});

it("redacts diagnostics text and passes rerender opt-in to screenshot", async () => {
  const { runtime } = publish();
  const report = await handleAgentCall("diagnostics", {}) as { text: string };
  console.warn(`warn ${KEY}`);
  expect(report.text).not.toContain(KEY);
  expect(report.text).not.toContain("44.9");
  const logs = await handleAgentCall("logs", { level: "warning" }) as { console: { text: string }[] };
  expect(logs.console.some(line => line.text.includes("[redacted]"))).toBe(true);
  expect(JSON.stringify(logs)).not.toContain(KEY);
  await expect(handleAgentCall("screenshot", { maxEdge: 320 })).resolves.toMatchObject({ width: 320, mime: "image/jpeg" });
  await expect(handleAgentCall("screenshot", { maxEdge: 400, rerender: true })).resolves.toMatchObject({ width: 400, mime: "image/jpeg" });
  expect(runtime.captureCalls).toEqual([
    { maxEdge: 320, rerender: false },
    { maxEdge: 400, rerender: true },
  ]);
});

it("returns the cached displayed frame without rendering by default and errors if none is cached", async () => {
  const { settings, runtime, diagnostics } = publish();
  const runtimeWithoutHook = { ...runtime, captureFrame: undefined };
  let requestedRender = false;
  runtimeWithoutHook.requestRender = () => { requestedRender = true; };

  const cachedApp: ExposedAgentApp = {
    settings,
    runtime: runtimeWithoutHook,
    diagnostics,
    lastFrame: {
      capture: maxEdge => ({ mime: "image/jpeg", width: maxEdge, height: Math.round(maxEdge / 2), dataUrl: "data:image/jpeg;base64,Y2FjaGVk" }),
    },
  };
  await expect(handleAgentCall("screenshot", { maxEdge: 500 }, cachedApp)).resolves.toMatchObject({
    mime: "image/jpeg",
    width: 500,
    height: 250,
    dataUrl: "data:image/jpeg;base64,Y2FjaGVk",
  });
  expect(requestedRender).toBe(false);

  const emptyApp: ExposedAgentApp = {
    settings,
    runtime: runtimeWithoutHook,
    diagnostics,
    lastFrame: { capture: () => null },
  };
  await expect(handleAgentCall("screenshot", { maxEdge: 500 }, emptyApp)).rejects.toThrow(/--rerender/);
  expect(requestedRender).toBe(false);
});

it("dispatches camera recorder RPC methods (record-status, record-load, record-play, record-step, record-stop)", async () => {
  const { settings, runtime, diagnostics } = publish();
  const baseStatus = {
    activity: "idle" as const,
    hasTrack: false,
    sampleCount: 0,
    durationMs: 0,
    playbackTimeMs: 0,
    playbackSampleIndex: 0,
    renderedFrames: 0,
    capturedFrames: 0,
    error: null,
  };
  let status = { ...baseStatus };
  const calls: string[] = [];
  const recorderApp: ExposedAgentApp = {
    settings,
    runtime,
    diagnostics,
    recorder: {
      async status() { calls.push("status"); return status; },
      async load(_input, opts) {
        calls.push(`load:${String(opts?.restoreSkyTime)}`);
        status = { ...status, hasTrack: true, sampleCount: 3, durationMs: 200 };
        return status;
      },
      async play(opts) {
        calls.push(`play:${String(opts?.mode)}`);
        status = { ...status, activity: "playing" };
        return status;
      },
      async step(opts) {
        calls.push(`step:${String(opts.sampleIndex ?? opts.timeMs ?? opts.delta)}`);
        status = { ...status, playbackSampleIndex: opts.sampleIndex ?? 1 };
        return { sample: { i: status.playbackSampleIndex, tMs: 100 }, status };
      },
      async stop() {
        calls.push("stop");
        status = { ...status, activity: "idle" };
        return status;
      },
    },
  };

  await expect(handleAgentCall("record-status", {}, recorderApp)).resolves.toMatchObject({ activity: "idle", hasTrack: false });
  await expect(handleAgentCall("record-load", {}, recorderApp)).rejects.toThrow(/track payload/i);
  await expect(handleAgentCall("record-load", { track: { schema: "foss-earth.camera-track" }, restoreSkyTime: true }, recorderApp))
    .resolves.toMatchObject({ hasTrack: true, sampleCount: 3 });
  await expect(handleAgentCall("record-play", { mode: "fixed-dt", fixedDtMs: 50 }, recorderApp))
    .resolves.toMatchObject({ activity: "playing" });
  await expect(handleAgentCall("record-step", { sampleIndex: 2 }, recorderApp))
    .resolves.toMatchObject({ sample: { i: 2 }, status: { playbackSampleIndex: 2 } });
  await expect(handleAgentCall("record-stop", {}, recorderApp))
    .resolves.toMatchObject({ activity: "idle" });
  expect(calls).toEqual(["status", "load:true", "play:fixed-dt", "step:2", "stop"]);
});
