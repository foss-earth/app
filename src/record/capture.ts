/**
 * WebGPU/WebGL end-of-frame frame & video capture pipeline
 * (docs/docs/proposals/camera-recording-capture.html).
 *
 * Key invariants:
 * - `captureRenderedFrame()` is called synchronously inside `engine.onEndFrameObservable`
 *   before WebGPU clears/presents its swapchain or WebGL clears a `preserveDrawingBuffer: false`
 *   backbuffer.
 * - Never calls `setInterval` or requests extra frames; strictly bounded memory with a
 *   configurable byte budget and small ping-pong staging canvas pool.
 * - Encodes video via WebCodecs `VideoEncoder` (H.264) + pure-TS VFR MP4 muxer, falling back
 *   to `MediaRecorder` (`captureStream(0)` + `requestFrame()`) when WebCodecs H.264 is unavailable.
 */
import { muxH264ToMp4Blob, type Mp4VideoSample } from "./mp4Muxer";
import { serializeTrackJson, type CameraPoseEcef, type CameraPoseView, type CameraTrack, type FrameTelemetry } from "./track";
import { buildZipBlob, type ZipEntry } from "./zip";

export type FrameImageFormat = "image/webp" | "image/jpeg" | "image/png";
export type CaptureContentMode = "camera-only" | "frames" | "video";
export type VideoEncoderBackend = "webcodecs-mp4" | "mediarecorder-mp4" | "mediarecorder-webm" | "unsupported";

export interface CaptureConfig {
  mode: CaptureContentMode;
  targetFps: number;
  /** Maximum width or height in pixels; `0` means native canvas size. */
  maxEdge: number;
  imageFormat: FrameImageFormat;
  /** Image encoder quality in [0.1, 1.0] (ignored for PNG). */
  imageQuality: number;
  /** Hard memory cap for retained frame + video chunk buffers (default 256 MiB). */
  maxBufferBytes: number;
}

export interface CapturedFrameMetadata {
  frameIndex: number;
  renderFrame: number;
  perfMs: number;
  elapsedMs: number;
  dtRenderMs: number;
  dtCaptureMs: number;
  width: number;
  height: number;
  file: string | null;
  bytes: number;
  camera?: CameraPoseEcef;
  view: CameraPoseView;
  telemetry?: FrameTelemetry;
}

export interface CapturedFrameInput {
  frameIndex: number;
  renderFrame: number;
  perfMs: number;
  elapsedMs: number;
  dtRenderMs: number;
  dtCaptureMs: number;
  camera?: CameraPoseEcef;
  view: CameraPoseView;
  telemetry?: FrameTelemetry;
}

export interface CaptureManifest {
  schema: "foss-earth.capture-manifest";
  version: 1;
  createdAtIso: string;
  targetFps: number;
  imageFormat: FrameImageFormat | null;
  imageQuality: number | null;
  width: number;
  height: number;
  capturedFrameCount: number;
  droppedByEncoder: number;
  budgetExceeded: boolean;
  frames: CapturedFrameMetadata[];
}

export interface CaptureArtifacts {
  frames: readonly { name: string; bytes: Uint8Array; meta: CapturedFrameMetadata }[];
  manifest: CaptureManifest;
  videoBlob: Blob | null;
  videoMime: string | null;
  videoExtension: "mp4" | "webm" | null;
  videoBackend: VideoEncoderBackend;
  totalBytes: number;
  droppedByEncoder: number;
  budgetExceeded: boolean;
}

export interface CaptureCapabilities {
  videoBackend: VideoEncoderBackend;
  videoLabel: string;
  supportedImageFormats: readonly FrameImageFormat[];
}

export interface FrameCaptureSession {
  readonly width: number;
  readonly height: number;
  readonly videoBackend: VideoEncoderBackend;
  readonly capturedCount: number;
  readonly encodedFrameCount: number;
  readonly totalBytes: number;
  readonly droppedByEncoder: number;
  readonly budgetExceeded: boolean;
  /**
   * Synchronously blits `sourceCanvas` during `onEndFrameObservable` and schedules
   * bounded async image/video encoding. Returns false if skipped due to backpressure
   * or memory cap.
   */
  captureRenderedFrame(sourceCanvas: HTMLCanvasElement, input: CapturedFrameInput): boolean;
  /** Flushes pending image & video encoders and returns finalized artifacts. */
  finish(): Promise<CaptureArtifacts>;
  /** Aborts encoders and releases all buffers & canvases immediately. */
  dispose(): void;
}

export const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
const H264_CODEC_CANDIDATES = [
  "avc1.640028", // High Profile Level 4.0 (up to 1080p)
  "avc1.4d0028", // Main Profile Level 4.0
  "avc1.42001f", // Baseline Profile Level 3.1
  "avc1.42e01e", // Constrained Baseline Level 3.0
] as const;

const MEDIA_RECORDER_CANDIDATES: readonly { mime: string; backend: VideoEncoderBackend; ext: "mp4" | "webm" }[] = [
  { mime: "video/mp4;codecs=avc1.42E01E", backend: "mediarecorder-mp4", ext: "mp4" },
  { mime: "video/mp4", backend: "mediarecorder-mp4", ext: "mp4" },
  { mime: "video/webm;codecs=vp9", backend: "mediarecorder-webm", ext: "webm" },
  { mime: "video/webm;codecs=vp8", backend: "mediarecorder-webm", ext: "webm" },
  { mime: "video/webm", backend: "mediarecorder-webm", ext: "webm" },
];

const MAX_IN_FLIGHT_IMAGE_ENCODES = 2;
const MAX_VIDEO_QUEUE_SIZE = 8;
const KEYFRAME_INTERVAL_FRAMES = 60;
const KEYFRAME_INTERVAL_MS = 2000;

export function imageExtension(format: FrameImageFormat): "webp" | "jpg" | "png" {
  if (format === "image/webp") return "webp";
  if (format === "image/jpeg") return "jpg";
  return "png";
}

export function frameFileName(frameIndex: number, format: FrameImageFormat): string {
  const num = String(frameIndex + 1).padStart(6, "0");
  return `frames/frame-${num}.${imageExtension(format)}`;
}

/** Computes scaled capture dimensions, rounded to even integers (>= 2) for H.264 compatibility. */
export function computeCaptureDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxEdge: number,
): { width: number; height: number } {
  const sw = Math.max(2, Math.round(sourceWidth));
  const sh = Math.max(2, Math.round(sourceHeight));
  const scale = maxEdge > 0 ? Math.min(1, maxEdge / Math.max(sw, sh)) : 1;
  const rawW = Math.max(2, Math.round(sw * scale));
  const rawH = Math.max(2, Math.round(sh * scale));
  const width = Math.max(2, rawW - (rawW % 2));
  const height = Math.max(2, rawH - (rawH % 2));
  return { width, height };
}

function estimateVideoBitrate(width: number, height: number, targetFps: number): number {
  const raw = Math.round(width * height * Math.min(60, Math.max(5, targetFps)) * 0.14);
  return Math.min(16_000_000, Math.max(1_500_000, raw));
}

async function selectWebCodecsConfig(
  width: number,
  height: number,
  targetFps: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return null;
  if (typeof VideoEncoder.isConfigSupported !== "function") return null;
  const bitrate = estimateVideoBitrate(width, height, targetFps);
  for (const codec of H264_CODEC_CANDIDATES) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: Math.min(60, Math.max(1, targetFps)),
      avc: { format: "avc" },
      latencyMode: "quality",
    };
    try {
      const support = await VideoEncoder.isConfigSupported(config);
      if (support.supported) return support.config ?? config;
    } catch {
      // Try next H.264 profile/level.
    }
  }
  return null;
}

function selectMediaRecorderCandidate(): { mime: string; backend: VideoEncoderBackend; ext: "mp4" | "webm" } | null {
  if (typeof MediaRecorder === "undefined") return null;
  const isSupported = typeof MediaRecorder.isTypeSupported === "function"
    ? (mime: string) => MediaRecorder.isTypeSupported(mime)
    : () => false;
  for (const candidate of MEDIA_RECORDER_CANDIDATES) {
    try {
      if (isSupported(candidate.mime)) return candidate;
    } catch {
      // Try next MIME type.
    }
  }
  return null;
}

/** Probes browser video & image encoding capabilities for UI status display. */
export async function probeCaptureCapabilities(): Promise<CaptureCapabilities> {
  const supportedImageFormats: FrameImageFormat[] = ["image/webp", "image/jpeg", "image/png"];
  const webCodecs = await selectWebCodecsConfig(640, 360, 30);
  if (webCodecs) {
    return {
      videoBackend: "webcodecs-mp4",
      videoLabel: `MP4 (WebCodecs H.264 · ${webCodecs.codec})`,
      supportedImageFormats,
    };
  }
  const mr = selectMediaRecorderCandidate();
  if (mr) {
    return {
      videoBackend: mr.backend,
      videoLabel: `${mr.ext.toUpperCase()} (MediaRecorder · ${mr.mime})`,
      supportedImageFormats,
    };
  }
  return {
    videoBackend: "unsupported",
    videoLabel: "Video encoding unavailable in this browser (ZIP frame export still works)",
    supportedImageFormats,
  };
}

function encodeCanvasBlob(
  canvas: HTMLCanvasElement,
  format: FrameImageFormat,
  quality: number,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => {
        if (!blob) {
          reject(new Error(`Canvas failed to encode ${format}.`));
          return;
        }
        void blob.arrayBuffer().then(
          buffer => resolve(new Uint8Array(buffer)),
          reject,
        );
      },
      format,
      format === "image/png" ? undefined : Math.min(1, Math.max(0.1, quality)),
    );
  });
}

function createStagingCanvas(doc: Document, width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("2D canvas context unavailable for frame capture.");
  return { canvas, ctx };
}

/**
 * Creates a live capture session for a given source canvas size and capture configuration.
 * Allocates at most 2 staging canvases and enforces `config.maxBufferBytes`.
 */
export async function createFrameCaptureSession(options: {
  document: Document;
  sourceWidth: number;
  sourceHeight: number;
  config: CaptureConfig;
  onBudgetExceeded?: () => void;
  onError?: (error: Error) => void;
}): Promise<FrameCaptureSession> {
  const { document: doc, config } = options;
  const wantFrames = config.mode === "frames";
  const wantVideo = config.mode === "video";
  const { width, height } = computeCaptureDimensions(options.sourceWidth, options.sourceHeight, config.maxEdge);
  const maxBufferBytes = Math.max(1024 * 1024, config.maxBufferBytes || DEFAULT_MAX_BUFFER_BYTES);

  // Small ping-pong pool of 2D canvases so synchronous post-render blit never races async `toBlob`.
  const stagingPool: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; busy: boolean }[] = [];
  if (wantFrames) {
    for (let i = 0; i < MAX_IN_FLIGHT_IMAGE_ENCODES; i++) {
      stagingPool.push({ ...createStagingCanvas(doc, width, height), busy: false });
    }
  } else if (wantVideo) {
    stagingPool.push({ ...createStagingCanvas(doc, width, height), busy: false });
  }

  let videoBackend: VideoEncoderBackend = "unsupported";
  let videoEncoder: VideoEncoder | null = null;
  let avcDecoderConfig: Uint8Array | null = null;
  const videoSamples: Mp4VideoSample[] = [];

  let mediaRecorder: MediaRecorder | null = null;
  let mediaStream: MediaStream | null = null;
  let mediaStreamCanvas: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null = null;
  let mediaRecorderMime: string | null = null;
  let mediaRecorderExt: "mp4" | "webm" | null = null;
  const mediaChunks: Blob[] = [];
  let mediaStoppedPromise: Promise<void> | null = null;

  let capturedCount = 0;
  let encodedFrameCount = 0;
  let totalBytes = 0;
  let droppedByEncoder = 0;
  let budgetExceeded = false;
  let finished = false;
  let disposed = false;
  let lastKeyframeAtMs = -Infinity;
  let framesSinceKeyframe = 0;

  const encodedFrames: { name: string; bytes: Uint8Array; meta: CapturedFrameMetadata }[] = [];
  const allFrameMetadata: CapturedFrameMetadata[] = [];
  const pendingEncodes = new Set<Promise<void>>();

  const addBytes = (delta: number): boolean => {
    totalBytes += delta;
    if (totalBytes >= maxBufferBytes && !budgetExceeded) {
      budgetExceeded = true;
      options.onBudgetExceeded?.();
      return false;
    }
    return !budgetExceeded;
  };

  if (wantVideo) {
    const wcConfig = await selectWebCodecsConfig(width, height, config.targetFps);
    if (wcConfig) {
      try {
        videoEncoder = new VideoEncoder({
          output: (chunk, metadata) => {
            if (disposed) return;
            const desc = metadata?.decoderConfig?.description;
            if (desc && !avcDecoderConfig) {
              avcDecoderConfig = ArrayBuffer.isView(desc)
                ? new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength).slice()
                : new Uint8Array(desc).slice();
            }
            const bytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(bytes);
            addBytes(bytes.byteLength);
            videoSamples.push({
              data: bytes,
              timestampUs: Math.max(0, Math.round(chunk.timestamp)),
              ...(chunk.duration !== null && chunk.duration !== undefined && chunk.duration > 0
                ? { durationUs: Math.round(chunk.duration) }
                : {}),
              isKey: chunk.type === "key",
            });
          },
          error: (err) => {
            options.onError?.(err instanceof Error ? err : new Error(String(err)));
          },
        });
        videoEncoder.configure(wcConfig);
        videoBackend = "webcodecs-mp4";
      } catch {
        try { videoEncoder?.close(); } catch { /* ignore */ }
        videoEncoder = null;
      }
    }

    if (!videoEncoder) {
      const mrCandidate = selectMediaRecorderCandidate();
      if (mrCandidate) {
        const streamSurface = createStagingCanvas(doc, width, height);
        const captureStreamFn = (streamSurface.canvas as HTMLCanvasElement & { captureStream?(fps?: number): MediaStream }).captureStream;
        if (typeof captureStreamFn === "function") {
          mediaStreamCanvas = streamSurface;
          mediaStream = captureStreamFn.call(streamSurface.canvas, 0);
          mediaRecorder = new MediaRecorder(mediaStream, {
            mimeType: mrCandidate.mime,
            videoBitsPerSecond: estimateVideoBitrate(width, height, config.targetFps),
          });
          mediaRecorderMime = mrCandidate.mime;
          mediaRecorderExt = mrCandidate.ext;
          videoBackend = mrCandidate.backend;
          mediaRecorder.ondataavailable = (event) => {
            if (disposed || !event.data || event.data.size === 0) return;
            mediaChunks.push(event.data);
            addBytes(event.data.size);
          };
          mediaStoppedPromise = new Promise(resolve => {
            mediaRecorder!.onstop = () => resolve();
          });
          mediaRecorder.start(1000);
        }
      }
    }
  }

  return {
    get width() { return width; },
    get height() { return height; },
    get videoBackend() { return videoBackend; },
    get capturedCount() { return capturedCount; },
    get encodedFrameCount() { return encodedFrameCount; },
    get totalBytes() { return totalBytes; },
    get droppedByEncoder() { return droppedByEncoder; },
    get budgetExceeded() { return budgetExceeded; },

    captureRenderedFrame(sourceCanvas: HTMLCanvasElement, input: CapturedFrameInput): boolean {
      if (disposed || finished || budgetExceeded) return false;
      if (sourceCanvas.width < 1 || sourceCanvas.height < 1) return false;

      const slot = stagingPool.find(item => !item.busy);
      if (!slot) {
        droppedByEncoder++;
        return false;
      }

      try {
        slot.ctx.drawImage(sourceCanvas, 0, 0, width, height);
      } catch {
        return false;
      }

      const file = wantFrames ? frameFileName(input.frameIndex, config.imageFormat) : null;
      const meta: CapturedFrameMetadata = {
        frameIndex: input.frameIndex,
        renderFrame: input.renderFrame,
        perfMs: input.perfMs,
        elapsedMs: input.elapsedMs,
        dtRenderMs: input.dtRenderMs,
        dtCaptureMs: input.dtCaptureMs,
        width,
        height,
        file,
        bytes: 0,
        ...(input.camera ? { camera: input.camera } : {}),
        view: input.view,
        ...(input.telemetry ? { telemetry: input.telemetry } : {}),
      };
      allFrameMetadata.push(meta);
      capturedCount++;

      // Video path (synchronous VideoFrame wrap + immediate close, or MediaRecorder manual requestFrame).
      if (wantVideo && videoEncoder && videoEncoder.state === "configured") {
        if (videoEncoder.encodeQueueSize <= MAX_VIDEO_QUEUE_SIZE) {
          const timestampUs = Math.max(0, Math.round(input.elapsedMs * 1000));
          const isKey = capturedCount === 1
            || framesSinceKeyframe >= KEYFRAME_INTERVAL_FRAMES
            || input.elapsedMs - lastKeyframeAtMs >= KEYFRAME_INTERVAL_MS;
          let frame: VideoFrame | null = null;
          try {
            frame = new VideoFrame(slot.canvas, { timestamp: timestampUs });
            videoEncoder.encode(frame, { keyFrame: isKey });
            if (isKey) {
              lastKeyframeAtMs = input.elapsedMs;
              framesSinceKeyframe = 0;
            } else {
              framesSinceKeyframe++;
            }
          } catch (error) {
            droppedByEncoder++;
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
          } finally {
            frame?.close();
          }
        } else {
          droppedByEncoder++;
        }
      } else if (wantVideo && mediaRecorder && mediaRecorder.state === "recording" && mediaStreamCanvas && mediaStream) {
        mediaStreamCanvas.ctx.drawImage(slot.canvas, 0, 0, width, height);
        const track = mediaStream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?(): void }) | undefined;
        track?.requestFrame?.();
      }

      // Async compressed frame encoding (WebP/JPEG/PNG) with bounded slot reuse.
      if (wantFrames && file) {
        slot.busy = true;
        const job = encodeCanvasBlob(slot.canvas, config.imageFormat, config.imageQuality)
          .then(bytes => {
            if (disposed) return;
            meta.bytes = bytes.byteLength;
            encodedFrames.push({ name: file, bytes, meta });
            encodedFrameCount++;
            addBytes(bytes.byteLength);
          })
          .catch(error => {
            droppedByEncoder++;
            options.onError?.(error instanceof Error ? error : new Error(String(error)));
          })
          .finally(() => {
            slot.busy = false;
            pendingEncodes.delete(job);
          });
        pendingEncodes.add(job);
      }

      return true;
    },

    async finish(): Promise<CaptureArtifacts> {
      if (finished) {
        throw new Error("Capture session has already finished.");
      }
      finished = true;

      if (pendingEncodes.size > 0) {
        await Promise.allSettled([...pendingEncodes]);
      }
      // Keep frame order deterministic even if async encodes resolved out of order.
      encodedFrames.sort((a, b) => a.meta.frameIndex - b.meta.frameIndex);

      let videoBlob: Blob | null = null;
      let videoMime: string | null = null;
      let videoExtension: "mp4" | "webm" | null = null;

      if (videoEncoder) {
        try {
          if (videoEncoder.state === "configured") {
            await videoEncoder.flush();
          }
        } finally {
          try { videoEncoder.close(); } catch { /* ignore */ }
          videoEncoder = null;
        }
        if (videoSamples.length > 0 && avcDecoderConfig) {
          videoBlob = muxH264ToMp4Blob(videoSamples, {
            width,
            height,
            avcDecoderConfig,
            fallbackFrameDurationMs: 1000 / Math.max(1, config.targetFps),
          });
          videoMime = "video/mp4";
          videoExtension = "mp4";
        }
      } else if (mediaRecorder) {
        if (mediaRecorder.state !== "inactive") {
          mediaRecorder.stop();
        }
        await mediaStoppedPromise;
        for (const track of mediaStream?.getTracks() ?? []) track.stop();
        mediaStream = null;
        mediaRecorder = null;
        if (mediaChunks.length > 0 && mediaRecorderMime && mediaRecorderExt) {
          videoBlob = new Blob(mediaChunks, { type: mediaRecorderMime });
          videoMime = mediaRecorderMime;
          videoExtension = mediaRecorderExt;
        }
      }

      const manifest: CaptureManifest = {
        schema: "foss-earth.capture-manifest",
        version: 1,
        createdAtIso: new Date().toISOString(),
        targetFps: config.targetFps,
        imageFormat: wantFrames ? config.imageFormat : null,
        imageQuality: wantFrames ? config.imageQuality : null,
        width,
        height,
        capturedFrameCount: wantFrames ? encodedFrames.length : allFrameMetadata.length,
        droppedByEncoder,
        budgetExceeded,
        frames: wantFrames ? encodedFrames.map(item => item.meta) : allFrameMetadata,
      };

      return {
        frames: [...encodedFrames],
        manifest,
        videoBlob,
        videoMime,
        videoExtension,
        videoBackend,
        totalBytes,
        droppedByEncoder,
        budgetExceeded,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      finished = true;
      try { videoEncoder?.close(); } catch { /* ignore */ }
      videoEncoder = null;
      try {
        if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
      } catch { /* ignore */ }
      for (const track of mediaStream?.getTracks() ?? []) track.stop();
      mediaStream = null;
      mediaRecorder = null;
      mediaStreamCanvas = null;
      stagingPool.length = 0;
      encodedFrames.length = 0;
      videoSamples.length = 0;
      mediaChunks.length = 0;
    },
  };
}

/** Packages captured frames, `manifest.json`, and `camera-track.json` into a `.zip` Blob. */
export function buildCaptureArchiveBlob(artifacts: CaptureArtifacts, track: CameraTrack | null): Blob {
  const encoder = new TextEncoder();
  const entries: ZipEntry[] = [
    { name: "manifest.json", data: encoder.encode(`${JSON.stringify(artifacts.manifest, null, 2)}\n`) },
  ];
  if (track) {
    entries.push({ name: "camera-track.json", data: encoder.encode(`${serializeTrackJson(track, true)}\n`) });
  }
  for (const frame of artifacts.frames) {
    entries.push({ name: frame.name, data: frame.bytes });
  }
  return buildZipBlob(entries);
}
