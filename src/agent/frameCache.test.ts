// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createLastFrameCache, readDisplayedCanvasFrame, type FrameCacheEngine } from "./frameCache.ts";

interface MockCanvas {
  width: number;
  height: number;
  alpha: number;
  tag: string;
  draws: { source: unknown; width: number; height: number }[];
  getContext(kind: string): MockContext | null;
  toDataURL(mime?: string, quality?: number): string;
}

interface MockContext {
  drawImage(source: MockCanvas, dx: number, dy: number, dw: number, dh: number): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): { data: Uint8ClampedArray };
}

function makeMockCanvas(width: number, height: number, alpha = 255, tag = "src"): MockCanvas {
  const canvas: MockCanvas = {
    width,
    height,
    alpha,
    tag,
    draws: [],
    getContext(kind: string) {
      if (kind !== "2d") return null;
      return {
        drawImage(source: MockCanvas, _dx: number, _dy: number, dw: number, dh: number) {
          canvas.draws.push({ source, width: dw, height: dh });
          canvas.alpha = source.alpha;
          canvas.tag = source.tag;
        },
        getImageData(_sx: number, _sy: number, sw: number, sh: number) {
          const data = new Uint8ClampedArray(sw * sh * 4);
          for (let i = 3; i < data.length; i += 4) data[i] = canvas.alpha;
          return { data };
        },
      };
    },
    toDataURL(mime = "image/jpeg") {
      return `data:${mime};base64,${Buffer.from(`${canvas.tag}:${canvas.width}x${canvas.height}`).toString("base64")}`;
    },
  };
  return canvas;
}

function makeMockDocument(): Document {
  return {
    createElement(tag: string) {
      if (tag !== "canvas") throw new Error(`Unexpected element ${tag}`);
      return makeMockCanvas(0, 0, 0, "blank");
    },
  } as unknown as Document;
}

function makeMockEngine(canvas: MockCanvas | null): FrameCacheEngine & {
  emitEndFrame(): void;
  observerCount(): number;
} {
  const callbacks = new Set<() => void>();
  return {
    getRenderingCanvas: () => canvas,
    onEndFrameObservable: {
      add(cb: () => void) {
        callbacks.add(cb);
        return cb;
      },
      remove(observer: unknown) {
        return callbacks.delete(observer as () => void);
      },
    },
    emitEndFrame() {
      for (const cb of [...callbacks]) cb();
    },
    observerCount: () => callbacks.size,
  };
}

describe("frameCache", () => {
  it("caches the last rendered frame on onEndFrameObservable and survives a cleared drawing buffer", () => {
    const doc = makeMockDocument();
    // Simulate a WebGL2 canvas whose drawing buffer is already cleared on attach (alpha = 0).
    const source = makeMockCanvas(1920, 1080, 0, "cleared");
    const engine = makeMockEngine(source);
    const cache = createLastFrameCache(engine, doc);
    expect(engine.observerCount()).toBe(1);
    expect(cache.capture(960)).toBeNull();

    // A frame renders: onEndFrameObservable fires while the drawing buffer has opaque pixels.
    source.alpha = 255;
    source.tag = "frame-1";
    engine.emitEndFrame();

    // After presentation, WebGL2 preserveDrawingBuffer: false clears the drawing buffer to alpha = 0.
    source.alpha = 0;
    source.tag = "cleared-after-present";

    // capture() returns the cached frame downscaled to requested maxEdge without re-rendering.
    const snap = cache.capture(640);
    expect(snap).not.toBeNull();
    expect(snap!.mime).toBe("image/jpeg");
    expect(snap!.width).toBe(640);
    expect(snap!.height).toBe(360);
    expect(Buffer.from(snap!.dataUrl.split(",")[1]!, "base64").toString("utf8")).toBe("frame-1:640x360");

    cache.dispose();
    expect(engine.observerCount()).toBe(0);
    expect(cache.capture(640)).toBeNull();
  });

  it("captures an already-presented WebGPU canvas on attach without waiting for another render", () => {
    const doc = makeMockDocument();
    const source = makeMockCanvas(1600, 800, 255, "already-presented");
    const engine = makeMockEngine(source);
    const cache = createLastFrameCache(engine, doc);

    const snap = cache.capture(800);
    expect(snap).not.toBeNull();
    expect(snap!.width).toBe(800);
    expect(snap!.height).toBe(400);
    expect(Buffer.from(snap!.dataUrl.split(",")[1]!, "base64").toString("utf8")).toBe("already-presented:800x400");
    cache.dispose();
  });

  it("readDisplayedCanvasFrame rejects transparent cleared buffers and accepts opaque ones", () => {
    const doc = makeMockDocument();
    const cleared = makeMockCanvas(800, 600, 0, "empty");
    expect(readDisplayedCanvasFrame(cleared, 400, doc)).toBeNull();

    const opaque = makeMockCanvas(800, 600, 255, "live");
    const snap = readDisplayedCanvasFrame(opaque, 400, doc);
    expect(snap).toMatchObject({ mime: "image/jpeg", width: 400, height: 300 });
  });
});
