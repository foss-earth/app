// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { NullEngine, Scene } from "@babylonjs/core";
import { fakeBrowser } from "./testFixtures/fakeBrowser";
import { createSessionTrail, issueReportAttachment, splitIssueReport } from "@g-ai/tabs-ui/diagnostics";
import type { GameLog, GameLogEntry } from "@g-ai/tabs-ui/browser";
import type { SceneControllerState } from "@foss-earth/scenes/browser";
import { FOSS_EARTH_PARAMETERS } from "../settings/catalogue";
import { createSettingsRegistry } from "../settings/registry";
import { reportSecrets, startAppDiagnostics, TRAIL_KEPT, type DiagnosedRuntime } from "./appDiagnostics";

/** A log that keeps what was printed, newest last, each line as it now reads. */
function fakeLog() {
  const lines: GameLogEntry[] = [];
  const log: GameLog = {
    element: document.createElement("div"),
    print(entry) {
      const at = lines.push(entry) - 1;
      return { update: next => { lines[at] = next; }, focusAction: () => {}, remove: () => {} };
    },
    setBusy: () => {}, setOpen: () => {}, isOpen: () => false, minimize: () => {}, isMinimized: () => false, destroy: () => {},
  };
  return { log, lines };
}

function fakeTarget() {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  return {
    addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)); },
    removeEventListener: (type: string, listener: (event: Event) => void) => { listeners.get(type)?.delete(listener); },
    fire: (type: string, detail: object = {}) => { for (const listener of [...(listeners.get(type) ?? [])]) listener(detail as Event); },
  };
}

const activeDiagnostics = new Set<ReturnType<typeof startAppDiagnostics>>();
afterEach(() => { for (const diagnostics of activeDiagnostics) diagnostics.destroy(); activeDiagnostics.clear(); });

function start(browser = fakeBrowser(), name = "a") {
  const settings = createSettingsRegistry({ storage: null });
  settings.register(FOSS_EARTH_PARAMETERS);
  const { log, lines } = fakeLog();
  const page = fakeTarget();
  const written: string[] = [];
  const fakeConsole = { warn: (...values: unknown[]) => { written.push(values.join(" ")); }, error: (...values: unknown[]) => { written.push(values.join(" ")); } };
  const environment = browser.page(name);
  const diagnostics = startAppDiagnostics({
    log, settings, identity: { build: "2026-10-04T15:00:00.000Z", source: "1a2b3c4d", fossEarth: "9f8e7d6c5b4a", bundle: "twinCities-C9TYTT-e.js" },
    trailEnvironment: environment, page: page as unknown as Window, console: fakeConsole,
  });
  activeDiagnostics.add(diagnostics);
  const texts = (): string[] => diagnostics.trail.steps().map(step => `${step.text}${step.count ? ` ×${step.count}` : ""}`);
  /** The log's lines after the first, which says which version of the app this is. */
  const said = (): GameLogEntry[] => lines.slice(1);
  return { diagnostics, settings, lines, said, page, fakeConsole, written, environment, browser, texts };
}

/** What the app says of itself as it opens, and what its trail's record says in full. */
const WHO = "App built 2026-10-04 15:00 UTC from 1a2b3c4 with FOSS Earth 9f8e7d6";
const WHO_IN_FULL = "App built 2026-10-04T15:00:00.000Z from 1a2b3c4d with FOSS Earth 9f8e7d6c5b4a, bundle twinCities-C9TYTT-e.js";

function fakeRuntime(over: Partial<DiagnosedRuntime["renderer"]> = {}) {
  const lost = new Set<() => void>();
  const restored = new Set<() => void>();
  const runtime: DiagnosedRuntime = {
    renderer: { requested: "auto", mode: "webgpu", engine: { getInfo: () => ({ vendor: "apple", renderer: "metal-3", version: "" }) }, ...over },
    onDeviceLost: listener => { lost.add(listener); return () => lost.delete(listener); },
    onDeviceRestored: listener => { restored.add(listener); return () => restored.delete(listener); },
  };
  return { runtime, lose: () => lost.forEach(listener => listener()), restore: () => restored.forEach(listener => listener()) };
}

const sceneState = (active: string | null, revision = "r1"): SceneControllerState => ({
  loading: null, errors: [],
  status: { sceneId: "tour", revision, entries: [{}, {}, {}], active, phase: active ? "immersive" : "overview", warnings: [], lastError: null } as unknown as SceneControllerState["status"],
});

describe("the app's diagnostics", () => {
  it("includes full native GPU errors and frame health, persists their cause, and detaches on runtime replacement", async () => {
    const engine = new NullEngine(); const scene = new Scene(engine);
    const device = new EventTarget(); Object.assign(engine, { _device: device });
    const { diagnostics, environment, said } = start();
    try {
      diagnostics.attachRuntime({ ...fakeRuntime().runtime, renderer: { requested: "auto", mode: "webgpu", engine }, scene, isRendering: () => false });
      const message = "Validation Error Caused by: ".repeat(20) + "Buffer engine-exhaust-scene-light is destroyed";
      device.dispatchEvent(Object.assign(new Event("uncapturederror"), { error: { message } }));
      device.dispatchEvent(Object.assign(new Event("uncapturederror"), { error: { message } }));
      expect(said()).toEqual([{ tone: "error", text: expect.stringContaining("GPU error") }]);
      const report = await diagnostics.report();
      expect(report).toContain("Render health:");
      expect(report).toContain(message);
      expect(report).toContain('"schedulerActive":false');
      const chunks = diagnostics.trail.steps().filter(step => step.text.startsWith("GPU error "));
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.map(step => step.text.replace(/^GPU error \d+\/\d+: /, "")).join("")).toContain("Buffer engine-exhaust-scene-light is destroyed");
      device.dispatchEvent(Object.assign(new Event("uncapturederror"), { error: { message: "x".repeat(230) + " https://tiles.test/tile?token=private-gpu-token#private-fragment" } }));
      const persisted = diagnostics.trail.steps().map(step => step.text).join("\n");
      expect(persisted).not.toContain("private-gpu-token");
      expect(persisted).not.toContain("private-fragment");
      expect(said()).toHaveLength(2);
      expect(said()[1].text).not.toContain("private-gpu-token");
      environment.flush();
      diagnostics.attachRuntime(fakeRuntime().runtime);
      device.dispatchEvent(Object.assign(new Event("uncapturederror"), { error: { message: "stale device error" } }));
      expect(await diagnostics.report()).not.toContain("stale device error");
      expect(engine.onBeginFrameObservable.hasObservers()).toBe(false);
      diagnostics.destroy();
      expect(() => diagnostics.attachRuntime({ ...fakeRuntime().runtime, renderer: { requested: "auto", mode: "webgpu", engine }, scene })).toThrow("disposed");
      expect(engine.onBeginFrameObservable.hasObservers()).toBe(false);
    } finally { diagnostics.destroy(); scene.dispose(); engine.dispose(); }
  });
  it("reports a shader that failed to compile in its own file and in the activity trail, with secrets removed", async () => {
    const engine = new NullEngine(); const scene = new Scene(engine);
    class ShaderDevice extends EventTarget {
      createShaderModule(descriptor: { code: string }) {
        return { getCompilationInfo: () => Promise.resolve({ messages: descriptor.code.includes("broken")
          ? [{ type: "error", message: "unknown identifier 'broken' (see https://tiles.test/x?token=private-shader-token)", lineNum: 2, linePos: 3 }] : [] }) };
      }
    }
    const device = new ShaderDevice(); Object.assign(engine, { _device: device });
    const { diagnostics, said } = start();
    try {
      diagnostics.attachRuntime({ ...fakeRuntime().runtime, renderer: { requested: "auto", mode: "webgpu", engine }, scene, isRendering: () => false });
      device.createShaderModule({ code: "fn main() {}" });
      device.createShaderModule({ code: "fn main() {\n  broken;\n}" });
      await new Promise(resolve => setTimeout(resolve, 0));
      const report = await diagnostics.report();
      expect(report).toContain("Shader compilation: 1 of 2 shader modules failed to compile");
      // The bug report redacts the attachment before its viewer and zip; the reader opens this as its own
      // file, after the GPU line, without cutting its source into other files.
      const attachment = issueReportAttachment(undefined, { title: "frozen", description: "", report, filename: "report.zip" });
      expect(attachment).not.toContain("private-shader-token");
      const bundle = splitIssueReport(attachment);
      const file = bundle.files.find(entry => entry.name === "shader-compilation.txt");
      expect(file?.text.split("\n")[0]).toMatch(/^Shader compilation: 1 of 2 shader modules failed to compile/);
      expect(file?.text).toContain("unknown identifier 'broken'");
      expect(file?.text).toContain("  broken;");
      // A heading-like line inside it would have split off a file named for that heading.
      expect(bundle.files.map(entry => entry.name).filter(name => /^(?:full-source|created-from|around|used-by|compiler|failure-\d|first-lines)/.test(name))).toEqual([]);
      const steps = diagnostics.trail.steps().map(step => step.text);
      expect(steps.some(text => text.startsWith("Shader failure 1/") && text.includes("unknown identifier 'broken'"))).toBe(true);
      expect(steps.join("\n")).not.toContain("private-shader-token");
      expect(said()).toEqual([{ tone: "error", text: expect.stringContaining("failed to compile") }]);
      expect(said()[0].text).not.toContain("private-shader-token");
    } finally { diagnostics.destroy(); scene.dispose(); engine.dispose(); }
  });
  it("records effective setting changes once, leaving secrets and location values out of activity", () => {
    const { diagnostics, settings, texts } = start();
    settings.register([{ id: "test.latitude", label: "Latitude", description: "Test position", kind: "number", unit: "deg", default: 0, defaultReason: "Test", home: { tab: "test", section: "test", level: "main" }, appliesLive: true, source: "test", bounds: () => ({ min: -90, max: 90 }) }]);
    expect(texts()).not.toContain("Setting test.latitude: location changed (value omitted)");
    settings.set("scene.panorama.previewSheets", false);
    settings.set("scene.panorama.previewSheets", false);
    settings.set("map.source.googleKey", "secret-key-for-report");
    settings.set("test.latitude", 44.97);
    expect(texts().filter(text => text.includes("Setting scene.panorama.previewSheets"))).toEqual(["Setting scene.panorama.previewSheets: off"]);
    expect(texts()).toContain("Setting map.source.googleKey: set");
    expect(texts()).toContain("Setting test.latitude: location changed (value omitted)");
    expect(texts().join("\n")).not.toContain("secret-key-for-report");
    expect(texts().join("\n")).not.toContain("44.97");
    diagnostics.destroy();
    settings.set("scene.panorama.previewSheets", true);
    expect(texts().filter(text => text.includes("Setting scene.panorama.previewSheets"))).toHaveLength(1);
  });

  it("includes effective defaults, build components, browser details and renderer caps for publication", async () => {
    const { diagnostics, settings, browser } = start();
    settings.register([{ id: "test.longitude", label: "Longitude", description: "Test position", kind: "number", unit: "deg", default: -93, defaultReason: "Test", home: { tab: "test", section: "test", level: "main" }, appliesLive: true, source: "test", bounds: () => ({ min: -180, max: 180 }) }]);
    const script = document.createElement("script");
    script.id = "foss-earth-built-from";
    script.type = "application/json";
    script.textContent = JSON.stringify({ built: "now", app: { name: "tour", version: "1", commit: "app-commit", parts: [{ name: "foss-earth", commit: "globe-commit", parts: [{ name: "@babylonjs/core", version: "8.21.1" }, { name: "malformed", parts: {} }, null] }] } });
    document.body.append(script);
    const fixture = fakeRuntime({ engine: { getInfo: () => ({ vendor: "test", renderer: "GPU", version: "driver" }), getCaps: () => ({ maxTextureSize: 4096, textureFloatRender: false }) } });
    diagnostics.attachRuntime(fixture.runtime);
    const asked = diagnostics.report({ allSettings: true });
    await browser.settle();
    const report = await asked;
    script.remove();
    expect(report).toContain("Settings (all effective values):");
    expect(report).toContain("scene.panorama.previewSheets = on");
    expect(report).toContain("test.longitude = omitted from public reports");
    expect(report).toContain("Browser platform:");
    expect(report).toContain("Graphics capability textureFloatRender: false");
    expect(report).toContain("@babylonjs/core 8.21.1");
    expect(report).toContain("foss-earth version unknown; commit globe-commit");
    diagnostics.destroy();
  });

  it("collects known secrets from every settings layer for the publication filter", () => {
    const { diagnostics, settings } = start();
    settings.set("map.source.googleKey", "saved-secret");
    expect(reportSecrets(settings)).toContain("saved-secret");
    expect(reportSecrets(settings)).not.toContain("");
    diagnostics.destroy();
  });
  it("says which version of the app runs as it opens, in the log and the trail", () => {
    const { lines, texts } = start();
    expect(lines).toEqual([{ text: `${WHO}.` }]);
    expect(texts()).toEqual(["Opened http://localhost:3000/", `› ${WHO}.`]);
  });

  it("makes a step of the page, the renderer, each log line and the end of a download, not of its progress", () => {
    const { diagnostics, said, texts } = start();
    diagnostics.attachRuntime(fakeRuntime().runtime);
    const line = diagnostics.log.print({ text: "Loading the tour", tone: "progress", progress: 0.1 });
    line.update({ text: "Loading the tour: 30 of 60", tone: "progress", progress: 0.5 });
    line.update({ text: "The tour: 60 of 60 panorama previews", tone: "success" });
    diagnostics.log.print({ text: "Google 3D tiles could not be loaded", tone: "warning" });
    expect(texts()).toEqual([
      "Opened http://localhost:3000/",
      `› ${WHO}.`,
      "Renderer webgpu (asked for auto); apple, metal-3",
      "› Loading the tour",
      "✓ The tour: 60 of 60 panorama previews",
      "! Google 3D tiles could not be loaded",
    ]);
    // The log shows what it was given.
    expect(said().map(entry => entry.text)).toEqual(["The tour: 60 of 60 panorama previews", "Google 3D tiles could not be loaded"]);
  });

  it("prints an error nothing handled once, counts it when it comes again, and keeps console warnings out of the log", () => {
    const { diagnostics, said, page, fakeConsole, written, texts } = start();
    for (let turn = 0; turn < 5; turn++) page.fire("error", { message: "Uncaught TypeError: x is not a function", filename: "https://tour.test/assets/app-1a2b3c4d.js", lineno: 1, colno: 2, error: new TypeError("x is not a function") });
    expect(said()).toEqual([{ text: "The app met an error it did not handle, 4 times: TypeError: x is not a function (app-1a2b3c4d.js:1:2). Settings → Diagnostics has a report to copy.", tone: "error" }]);
    fakeConsole.warn("WebGPU uncaptured error (1): shader refused");
    expect(written).toEqual(["WebGPU uncaptured error (1): shader refused"]);
    expect(said()).toHaveLength(1);
    expect(texts().slice(2)).toEqual(["Unhandled error: TypeError: x is not a function at app-1a2b3c4d.js:1:2 ×5", "console.warn: WebGPU uncaptured error (1): shader refused"]);
    diagnostics.destroy();
    fakeConsole.warn("after");
    expect(texts()).toHaveLength(4);
  });

  it("surfaces frame failures once in the log and keeps private URLs out of the message", () => {
    const { diagnostics, said, written } = start();
    const failure = new Error("Could not draw https://example.test/path?token=private-frame-token");
    diagnostics.frameFailed(failure);
    diagnostics.frameFailed(failure);
    expect(written).toHaveLength(2);
    expect(said()).toEqual([{ tone: "error", text: expect.stringContaining("Could not draw") }]);
    expect(said()[0].text).not.toContain("private-frame-token");
    diagnostics.frameFailed(new Error("Context unavailable"));
    expect(said()).toHaveLength(2);
    diagnostics.destroy();
    diagnostics.frameFailed(new Error("Retirement error"));
    expect(said()).toHaveLength(2);
  });

  it("says in the log when the GPU's device is lost and when it is back", () => {
    const { diagnostics, said } = start();
    const gpu = fakeRuntime({ requested: "webgpu", mode: "webgl2", fallbackReason: "WebGPU is not available" });
    diagnostics.attachRuntime(gpu.runtime);
    expect(diagnostics.trail.steps().at(-1)?.text).toBe("Renderer webgl2 (asked for webgpu); fell back: WebGPU is not available; apple, metal-3");
    gpu.lose();
    gpu.restore();
    expect(said().map(entry => [entry.tone, entry.text.split(":")[0].split(".")[0]])).toEqual([["error", "The GPU stopped drawing for this page"], ["success", "The GPU is drawing for this page again"]]);
  });

  it("makes a step of the scene, of each 360 image entered and of coming back to the map", () => {
    const { diagnostics, texts } = start();
    diagnostics.sceneChanged({ loading: "https://tour.test/scene.json", errors: [], status: null });
    diagnostics.sceneChanged(sceneState(null));
    diagnostics.sceneChanged(sceneState(null));
    diagnostics.sceneChanged(sceneState("northrop-mall"));
    diagnostics.sceneChanged(sceneState("northrop-mall"));
    diagnostics.sceneChanged(sceneState(null));
    expect(texts().slice(2)).toEqual(["Scene tour, revision r1: 3 360 images", "Inside the 360 image northrop-mall", "Back on the map"]);
  });

  it("keeps where the visit is in its record, for the visit after a page that stops", () => {
    const { diagnostics, browser, environment } = start();
    diagnostics.sceneChanged(sceneState("northrop-mall"));
    environment.flush();
    expect(JSON.parse([...browser.items.values()][0])).toMatchObject({ state: "scene tour, revision r1, inside the 360 image northrop-mall" });
    diagnostics.sceneChanged(sceneState(null));
    environment.flush();
    expect(JSON.parse([...browser.items.values()][0])).toMatchObject({ state: "scene tour, revision r1, on the map" });
  });

  it("marks the trail hidden and closed as the page says, so the next visit can tell how this one ended", () => {
    const { page, browser, environment } = start();
    environment.flush();
    const record = () => JSON.parse([...browser.items.values()][0]) as { closed: boolean; hidden: boolean; app: string };
    expect(record()).toMatchObject({ closed: false, hidden: false, app: `${WHO_IN_FULL}, renderer not started.` });
    page.fire("pagehide");
    expect(record().closed).toBe(true);
    page.fire("pageshow", { persisted: true });
    expect(record().closed).toBe(false);
  });

  it("warns in the log when the visit before stopped while shown, and not when it was closed or hidden", async () => {
    for (const [end, warned] of [["unexpected", true], ["closed", false], ["hidden", false]] as const) {
      const browser = fakeBrowser();
      const before = browser.page("before");
      const trail = createSessionTrail({ app: () => "Build b.", kept: () => true, limit: () => 10, environment: before });
      before.elapsedMs = 42_000;
      trail.step("Inside the 360 image northrop-mall");
      trail.setState("scene tour, revision r1, inside the 360 image northrop-mall");
      before.flush();
      if (end === "closed") trail.setClosed(true);
      if (end === "hidden") trail.setHidden(true);
      before.close();
      const { diagnostics, said } = start(browser, "after");
      await browser.settle();
      expect((await diagnostics.previous())?.ended).toBe(end);
      expect(said().map(entry => entry.text)).toEqual(warned
        ? ["The last visit stopped without being closed, 42 s after it opened or later; it was at: scene tour, revision r1, inside the 360 image northrop-mall; its last step: Inside the 360 image northrop-mall. Settings → Diagnostics has a report to copy."]
        : []);
    }
  });

  it("removes the trail from the device when keeping it is turned off", () => {
    const { settings, browser, environment } = start();
    environment.flush();
    expect(browser.items.size).toBe(1);
    settings.set(TRAIL_KEPT, false);
    expect(browser.items.size).toBe(0);
  });

  it("records a retired map source in the activity trail and the bug report", async () => {
    const { diagnostics, browser } = start();
    const statusListeners = new Set<(status: NonNullable<DiagnosedRuntime["status"]>) => void>();
    const runtime: DiagnosedRuntime = {
      ...fakeRuntime().runtime,
      status: { retiredSource: null },
      subscribeStatus: (listener) => {
        statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
    };
    diagnostics.attachRuntime(runtime);

    const retired = {
      kind: "basemap" as const,
      sourceId: "usgs-imagery-topo",
      sourceLabel: "USGS Imagery Topo",
      sourceVersion: "1",
      host: "basemap.nationalmap.gov",
      sentinelUrl: "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryTopo/MapServer?f=json&token=secret-tok",
      observedStatus: 404,
      observedReason: "HTTP 404 (Service USGSImageryTopo/MapServer not found)",
      detectedAt: "2026-12-06T00:00:00.000Z",
      replacementId: "usgs-imagery",
      replacementLabel: "USGS Imagery",
    };
    for (const listener of statusListeners) listener({ retiredSource: retired });

    const trailText = diagnostics.trail.steps().map((step) => step.text).join("\n");
    expect(trailText).toContain("Retired basemap source USGS Imagery Topo (usgs-imagery-topo v1)");
    expect(trailText).toContain("HTTP 404 (Service USGSImageryTopo/MapServer not found) on basemap.nationalmap.gov");

    const asked = diagnostics.report();
    await browser.settle();
    const report = await asked;
    expect(report).toContain("Retired map sources: basemap USGS Imagery Topo (usgs-imagery-topo v1) on basemap.nationalmap.gov");
    expect(report).toContain("HTTP 404 (Service USGSImageryTopo/MapServer not found)");
    expect(report).toContain("replacement: usgs-imagery");
    expect(report).not.toContain("secret-tok");
  });

  it("reports the settings that are not at their defaults, a key only as set, and what the host adds", async () => {
    const { diagnostics, settings, browser } = start();
    settings.set("scene.panorama.previewSheets", false);
    settings.set("map.source.googleKey", "AIzaSecret");
    diagnostics.attachRuntime(fakeRuntime().runtime);
    diagnostics.sceneChanged(sceneState("northrop-mall"));
    diagnostics.addState(() => "App files: 63 files (1.7 MB) of the app kept on this device.");
    diagnostics.addState(() => { throw new Error("unreadable"); });
    const asked = diagnostics.report();
    await browser.settle();
    const report = await asked;
    expect(report).toContain("Renderer: webgpu (asked for auto)");
    expect(report).toContain("GPU: apple, metal-3");
    expect(report).toContain("Scene: tour, revision r1, 3 360 images, immersive, inside northrop-mall; 0 warnings");
    expect(report).toContain("App files: 63 files (1.7 MB) of the app kept on this device.");
    expect(report).toContain("  scene.panorama.previewSheets = off (saved on this device; default on)");
    expect(report).toContain("  map.source.googleKey = set (saved on this device; default not set)");
    expect(report).not.toContain("AIzaSecret");
    expect(report).toContain("Inside the 360 image northrop-mall");
    expect(report).toContain("The visit before: no trail of one on this device.");
  });
});
