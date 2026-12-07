/**
 * Retains the last frame rendered on the Babylon canvas so agent screenshots
 * return what is currently displayed (even when idle or backgrounded) without
 * forcing an extra render pass. Only attaches while an agent host is active.
 */

export interface FrameSnapshot {
  mime: "image/jpeg";
  width: number;
  height: number;
  dataUrl: string;
}

export interface LastFrameCache {
  capture(maxEdge: number): FrameSnapshot | null;
  dispose(): void;
}

export interface FrameCacheEngine {
  getRenderingCanvas?(): { width: number; height: number } | null;
  onEndFrameObservable?: {
    add(callback: () => void): unknown;
    remove(observer: unknown): boolean;
  };
}

const MAX_CACHE_EDGE = 1280;
const JPEG_QUALITY = 0.7;

function scaledSize(sourceWidth: number, sourceHeight: number, maxEdge: number): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}

function createCanvas2d(doc: Document, width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof doc.createElement !== "function") return null;
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  return { canvas, ctx };
}

function isCanvasElement(value: unknown): value is HTMLCanvasElement {
  return Boolean(
    value
    && typeof value === "object"
    && typeof (value as HTMLCanvasElement).width === "number"
    && typeof (value as HTMLCanvasElement).height === "number"
    && (value as HTMLCanvasElement).width > 0
    && (value as HTMLCanvasElement).height > 0,
  );
}

/**
 * Checks a small grid of pixels on a freshly blitted canvas to confirm the
 * source drawing buffer wasn't cleared to transparent black after compositing
 * (as happens with `preserveDrawingBuffer: false` on idle WebGL canvases).
 */
function hasOpaquePixels(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  if (typeof ctx.getImageData !== "function") return true;
  const probeW = Math.min(16, width);
  const probeH = Math.min(16, height);
  try {
    const data = ctx.getImageData(0, 0, probeW, probeH).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) return true;
    }
    if (width > probeW || height > probeH) {
      const centerX = Math.max(0, Math.floor((width - probeW) / 2));
      const centerY = Math.max(0, Math.floor((height - probeH) / 2));
      const center = ctx.getImageData(centerX, centerY, probeW, probeH).data;
      for (let i = 3; i < center.length; i += 4) {
        if (center[i] > 0) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function encodeCanvasJpeg(source: HTMLCanvasElement, maxEdge: number, doc: Document): FrameSnapshot | null {
  if (source.width < 1 || source.height < 1) return null;
  const { width, height } = scaledSize(source.width, source.height, maxEdge);
  let target = source;
  if (width !== source.width || height !== source.height) {
    const resized = createCanvas2d(doc, width, height);
    if (!resized) return null;
    resized.ctx.drawImage(source, 0, 0, width, height);
    target = resized.canvas;
  }
  const dataUrl = target.toDataURL("image/jpeg", JPEG_QUALITY);
  if (!dataUrl.startsWith("data:image/jpeg")) return null;
  return { mime: "image/jpeg", width, height, dataUrl };
}

/**
 * Attempts a non-rendering read directly from the displayed canvas.
 * Succeeds when the GPU swapchain still holds its last presented texture (e.g. WebGPU);
 * returns `null` if the buffer was cleared after presentation (`preserveDrawingBuffer: false`).
 */
export function readDisplayedCanvasFrame(
  rawCanvas: { width: number; height: number } | null | undefined,
  maxEdge: number,
  doc: Document | null = typeof document !== "undefined" ? document : null,
): FrameSnapshot | null {
  if (!doc || !isCanvasElement(rawCanvas)) return null;
  const { width, height } = scaledSize(rawCanvas.width, rawCanvas.height, maxEdge);
  const surface = createCanvas2d(doc, width, height);
  if (!surface) return null;
  try {
    surface.ctx.drawImage(rawCanvas, 0, 0, width, height);
  } catch {
    return null;
  }
  if (!hasOpaquePixels(surface.ctx, width, height)) return null;
  const dataUrl = surface.canvas.toDataURL("image/jpeg", JPEG_QUALITY);
  if (!dataUrl.startsWith("data:image/jpeg")) return null;
  return { mime: "image/jpeg", width, height, dataUrl };
}

/**
 * Attaches a lightweight end-of-frame GPU-to-2D canvas blit observer so the
 * exact last rendered frame is always available for screenshots without
 * triggering a new render pass.
 */
export function createLastFrameCache(
  engine: FrameCacheEngine | null | undefined,
  doc: Document | null = typeof document !== "undefined" ? document : null,
): LastFrameCache {
  let cacheCanvas: HTMLCanvasElement | null = null;
  let cacheCtx: CanvasRenderingContext2D | null = null;
  let hasFrame = false;
  let disposed = false;

  const snapshotCurrent = (): void => {
    if (disposed || !doc || !engine) return;
    const raw = engine.getRenderingCanvas?.();
    if (!isCanvasElement(raw)) return;
    const { width, height } = scaledSize(raw.width, raw.height, MAX_CACHE_EDGE);
    if (!cacheCanvas || !cacheCtx) {
      const created = createCanvas2d(doc, width, height);
      if (!created) return;
      cacheCanvas = created.canvas;
      cacheCtx = created.ctx;
    } else if (cacheCanvas.width !== width || cacheCanvas.height !== height) {
      cacheCanvas.width = width;
      cacheCanvas.height = height;
    }
    try {
      cacheCtx.drawImage(raw, 0, 0, width, height);
      hasFrame = true;
    } catch {
      /* Ignore transient canvas states (e.g. context lost). */
    }
  };

  // Capture any already-presented frame immediately when attached, then track each subsequent frame.
  const initialRaw = engine?.getRenderingCanvas?.();
  if (doc && isCanvasElement(initialRaw)) {
    const { width, height } = scaledSize(initialRaw.width, initialRaw.height, MAX_CACHE_EDGE);
    const probe = createCanvas2d(doc, width, height);
    if (probe) {
      try {
        probe.ctx.drawImage(initialRaw, 0, 0, width, height);
        if (hasOpaquePixels(probe.ctx, width, height)) {
          cacheCanvas = probe.canvas;
          cacheCtx = probe.ctx;
          hasFrame = true;
        }
      } catch { /* ignore */ }
    }
  }

  const observer = engine?.onEndFrameObservable?.add(snapshotCurrent) ?? null;

  return {
    capture(maxEdge: number): FrameSnapshot | null {
      if (disposed || !doc) return null;
      if (hasFrame && cacheCanvas) return encodeCanvasJpeg(cacheCanvas, maxEdge, doc);
      return readDisplayedCanvasFrame(engine?.getRenderingCanvas?.(), maxEdge, doc);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (observer !== null) engine?.onEndFrameObservable?.remove(observer);
      cacheCanvas = null;
      cacheCtx = null;
      hasFrame = false;
    },
  };
}
