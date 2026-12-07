/**
 * Strict no-duplicate frame capture pacer for demand-driven rendering
 * (docs/docs/proposals/camera-recording-capture.html).
 *
 * Driven exclusively by actual newly rendered frames (`onRenderedFrame`).
 * Never uses timers and never emits duplicate frames when actual FPS drops
 * below the target or rendering pauses while idle.
 */

export const DEFAULT_PACER_EPS_MS = 0.5;
export const MIN_TARGET_FPS = 1;
export const MAX_TARGET_FPS = 120;

export interface FrameCapturePacerOptions {
  /** Maximum frames per second to capture (clamped to [1, 120]). */
  targetFps: number;
  /** Jitter allowance in ms so 60 Hz frames (~16.6 ms) match a 60 FPS target. */
  epsMs?: number;
}

export interface PacerFrameDecision {
  /** True iff this unique rendered frame should be captured. */
  capture: boolean;
  /** Monotonic 0-based index of the rendered frame observed by this pacer. */
  renderFrame: number;
  /** Monotonic 0-based index of the captured frame when `capture` is true, else null. */
  captureIndex: number | null;
  /** Raw monotonic clock timestamp (ms) passed into `onRenderedFrame`. */
  perfMs: number;
  /** Elapsed recording time in ms (excluding paused intervals). */
  elapsedMs: number;
  /** Milliseconds since the previous rendered frame (0 on first frame, excluding pauses). */
  dtRenderMs: number;
  /** Milliseconds since the previous captured frame (0 on first capture, excluding pauses). */
  dtCaptureMs: number;
}

export interface FrameCapturePacerStats {
  renderedFrames: number;
  capturedFrames: number;
  skippedFrames: number;
  targetFps: number;
  pausedDurationMs: number;
}

export interface FrameCapturePacer {
  onRenderedFrame(nowMs: number): PacerFrameDecision;
  pause(nowMs: number): void;
  resume(nowMs: number): void;
  setTargetFps(fps: number): void;
  reset(): void;
  stats(): FrameCapturePacerStats;
}

export function clampTargetFps(fps: number): number {
  if (!Number.isFinite(fps)) return 30;
  return Math.min(MAX_TARGET_FPS, Math.max(MIN_TARGET_FPS, fps));
}

export function createFrameCapturePacer(options: FrameCapturePacerOptions): FrameCapturePacer {
  let targetFps = clampTargetFps(options.targetFps);
  const epsMs = Math.max(0, options.epsMs ?? DEFAULT_PACER_EPS_MS);

  let renderedFrames = 0;
  let capturedFrames = 0;
  let skippedFrames = 0;
  let startMs: number | null = null;
  let lastRenderElapsedMs: number | null = null;
  let lastCaptureElapsedMs: number | null = null;
  let nextDueElapsedMs: number | null = null;
  let pausedAtMs: number | null = null;
  let pausedDurationMs = 0;

  const intervalMs = (): number => 1000 / targetFps;

  return {
    onRenderedFrame(nowMs: number): PacerFrameDecision {
      if (pausedAtMs !== null) {
        // Ignore frames delivered while paused without advancing counters.
        return {
          capture: false,
          renderFrame: renderedFrames,
          captureIndex: null,
          perfMs: nowMs,
          elapsedMs: startMs === null ? 0 : Math.max(0, pausedAtMs - startMs - pausedDurationMs),
          dtRenderMs: 0,
          dtCaptureMs: 0,
        };
      }

      if (startMs === null) startMs = nowMs;
      const elapsedMs = Math.max(0, nowMs - startMs - pausedDurationMs);
      const renderFrame = renderedFrames++;
      const dtRenderMs = lastRenderElapsedMs === null ? 0 : Math.max(0, elapsedMs - lastRenderElapsedMs);
      lastRenderElapsedMs = elapsedMs;

      const interval = intervalMs();
      if (nextDueElapsedMs === null) {
        // First rendered frame is always captured.
        const captureIndex = capturedFrames++;
        lastCaptureElapsedMs = elapsedMs;
        nextDueElapsedMs = elapsedMs + interval;
        return {
          capture: true,
          renderFrame,
          captureIndex,
          perfMs: nowMs,
          elapsedMs,
          dtRenderMs,
          dtCaptureMs: 0,
        };
      }

      if (elapsedMs + epsMs < nextDueElapsedMs) {
        skippedFrames++;
        return {
          capture: false,
          renderFrame,
          captureIndex: null,
          perfMs: nowMs,
          elapsedMs,
          dtRenderMs,
          dtCaptureMs: 0,
        };
      }

      const captureIndex = capturedFrames++;
      const dtCaptureMs = lastCaptureElapsedMs === null ? 0 : Math.max(0, elapsedMs - lastCaptureElapsedMs);
      lastCaptureElapsedMs = elapsedMs;

      // Phase-lock when keeping up with target rate; reset when slower or resuming from idle
      // so we never burst or emit duplicates.
      if (elapsedMs - nextDueElapsedMs < interval) {
        nextDueElapsedMs += interval;
      } else {
        nextDueElapsedMs = elapsedMs + interval;
      }

      return {
        capture: true,
        renderFrame,
        captureIndex,
        perfMs: nowMs,
        elapsedMs,
        dtRenderMs,
        dtCaptureMs,
      };
    },

    pause(nowMs: number): void {
      if (pausedAtMs !== null) return;
      pausedAtMs = nowMs;
    },

    resume(nowMs: number): void {
      if (pausedAtMs === null) return;
      const gap = Math.max(0, nowMs - pausedAtMs);
      if (startMs !== null) pausedDurationMs += gap;
      pausedAtMs = null;
      // Allow the first rendered frame after resume to capture immediately if due.
      if (lastCaptureElapsedMs !== null) {
        nextDueElapsedMs = lastCaptureElapsedMs + intervalMs();
      }
    },

    setTargetFps(fps: number): void {
      targetFps = clampTargetFps(fps);
      if (lastCaptureElapsedMs !== null) {
        nextDueElapsedMs = lastCaptureElapsedMs + intervalMs();
      }
    },

    reset(): void {
      renderedFrames = 0;
      capturedFrames = 0;
      skippedFrames = 0;
      startMs = null;
      lastRenderElapsedMs = null;
      lastCaptureElapsedMs = null;
      nextDueElapsedMs = null;
      pausedAtMs = null;
      pausedDurationMs = 0;
    },

    stats(): FrameCapturePacerStats {
      return {
        renderedFrames,
        capturedFrames,
        skippedFrames,
        targetFps,
        pausedDurationMs,
      };
    },
  };
}
