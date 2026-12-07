import { describe, expect, it } from "vitest";
import { clampTargetFps, createFrameCapturePacer } from "./pacer";

describe("createFrameCapturePacer", () => {
  it("clamps target FPS to [1, 120] and falls back to 30 on non-finite input", () => {
    expect(clampTargetFps(0)).toBe(1);
    expect(clampTargetFps(-10)).toBe(1);
    expect(clampTargetFps(240)).toBe(120);
    expect(clampTargetFps(Number.NaN)).toBe(30);
    expect(clampTargetFps(15)).toBe(15);
  });

  it("captures every rendered frame at 60 FPS target on a 60 Hz display (even with minor jitter)", () => {
    const pacer = createFrameCapturePacer({ targetFps: 60 });
    const capturedRenderFrames: number[] = [];
    // Simulate 60 frames with slight +/- 0.3 ms jitter around 16.6667 ms.
    let t = 1000;
    for (let i = 0; i < 60; i++) {
      const jitter = i === 0 ? 0 : (i % 2 === 0 ? -0.25 : 0.25);
      if (i > 0) t += 1000 / 60 + jitter;
      const decision = pacer.onRenderedFrame(t);
      expect(decision.capture).toBe(true);
      capturedRenderFrames.push(decision.renderFrame);
    }
    expect(capturedRenderFrames).toHaveLength(60);
    expect(new Set(capturedRenderFrames).size).toBe(60);
    expect(pacer.stats().skippedFrames).toBe(0);
  });

  it("captures ~1 in 6 frames when targeting 10 FPS at 60 Hz, with strictly increasing unique renderFrames", () => {
    const pacer = createFrameCapturePacer({ targetFps: 10 });
    const captured: { renderFrame: number; captureIndex: number; elapsedMs: number; dtCaptureMs: number }[] = [];
    const dt = 1000 / 60;
    for (let i = 0; i < 60; i++) {
      const d = pacer.onRenderedFrame(i * dt);
      if (d.capture) {
        captured.push({
          renderFrame: d.renderFrame,
          captureIndex: d.captureIndex!,
          elapsedMs: d.elapsedMs,
          dtCaptureMs: d.dtCaptureMs,
        });
      }
    }
    expect(captured.length).toBe(10);
    expect(captured.map(c => c.renderFrame)).toEqual([0, 6, 12, 18, 24, 30, 36, 42, 48, 54]);
    expect(captured.map(c => c.captureIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let i = 1; i < captured.length; i++) {
      expect(captured[i]!.dtCaptureMs).toBeCloseTo(100, 1);
    }
  });

  it("captures ~1 in 2 frames when targeting 10 FPS while rendering at 20 FPS", () => {
    const pacer = createFrameCapturePacer({ targetFps: 10 });
    const captured: number[] = [];
    for (let i = 0; i < 20; i++) {
      const d = pacer.onRenderedFrame(i * 50);
      if (d.capture) captured.push(d.renderFrame);
    }
    expect(captured).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16, 18]);
  });

  it("captures every unique rendered frame and NEVER emits duplicates when actual FPS < target FPS or rendering pauses", () => {
    const pacer = createFrameCapturePacer({ targetFps: 10 }); // 100 ms interval
    // Render at 4 FPS (250 ms), then sit completely idle for 5 seconds, then burst 3 frames at 60 FPS.
    const times = [0, 250, 500, 5500, 5516.6, 5533.3, 5600];
    const results = times.map(t => pacer.onRenderedFrame(t));
    // Frames 0, 250, 500, 5500 are all >= 100 ms apart -> all captured.
    // Frames 5516.6 and 5533.3 are < 100 ms after 5500 -> MUST be skipped (no burst catch-up!).
    // Frame 5600 is 100 ms after 5500 -> captured.
    expect(results.map(r => r.capture)).toEqual([true, true, true, true, false, false, true]);
    expect(results[3]!.dtCaptureMs).toBe(5000);
    expect(results[6]!.dtCaptureMs).toBe(100);
    const uniqueFrames = new Set(results.filter(r => r.capture).map(r => r.renderFrame));
    expect(uniqueFrames.size).toBe(5);
  });

  it("excludes paused intervals from elapsedMs and ignores frames rendered while paused", () => {
    const pacer = createFrameCapturePacer({ targetFps: 10 });
    const d0 = pacer.onRenderedFrame(1000);
    expect(d0.capture).toBe(true);
    expect(d0.elapsedMs).toBe(0);

    pacer.pause(1050);
    // Frames while paused must not be captured or increment renderedFrames.
    const duringPause = pacer.onRenderedFrame(2000);
    expect(duringPause.capture).toBe(false);
    expect(pacer.stats().renderedFrames).toBe(1);

    // Resume 5 seconds later; elapsedMs should resume smoothly around 50 ms, not 5050 ms.
    pacer.resume(6050);
    const afterResumeTooSoon = pacer.onRenderedFrame(6070);
    expect(afterResumeTooSoon.elapsedMs).toBeCloseTo(70, 5);
    expect(afterResumeTooSoon.capture).toBe(false);

    const afterResumeDue = pacer.onRenderedFrame(6100);
    expect(afterResumeDue.elapsedMs).toBeCloseTo(100, 5);
    expect(afterResumeDue.capture).toBe(true);
    expect(pacer.stats().pausedDurationMs).toBe(5000);
  });
});
