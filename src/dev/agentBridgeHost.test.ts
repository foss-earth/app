// @vitest-environment jsdom

import { afterEach, expect, it } from "vitest";
import { createSettingsRegistry, type ParameterSpec } from "@g-ai/3d-ui/settings";
import { handleAgentCall, resetAgentConsoleTap } from "./agentBridgeHost.ts";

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
    captureFrame: async (maxEdge: number) => ({ mime: "image/jpeg" as const, width: maxEdge, height: 12, dataUrl: "data:image/jpeg;base64,YQ==" }),
    engine: { getFps: () => 60 },
    wasRendered: () => rendered,
  };
  const diagnostics = {
    report: async () => `latDeg: 44.9\nkey ${KEY}`,
    trail: { steps: () => [{ ms: 4, text: `saw ${KEY}` }] },
  };
  (globalThis as { __fossEarthAgentHost?: unknown }).__fossEarthAgentHost = { settings, runtime, diagnostics };
  return { settings, runtime };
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

it("redacts diagnostics text and uses the capture hook for a frame", async () => {
  const { runtime } = publish();
  const report = await handleAgentCall("diagnostics", {}) as { text: string };
  console.warn(`warn ${KEY}`);
  expect(report.text).not.toContain(KEY);
  expect(report.text).not.toContain("44.9");
  const logs = await handleAgentCall("logs", { level: "warning" }) as { console: { text: string }[] };
  expect(logs.console.some(line => line.text.includes("[redacted]"))).toBe(true);
  expect(JSON.stringify(logs)).not.toContain(KEY);
  await expect(handleAgentCall("screenshot", { maxEdge: 320 })).resolves.toMatchObject({ width: 320, mime: "image/jpeg" });
  expect(runtime.captureFrame).toBeTypeOf("function");
});
