// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { createRecorderController, type RecorderAppPorts } from "./controller";
import { createRecordPanel } from "./panel";
import { CAMERA_TRACK_SCHEMA, CAMERA_TRACK_VERSION, type CameraTrack } from "./track";

function createTestController() {
  const settings = createSettingsRegistry({ storage: null });
  const afterListeners = new Set<() => void>();
  const endListeners = new Set<() => void>();
  let now = 500;
  let lat = 10;
  let yaw = 0;
  const ports: RecorderAppPorts = {
    window,
    settings,
    appBuild: "test",
    rendererMode: () => "webgpu",
    getCanvas: () => null,
    getFps: () => 60,
    isStreamingTiles: () => false,
    captureCamera: () => ({
      version: 1,
      view: { latDeg: lat, lonDeg: 20, headingDeg: 0, pitchDeg: 45, zoomMeters: 1000 },
      camera: { center: { x: 1, y: 2, z: 3 }, yaw, pitch: 0.5, radius: 1000, fov: 0.8 },
    }),
    restoreCamera: () => true,
    getViewState: () => ({ latDeg: lat, lonDeg: 20, headingDeg: 0, pitchDeg: 45, zoomMeters: 1000 }),
    setViewState: vi.fn(),
    requestRender: vi.fn(),
    getSkyEnvironment: () => null,
    subscribeAfterRender(fn) {
      afterListeners.add(fn);
      return () => { afterListeners.delete(fn); };
    },
    subscribeEndFrame(fn) {
      endListeners.add(fn);
      return () => { endListeners.delete(fn); };
    },
    nowMs: () => now,
    storage: null,
  };
  const controller = createRecorderController(ports);
  return {
    controller,
    emitFrame(dtMs = 16.67, nextLat?: number) {
      now += dtMs;
      if (nextLat !== undefined) {
        lat = nextLat;
        yaw += 0.25;
      }
      for (const fn of [...afterListeners]) fn();
      for (const fn of [...endListeners]) fn();
    },
  };
}

const DEMO_TRACK: CameraTrack = {
  schema: CAMERA_TRACK_SCHEMA,
  version: CAMERA_TRACK_VERSION,
  metadata: { recordedAtIso: "2026-06-15T00:00:00.000Z", durationMs: 200, sampleCount: 2 },
  samples: [
    {
      i: 0, tMs: 0, dtMs: 0, renderFrame: 0,
      view: { latDeg: 0, lonDeg: 0, headingDeg: 0, pitchDeg: 45, zoomMeters: 1000 },
    },
    {
      i: 1, tMs: 200, dtMs: 200, renderFrame: 1,
      view: { latDeg: 10, lonDeg: 10, headingDeg: 90, pitchDeg: 30, zoomMeters: 2000 },
    },
  ],
};

describe("createRecordPanel", () => {
  it("renders Record, Playback, and Export sections with tab-only HUD status and Camera + Video default", () => {
    const { controller } = createTestController();
    const container = document.createElement("div");
    const panel = createRecordPanel(document, container, controller);

    expect(container.querySelector("[data-record-status]")?.textContent).toBe("Idle");
    const hudToggle = container.querySelector<HTMLInputElement>("[data-record-control=\"show-hud-indicator\"]")!;
    expect(hudToggle.checked).toBe(false);

    // Only Camera only, Camera + Frames (ZIP), and Camera + Video (MP4) are offered (default: video).
    const modeInputs = [...container.querySelectorAll<HTMLInputElement>("[data-record-control=\"capture-mode\"] input[type=\"radio\"]")];
    expect(modeInputs.map(input => input.value)).toEqual(["camera-only", "frames", "video"]);
    expect(controller.snapshot().captureConfig.mode).toBe("video");

    // Frame format is only shown in Camera + Frames mode; resolution cap hides in Camera only mode.
    const maxEdgeEl = container.querySelector<HTMLElement>("[data-record-control=\"max-edge\"]")!;
    const formatEl = container.querySelector<HTMLElement>("[data-record-control=\"image-format\"]")!;
    expect(maxEdgeEl.hidden).toBe(false);
    expect(formatEl.hidden).toBe(true);

    controller.setCaptureConfig({ mode: "frames" });
    expect(maxEdgeEl.hidden).toBe(false);
    expect(formatEl.hidden).toBe(false);

    controller.setCaptureConfig({ mode: "camera-only" });
    expect(maxEdgeEl.hidden).toBe(true);
    expect(formatEl.hidden).toBe(true);

    // Toggle opt-in HUD chip on and verify controller updates.
    hudToggle.checked = true;
    hudToggle.dispatchEvent(new Event("change", { bubbles: true }));
    expect(controller.snapshot().showHudIndicator).toBe(true);

    // Export and playback buttons are disabled until a track exists.
    expect(container.querySelector<HTMLButtonElement>("[data-record-action=\"play\"]")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("[data-record-action=\"export-json\"]")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("[data-record-action=\"export-zip\"]")!.disabled).toBe(true);
    expect(container.querySelector<HTMLButtonElement>("[data-record-action=\"export-video\"]")!.disabled).toBe(true);

    panel.destroy();
    controller.dispose();
  });

  it("updates target FPS presets & custom input, records live frames, and enables track controls", async () => {
    const { controller, emitFrame } = createTestController();
    const container = document.createElement("div");
    const panel = createRecordPanel(document, container, controller);

    // Click 10 FPS preset (visible in default video mode)
    const fps10 = container.querySelector<HTMLButtonElement>("[data-record-fps=\"10\"]")!;
    fps10.click();
    expect(controller.snapshot().captureConfig.targetFps).toBe(10);

    // Enter custom FPS = 24
    const customFps = container.querySelector<HTMLInputElement>("[data-record-control=\"custom-fps\"]")!;
    customFps.value = "24";
    customFps.dispatchEvent(new Event("change", { bubbles: true }));
    expect(controller.snapshot().captureConfig.targetFps).toBe(24);

    // Switch to camera-only (no canvas in jsdom harness) and start recording via button click
    controller.setCaptureConfig({ mode: "camera-only" });
    container.querySelector<HTMLButtonElement>("[data-record-action=\"start-record\"]")!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.snapshot().activity).toBe("recording");
    expect(container.dataset.activity).toBe("recording");

    emitFrame(100, 12);
    expect(container.querySelector("[data-record-stat=\"samples\"]")?.textContent).toBe("2");

    // Stop recording via button click
    container.querySelector<HTMLButtonElement>("[data-record-action=\"stop-record\"]")!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.snapshot().activity).toBe("idle");
    expect(container.querySelector<HTMLButtonElement>("[data-record-action=\"play\"]")!.disabled).toBe(false);
    expect(container.querySelector<HTMLButtonElement>("[data-record-action=\"export-json\"]")!.disabled).toBe(false);

    panel.destroy();
    controller.dispose();
  });

  it("supports stepping and scrubbing a loaded track", () => {
    const { controller } = createTestController();
    const container = document.createElement("div");
    const panel = createRecordPanel(document, container, controller);

    controller.loadTrack(DEMO_TRACK);
    expect(container.querySelector("[data-record-status]")?.textContent).toBe("Ready");
    expect(container.querySelector("[data-record-scrubber-label]")?.textContent).toContain("sample 1 of 2");

    container.querySelector<HTMLButtonElement>("[data-record-action=\"step-next\"]")!.click();
    expect(controller.snapshot().playbackSampleIndex).toBe(1);
    expect(container.querySelector("[data-record-scrubber-label]")?.textContent).toContain("sample 2 of 2");

    const scrubber = container.querySelector<HTMLInputElement>("[data-record-control=\"scrubber\"]")!;
    scrubber.value = "100";
    scrubber.dispatchEvent(new Event("input", { bubbles: true }));
    expect(controller.snapshot().playbackTimeMs).toBeCloseTo(100, 1);

    panel.destroy();
    controller.dispose();
  });
});
