// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import type { GlobeViewState, NavigationSnapshot } from "@foss-earth/engine";
import { createSettingsRegistry, type ParameterSpec } from "@g-ai/tabs-ui/settings";
import { createRecorderController, type RecorderAppPorts } from "./controller";
import { CAMERA_TRACK_SCHEMA, CAMERA_TRACK_VERSION, type CameraTrack } from "./track";

function paramSpec(partial: Pick<ParameterSpec, "id" | "kind" | "default"> & Partial<ParameterSpec>): ParameterSpec {
  return {
    label: partial.id,
    description: partial.id,
    unit: "none",
    defaultReason: "Test.",
    home: { tab: "sky", section: "time", level: "main" },
    appliesLive: true,
    source: "src/record/controller.test.ts",
    ...partial,
  };
}

function createHarness() {
  const settings = createSettingsRegistry({ storage: null });
  settings.register([
    paramSpec({
      id: "sky.time.mode",
      kind: "choice",
      default: "now",
      choices: [{ id: "now", label: "Now" }, { id: "fixed", label: "Fixed" }],
    }),
    paramSpec({ id: "sky.time.date", kind: "text", default: "2026-06-15" }),
    paramSpec({ id: "sky.time.utcHours", kind: "number", default: 12, min: 0, max: 24 }),
    paramSpec({
      id: "sky.model",
      kind: "choice",
      default: "physical",
      choices: [{ id: "physical", label: "Physical" }, { id: "classic", label: "Classic" }],
    }),
    paramSpec({ id: "map.source.googleKey", kind: "text", default: "AIzaSyA1234567890123456789012", sensitive: true }),
  ]);

  let now = 1000;
  let streaming = false;
  let currentView: GlobeViewState = {
    latDeg: 44.977,
    lonDeg: -93.265,
    headingDeg: 10,
    pitchDeg: 45,
    zoomMeters: 2500,
  };
  let currentNav: NavigationSnapshot = {
    version: 1,
    view: { ...currentView },
    camera: {
      center: { x: -250000, y: -4500000, z: 4480000 },
      yaw: 0.2,
      pitch: 0.78,
      radius: 2500,
      fov: 0.8,
    },
  };

  const afterRenderListeners = new Set<() => void>();
  const endFrameListeners = new Set<() => void>();
  const restoredSnapshots: NavigationSnapshot[] = [];
  const requestRender = vi.fn();
  const storageMap = new Map<string, string>();

  const ports: RecorderAppPorts = {
    window,
    settings,
    appBuild: "test-build",
    rendererMode: () => "webgpu",
    getCanvas: () => null,
    getFps: () => 60,
    isStreamingTiles: () => streaming,
    captureCamera: () => ({
      version: 1,
      view: { ...currentView },
      camera: {
        ...currentNav.camera,
        center: { ...currentNav.camera.center },
      },
    }),
    restoreCamera: (snap) => {
      restoredSnapshots.push(snap);
      currentNav = snap;
      currentView = { ...snap.view };
      return true;
    },
    getViewState: () => ({ ...currentView }),
    setViewState: (partial) => {
      currentView = { ...currentView, ...partial };
    },
    requestRender,
    getSkyEnvironment: () => ({
      ev100: 13.2,
      meteredEv100: 13.0,
      adaptedEv100: 13.1,
      exposureHeld: null,
      whiteLuminance: 4200,
      exposure: { evBase: 12.8, evDisplay: 13.1, evTarget: 13.2, activeShare: 0.85, settled: true },
      illumination: { utcMs: Date.UTC(2026, 5, 15, 18, 30, 0), sunElevationDeg: 52.4, sunAzimuthDeg: 210.1 },
    }),
    subscribeAfterRender(listener) {
      afterRenderListeners.add(listener);
      return () => { afterRenderListeners.delete(listener); };
    },
    subscribeEndFrame(listener) {
      endFrameListeners.add(listener);
      return () => { endFrameListeners.delete(listener); };
    },
    nowMs: () => now,
    storage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => { storageMap.set(k, v); },
    },
  };

  const advanceTime = (ms: number): void => { now += ms; };
  const emitFrame = (): void => {
    for (const listener of [...afterRenderListeners]) listener();
    for (const listener of [...endFrameListeners]) listener();
  };
  const setCamera = (view: Partial<GlobeViewState>, radius?: number): void => {
    currentView = { ...currentView, ...view };
    currentNav = {
      version: 1,
      view: { ...currentView },
      camera: {
        ...currentNav.camera,
        radius: radius ?? currentView.zoomMeters,
      },
    };
  };
  const setStreaming = (value: boolean): void => { streaming = value; };

  return {
    ports,
    settings,
    storageMap,
    afterRenderListeners,
    endFrameListeners,
    restoredSnapshots,
    requestRender,
    advanceTime,
    emitFrame,
    setCamera,
    setStreaming,
  };
}

function sampleTrack(): CameraTrack {
  return {
    schema: CAMERA_TRACK_SCHEMA,
    version: CAMERA_TRACK_VERSION,
    metadata: {
      recordedAtIso: "2026-06-15T18:30:00.000Z",
      skyTime: { mode: "fixed", date: "2025-12-21", utcHours: 6.5, utcMs: Date.UTC(2025, 11, 21, 6, 30) },
      settingsSnapshot: {
        "sky.model": "classic",
        "map.source.googleKey": "AIzaSyA1234567890123456789012",
      },
      durationMs: 100,
      sampleCount: 3,
    },
    samples: [
      {
        i: 0, tMs: 0, dtMs: 0, renderFrame: 0,
        camera: { center: [100, 0, 0], yaw: 0, pitch: 0.3, radius: 1000, fov: 0.8 },
        view: { latDeg: 10, lonDeg: 179, headingDeg: 350, pitchDeg: 30, zoomMeters: 1000 },
      },
      {
        i: 1, tMs: 50, dtMs: 50, renderFrame: 1,
        camera: { center: [200, 0, 0], yaw: 0.5, pitch: 0.4, radius: 2000, fov: 0.8 },
        view: { latDeg: 15, lonDeg: 180, headingDeg: 0, pitchDeg: 40, zoomMeters: 2000 },
      },
      {
        i: 2, tMs: 100, dtMs: 50, renderFrame: 2,
        camera: { center: [300, 0, 0], yaw: 1.0, pitch: 0.5, radius: 4000, fov: 0.8 },
        view: { latDeg: 20, lonDeg: -179, headingDeg: 10, pitchDeg: 50, zoomMeters: 4000 },
      },
    ],
  };
}

describe("createRecorderController", () => {
  it("reports a clear error if visual frame capture is requested without a ready canvas", async () => {
    const h = createHarness();
    const controller = createRecorderController(h.ports);
    controller.setCaptureConfig({ mode: "frames" });
    expect(await controller.startRecording()).toBe(false);
    expect(controller.snapshot().error).toMatch(/canvas/i);
    expect(h.afterRenderListeners.size).toBe(0);
    controller.dispose();
  });

  it("attaches zero render observers while idle and records, pauses, resumes, and stops cleanly", async () => {
    const h = createHarness();
    const controller = createRecorderController(h.ports);
    controller.setCaptureConfig({ mode: "camera-only" });

    // Zero idle overhead before recording starts.
    expect(h.afterRenderListeners.size).toBe(0);
    expect(h.endFrameListeners.size).toBe(0);
    // Default HUD indicator preference is off (tab-only status).
    expect(controller.snapshot().showHudIndicator).toBe(false);

    expect(await controller.startRecording()).toBe(true);
    expect(controller.snapshot().activity).toBe("recording");
    expect(h.afterRenderListeners.size).toBe(1);
    expect(controller.snapshot().sampleCount).toBe(1); // initial pose at t=0

    // Frame with identical pose is deduplicated; moved pose records sample #2.
    h.emitFrame();
    expect(controller.snapshot().sampleCount).toBe(1);
    h.advanceTime(50);
    h.setCamera({ latDeg: 45.2, lonDeg: -93.1, headingDeg: 25 }, 3000);
    h.emitFrame();
    expect(controller.snapshot().sampleCount).toBe(2);

    // Pause for 5 seconds; frames during pause must be ignored.
    controller.pauseRecording();
    expect(controller.snapshot().activity).toBe("recording-paused");
    h.advanceTime(5000);
    h.setCamera({ latDeg: 46.0, lonDeg: -92.0 }, 3100);
    h.emitFrame();
    expect(controller.snapshot().sampleCount).toBe(2);

    // Resume and record one more frame at elapsed = 100 ms.
    controller.resumeRecording();
    h.advanceTime(50);
    h.setCamera({ latDeg: 45.5, lonDeg: -92.9, headingDeg: 40 }, 3500);
    h.emitFrame();
    expect(controller.snapshot().sampleCount).toBe(3);

    const track = await controller.stopRecording();
    expect(track).not.toBeNull();
    expect(track!.samples.length).toBeGreaterThanOrEqual(3);
    expect(track!.metadata.durationMs).toBeCloseTo(100, 3);
    expect(track!.samples[0]!.telemetry?.ev100).toBeCloseTo(13.2, 3);
    expect(track!.metadata.settingsSnapshot).toBeDefined();
    expect(track!.metadata.settingsSnapshot).not.toHaveProperty("map.source.googleKey");

    // Zero observers remain attached after stop.
    expect(h.afterRenderListeners.size).toBe(0);
    expect(h.endFrameListeners.size).toBe(0);

    // JSON & NDJSON export work after stopping.
    expect(controller.exportTrackJson()).toContain(CAMERA_TRACK_SCHEMA);
    expect(controller.exportTrackNdjson()!.trim().split("\n")).toHaveLength(track!.samples.length + 1);

    controller.dispose();
  });

  it("supports single-sample stepping, seeking, and restores sky time & opt-in settings during playback then reverts them on stop", async () => {
    const h = createHarness();
    const controller = createRecorderController(h.ports);
    controller.loadTrack(sampleTrack());

    // Step to sample 1
    const s1 = controller.stepSample(1);
    expect(s1?.view.latDeg).toBe(15);
    expect(h.restoredSnapshots).toHaveLength(1);
    expect(controller.snapshot().playbackSampleIndex).toBe(1);

    // Step forward by +1 -> sample 2
    const s2 = controller.stepBy(1);
    expect(s2?.view.latDeg).toBe(20);
    expect(controller.snapshot().playbackSampleIndex).toBe(2);

    // Seek to midpoint 25 ms (between sample 0 and 1)
    const mid = controller.seek(25);
    expect(mid?.view.latDeg).toBeCloseTo(12.5, 4);

    // Start fixed-dt playback with both restoreSkyTime and opt-in applySettingsSnapshot enabled.
    const started = await controller.startPlayback({
      mode: "fixed-dt",
      fixedDtMs: 50,
      restoreSkyTime: true,
      applySettingsSnapshot: true,
      waitForTiles: false,
    });
    expect(started).toBe(true);
    expect(h.settings.get("sky.time.mode")).toBe("fixed");
    expect(h.settings.get("sky.time.date")).toBe("2025-12-21");
    expect(h.settings.get("sky.model")).toBe("classic");

    // Pump rendered frames so fixed-dt advances 0 -> 50 -> 100 and completes.
    for (let i = 0; i < 6 && controller.snapshot().activity === "playing"; i++) {
      h.emitFrame();
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    expect(controller.snapshot().activity).toBe("idle");
    // Prior settings must be reverted after playback finishes!
    expect(h.settings.get("sky.time.mode")).toBe("now");
    expect(h.settings.get("sky.time.date")).toBe("2026-06-15");
    expect(h.settings.get("sky.model")).toBe("physical");
    // Zero observers remain attached.
    expect(h.afterRenderListeners.size).toBe(0);
    expect(h.endFrameListeners.size).toBe(0);

    controller.dispose();
  });

  it("persists the opt-in HUD indicator preference in storage (off by default)", () => {
    const h = createHarness();
    const c1 = createRecorderController(h.ports);
    expect(c1.snapshot().showHudIndicator).toBe(false);
    c1.setShowHudIndicator(true);
    expect(c1.snapshot().showHudIndicator).toBe(true);
    c1.dispose();

    const c2 = createRecorderController(h.ports);
    expect(c2.snapshot().showHudIndicator).toBe(true);
    c2.setShowHudIndicator(false);
    c2.dispose();

    const c3 = createRecorderController(h.ports);
    expect(c3.snapshot().showHudIndicator).toBe(false);
    c3.dispose();
  });
});
