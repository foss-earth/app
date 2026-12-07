// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { buildCaptureArchiveBlob, createFrameCaptureSession, computeCaptureDimensions } from "./capture";

describe("frame capture session", () => {
  it("computes even-aligned capture dimensions scaled by maxEdge", () => {
    expect(computeCaptureDimensions(1920, 1080, 1280)).toEqual({ width: 1280, height: 720 });
    expect(computeCaptureDimensions(1921, 1081, 0)).toEqual({ width: 1920, height: 1080 });
    expect(computeCaptureDimensions(640, 480, 1280)).toEqual({ width: 640, height: 480 });
  });

  it("preserves finalized frame artifacts after session.dispose() and packages them into a valid ZIP blob", async () => {
    const fakeBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x20, 0x30, 0x40]);
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;

    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      drawImage: vi.fn(),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toBlob = vi.fn(function (cb: BlobCallback, type?: string) {
      cb(new Blob([fakeBytes], { type: type ?? "image/webp" }));
    }) as unknown as typeof HTMLCanvasElement.prototype.toBlob;

    try {
      const sourceCanvas = document.createElement("canvas");
      sourceCanvas.width = 640;
      sourceCanvas.height = 360;

      const session = await createFrameCaptureSession({
        document,
        sourceWidth: 640,
        sourceHeight: 360,
        config: {
          mode: "frames",
          targetFps: 10,
          maxEdge: 640,
          imageFormat: "image/webp",
          imageQuality: 0.85,
          maxBufferBytes: 10 * 1024 * 1024,
        },
      });

      const ok = session.captureRenderedFrame(sourceCanvas, {
        frameIndex: 0,
        renderFrame: 0,
        perfMs: 100,
        elapsedMs: 0,
        dtRenderMs: 0,
        dtCaptureMs: 0,
        view: { latDeg: 10, lonDeg: 20, headingDeg: 0, pitchDeg: 45, zoomMeters: 1000 },
      });
      expect(ok).toBe(true);

      const artifacts = await session.finish();
      // Disposing the session immediately after finish() must NOT empty artifacts.frames!
      session.dispose();

      expect(artifacts.frames).toHaveLength(1);
      expect(artifacts.frames[0]!.name).toBe("frames/frame-000001.webp");
      expect(artifacts.frames[0]!.bytes.byteLength).toBe(fakeBytes.byteLength);

      const zipBlob = buildCaptureArchiveBlob(artifacts, null);
      expect(zipBlob.type).toBe("application/zip");
      expect(zipBlob.size).toBeGreaterThan(fakeBytes.byteLength);
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
    }
  });
});
