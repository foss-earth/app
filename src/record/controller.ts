/**
 * Camera recording, playback (real-time & deterministic fixed-dt), and live/replay
 * frame & video capture controller (docs/docs/proposals/camera-recording-capture.html).
 *
 * Zero idle overhead: no render observers or animation frames are attached while idle.
 */
import type { GlobeViewState, NavigationSnapshot } from "@foss-earth/engine";
import type { ParameterValue, SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { isSensitiveSettingId } from "../agent/redact";
import {
  buildCaptureArchiveBlob,
  createFrameCaptureSession,
  DEFAULT_MAX_BUFFER_BYTES,
  probeCaptureCapabilities,
  type CaptureArtifacts,
  type CaptureCapabilities,
  type CaptureConfig,
  type CaptureContentMode,
  type FrameCaptureSession,
  type FrameImageFormat,
} from "./capture";
import { clampTargetFps, createFrameCapturePacer, type FrameCapturePacer } from "./pacer";
import {
  CAMERA_TRACK_SCHEMA,
  CAMERA_TRACK_VERSION,
  cameraPoseEquals,
  cameraPoseFromSnapshot,
  parseCameraTrack,
  sampleTrackAt,
  sanitizeSettingsSnapshot,
  serializeTrackJson,
  serializeTrackNdjson,
  snapshotFromSample,
  type CameraTrack,
  type CameraTrackSample,
  type CameraTrackSkyTime,
  type FrameTelemetry,
} from "./track";

export type RecorderActivityState =
  | "idle"
  | "recording"
  | "recording-paused"
  | "playing"
  | "playing-paused"
  | "finalizing";

export type PlaybackTimingMode = "realtime" | "fixed-dt";

export interface PlaybackOptions {
  mode: PlaybackTimingMode;
  speed: number;
  loop: boolean;
  fixedDtMs: number;
  waitForTiles: boolean;
  restoreSkyTime: boolean;
  applySettingsSnapshot: boolean;
  /** When true, captures rendered frames/video using the active CaptureConfig while playing back. */
  captureDuringPlayback: boolean;
}

export interface RecorderStateSnapshot {
  readonly activity: RecorderActivityState;
  readonly elapsedMs: number;
  readonly durationMs: number;
  readonly sampleCount: number;
  readonly renderedFrames: number;
  readonly capturedFrames: number;
  readonly droppedByEncoder: number;
  readonly captureBytes: number;
  readonly budgetExceeded: boolean;
  readonly playbackTimeMs: number;
  readonly playbackSampleIndex: number;
  readonly hasTrack: boolean;
  readonly hasFramesArchive: boolean;
  readonly hasVideo: boolean;
  readonly videoExtension: "mp4" | "webm" | null;
  readonly videoMime: string | null;
  readonly includeTelemetry: boolean;
  readonly showHudIndicator: boolean;
  readonly captureConfig: Readonly<CaptureConfig>;
  readonly playbackOptions: Readonly<PlaybackOptions>;
  readonly capabilities: CaptureCapabilities | null;
  readonly trackMetadata: CameraTrack["metadata"] | null;
  readonly notice: string | null;
  readonly error: string | null;
}

export interface RecorderSkyEnvironment {
  ev100?: number;
  meteredEv100?: number;
  adaptedEv100?: number;
  exposureHeld?: "dark" | "bright" | null;
  whiteLuminance?: number;
  exposure?: {
    evBase?: number;
    evDisplay?: number;
    evTarget?: number;
    activeShare?: number;
    settled?: boolean;
  } | null;
  illumination?: {
    utcMs?: number;
    sunElevationDeg?: number;
    sunAzimuthDeg?: number;
  };
}

export interface RecorderAppPorts {
  window: Window;
  settings: SettingsRegistry;
  appBuild: string;
  rendererMode(): string;
  getCanvas(): HTMLCanvasElement | null;
  getFps?(): number | null;
  isStreamingTiles?(): boolean;
  captureCamera(): NavigationSnapshot | null;
  restoreCamera(snapshot: NavigationSnapshot): boolean;
  getViewState(): GlobeViewState | null;
  setViewState(partial: Partial<GlobeViewState>): void;
  requestRender(): void;
  getSkyEnvironment(): RecorderSkyEnvironment | null;
  /** Fires after Babylon finishes scene render (ideal for sampling camera + telemetry). */
  subscribeAfterRender(listener: () => void): () => void;
  /** Fires at end of GPU frame before swapchain/backbuffer clears (ideal for canvas capture). */
  subscribeEndFrame(listener: () => void): () => void;
  nowMs?: () => number;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}

export interface RecorderAgentStatus {
  activity: RecorderActivityState;
  hasTrack: boolean;
  sampleCount: number;
  durationMs: number;
  playbackTimeMs: number;
  playbackSampleIndex: number;
  renderedFrames: number;
  capturedFrames: number;
  error: string | null;
}

export interface RecorderController {
  snapshot(): RecorderStateSnapshot;
  subscribe(listener: () => void): () => void;
  refreshCapabilities(): Promise<CaptureCapabilities>;
  setCaptureConfig(partial: Partial<CaptureConfig>): void;
  setPlaybackOptions(partial: Partial<PlaybackOptions>): void;
  setIncludeTelemetry(include: boolean): void;
  setShowHudIndicator(show: boolean): void;
  startRecording(): Promise<boolean>;
  pauseRecording(): void;
  resumeRecording(): void;
  stopRecording(): Promise<CameraTrack | null>;
  clear(): void;
  loadTrack(input: string | CameraTrack): CameraTrack;
  startPlayback(overrides?: Partial<PlaybackOptions> & { startTimeMs?: number }): Promise<boolean>;
  pausePlayback(): void;
  resumePlayback(): void;
  stopPlayback(): Promise<void>;
  seek(timeMs: number): CameraTrackSample | null;
  stepSample(index: number): CameraTrackSample | null;
  stepBy(delta: number): CameraTrackSample | null;
  getTrack(): CameraTrack | null;
  exportTrackJson(pretty?: boolean): string | null;
  exportTrackNdjson(): string | null;
  exportFramesZipBlob(): Blob | null;
  exportVideoBlob(): { blob: Blob; extension: "mp4" | "webm"; mime: string } | null;
  agentStatus(): RecorderAgentStatus;
  dispose(): void;
}

const HUD_INDICATOR_STORAGE_KEY = "foss-earth.record.hud-indicator";
const SKY_TIME_SETTING_IDS = ["sky.time.mode", "sky.time.date", "sky.time.utcHours"] as const;
const MAX_TILE_WAIT_MS = 2000;
const TILE_WAIT_POLL_MS = 32;
const FIXED_DT_FRAME_TIMEOUT_MS = 1000;

/** Setting prefixes captured in `metadata.settingsSnapshot` for reproducible visual debugging. */
const SNAPSHOT_SETTING_PREFIXES = [
  "sky.",
  "camera.",
  "renderer.exposure",
  "map.source.basemap",
  "map.source.terrain",
  "map.ocean",
  "map.detail.",
] as const;

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readHudPref(storage: Pick<Storage, "getItem"> | null | undefined): boolean {
  try {
    return storage?.getItem(HUD_INDICATOR_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveHudPref(storage: Pick<Storage, "setItem"> | null | undefined, show: boolean): void {
  try {
    storage?.setItem(HUD_INDICATOR_STORAGE_KEY, show ? "1" : "0");
  } catch {
    // Storage is best effort.
  }
}

function readSkyTime(settings: SettingsRegistry, env: RecorderSkyEnvironment | null): CameraTrackSkyTime {
  const mode = settings.has("sky.time.mode") && settings.get("sky.time.mode") === "fixed" ? "fixed" : "now";
  const dateRaw = settings.has("sky.time.date") ? settings.get("sky.time.date") : null;
  const hoursRaw = settings.has("sky.time.utcHours") ? settings.get("sky.time.utcHours") : null;
  const utcMs = finite(env?.illumination?.utcMs);
  return {
    mode,
    date: typeof dateRaw === "string" ? dateRaw : null,
    utcHours: finite(hoursRaw),
    utcMs,
  };
}

function fixedSkyValuesFromTrack(skyTime: CameraTrackSkyTime): Record<string, ParameterValue> | null {
  if (skyTime.mode === "fixed" && typeof skyTime.date === "string" && typeof skyTime.utcHours === "number" && Number.isFinite(skyTime.utcHours)) {
    return {
      "sky.time.mode": "fixed",
      "sky.time.date": skyTime.date,
      "sky.time.utcHours": skyTime.utcHours,
    };
  }
  if (typeof skyTime.utcMs === "number" && Number.isFinite(skyTime.utcMs)) {
    const d = new Date(skyTime.utcMs);
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const utcHours = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600 + d.getUTCMilliseconds() / 3_600_000;
    return {
      "sky.time.mode": "fixed",
      "sky.time.date": `${yyyy}-${mm}-${dd}`,
      "sky.time.utcHours": Math.round(utcHours * 10000) / 10000,
    };
  }
  return null;
}

function captureSettingsSnapshot(settings: SettingsRegistry): Record<string, ParameterValue> | undefined {
  const raw: Record<string, ParameterValue> = {};
  for (const spec of settings.list()) {
    if (spec.sensitive || isSensitiveSettingId(spec.id)) continue;
    if (!SNAPSHOT_SETTING_PREFIXES.some(prefix => spec.id.startsWith(prefix))) continue;
    const value = settings.get(spec.id);
    if (value !== undefined) raw[spec.id] = value;
  }
  return sanitizeSettingsSnapshot(raw);
}

function readTelemetry(ports: RecorderAppPorts): FrameTelemetry | undefined {
  const env = ports.getSkyEnvironment();
  const fps = finite(ports.getFps?.());
  const out: FrameTelemetry = {};
  if (fps !== null) out.fps = Math.round(fps * 10) / 10;
  if (env) {
    const utcMs = finite(env.illumination?.utcMs);
    const sunEl = finite(env.illumination?.sunElevationDeg);
    const sunAz = finite(env.illumination?.sunAzimuthDeg);
    if (utcMs !== null) out.utcMs = Math.round(utcMs);
    if (sunEl !== null) out.sunElevationDeg = Math.round(sunEl * 100) / 100;
    if (sunAz !== null) out.sunAzimuthDeg = Math.round(sunAz * 100) / 100;
    const ev100 = finite(env.ev100);
    const metered = finite(env.meteredEv100);
    const adapted = finite(env.adaptedEv100);
    const white = finite(env.whiteLuminance);
    if (ev100 !== null) out.ev100 = Math.round(ev100 * 1000) / 1000;
    if (metered !== null) out.meteredEv100 = Math.round(metered * 1000) / 1000;
    if (adapted !== null) out.adaptedEv100 = Math.round(adapted * 1000) / 1000;
    if (white !== null) out.whiteLuminance = Math.round(white * 100) / 100;
    if (env.exposureHeld === "dark" || env.exposureHeld === "bright" || env.exposureHeld === null) {
      out.exposureHeld = env.exposureHeld;
    }
    if (env.exposure) {
      const evBase = finite(env.exposure.evBase);
      const evTarget = finite(env.exposure.evTarget);
      const evDisplay = finite(env.exposure.evDisplay);
      const activeShare = finite(env.exposure.activeShare);
      if (evBase !== null) out.evBase = Math.round(evBase * 1000) / 1000;
      if (evTarget !== null) out.evTarget = Math.round(evTarget * 1000) / 1000;
      if (evDisplay !== null) out.evDisplay = Math.round(evDisplay * 1000) / 1000;
      if (activeShare !== null) out.activeShare = Math.round(activeShare * 1000) / 1000;
      if (typeof env.exposure.settled === "boolean") out.settled = env.exposure.settled;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createRecorderController(ports: RecorderAppPorts): RecorderController {
  const now = ports.nowMs ?? (() => ports.window.performance.now());
  const listeners = new Set<() => void>();

  let captureConfig: CaptureConfig = {
    mode: "video",
    targetFps: 30,
    maxEdge: 1280,
    imageFormat: "image/webp",
    imageQuality: 0.85,
    maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
  };

  let playbackOptions: PlaybackOptions = {
    mode: "realtime",
    speed: 1,
    loop: false,
    fixedDtMs: 1000 / 30,
    waitForTiles: false,
    restoreSkyTime: true,
    applySettingsSnapshot: false,
    captureDuringPlayback: false,
  };

  let includeTelemetry = true;
  let showHudIndicator = readHudPref(ports.storage);
  let capabilities: CaptureCapabilities | null = null;
  let activity: RecorderActivityState = "idle";
  let notice: string | null = null;
  let error: string | null = null;

  // Recorded or imported track + finalized capture artifacts.
  let track: CameraTrack | null = null;
  let artifacts: CaptureArtifacts | null = null;

  // Active recording state.
  let recSamples: CameraTrackSample[] = [];
  let recMetadata: CameraTrack["metadata"] | null = null;
  let recStartMs = 0;
  let recPausedAtMs: number | null = null;
  let recPausedTotalMs = 0;
  let recLastFrameElapsedMs = 0;
  let recRenderedFrames = 0;
  let recPacer: FrameCapturePacer | null = null;
  let captureSession: FrameCaptureSession | null = null;
  let offAfterRender: (() => void) | null = null;
  let offEndFrame: (() => void) | null = null;

  // Active playback state.
  let playbackTimeMs = 0;
  let playbackSampleIndex = 0;
  let playbackLastTickMs = 0;
  let playbackRafId: number | null = null;
  let playbackToken = 0;
  let savedSettingsBeforePlayback: Map<string, ParameterValue> | null = null;
  let activePlaybackOpts: PlaybackOptions | null = null;
  let disposed = false;

  const emit = (): void => {
    if (disposed) return;
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* Listener errors must not break recorder state. */ }
    }
  };

  const detachObservers = (): void => {
    offAfterRender?.();
    offAfterRender = null;
    offEndFrame?.();
    offEndFrame = null;
  };

  const cancelPlaybackRaf = (): void => {
    if (playbackRafId !== null) {
      ports.window.cancelAnimationFrame(playbackRafId);
      playbackRafId = null;
    }
  };

  const restoreSavedSettings = (): void => {
    if (!savedSettingsBeforePlayback) return;
    const toRestore: Record<string, ParameterValue> = {};
    for (const [id, value] of savedSettingsBeforePlayback) {
      if (ports.settings.has(id)) toRestore[id] = value;
    }
    savedSettingsBeforePlayback = null;
    if (Object.keys(toRestore).length > 0) {
      ports.settings.setMany(toRestore);
    }
  };

  const applyPlaybackEnvironment = (loadedTrack: CameraTrack, opts: PlaybackOptions): void => {
    restoreSavedSettings();
    const toApply: Record<string, ParameterValue> = {};
    if (opts.applySettingsSnapshot && loadedTrack.metadata.settingsSnapshot) {
      for (const [id, value] of Object.entries(loadedTrack.metadata.settingsSnapshot)) {
        if (isSensitiveSettingId(id) || !ports.settings.has(id)) continue;
        toApply[id] = value;
      }
    }
    if (opts.restoreSkyTime && loadedTrack.metadata.skyTime) {
      const skyVals = fixedSkyValuesFromTrack(loadedTrack.metadata.skyTime);
      if (skyVals) {
        for (const id of SKY_TIME_SETTING_IDS) {
          if (ports.settings.has(id) && skyVals[id] !== undefined) {
            toApply[id] = skyVals[id]!;
          }
        }
      }
    }
    const keys = Object.keys(toApply);
    if (keys.length === 0) return;
    const saved = new Map<string, ParameterValue>();
    for (const id of keys) {
      const current = ports.settings.get(id);
      if (current !== undefined) saved.set(id, current);
    }
    savedSettingsBeforePlayback = saved;
    ports.settings.setMany(toApply);
  };

  const readCurrentPose = (): { camera?: CameraTrackSample["camera"]; view: GlobeViewState } | null => {
    const snap = ports.captureCamera();
    if (snap) return cameraPoseFromSnapshot(snap);
    const view = ports.getViewState();
    return view ? { view } : null;
  };

  const applySamplePose = (sample: CameraTrackSample): boolean => {
    const snap = snapshotFromSample(sample);
    if (snap && ports.restoreCamera(snap)) {
      ports.requestRender();
      return true;
    }
    ports.setViewState(sample.view);
    ports.requestRender();
    return true;
  };

  const recordSampleNow = (elapsedMs: number, dtMs: number, renderFrame: number, force = false): CameraTrackSample | null => {
    const pose = readCurrentPose();
    if (!pose) return null;
    const prev = recSamples[recSamples.length - 1];
    if (!force && prev && cameraPoseEquals(prev, pose)) {
      return null;
    }
    const telemetry = includeTelemetry ? readTelemetry(ports) : undefined;
    const sample: CameraTrackSample = {
      i: recSamples.length,
      tMs: Math.round(elapsedMs * 1000) / 1000,
      dtMs: Math.round(dtMs * 1000) / 1000,
      renderFrame,
      ...(pose.camera ? { camera: pose.camera } : {}),
      view: pose.view,
      ...(telemetry ? { telemetry } : {}),
    };
    recSamples.push(sample);
    return sample;
  };

  const attachCaptureOnEndFrame = (
    pacer: FrameCapturePacer,
    session: FrameCaptureSession,
    getPoseAndTelemetry: () => { camera?: CameraTrackSample["camera"]; view: GlobeViewState; telemetry?: FrameTelemetry } | null,
  ): (() => void) => {
    return ports.subscribeEndFrame(() => {
      if (disposed) return;
      const decision = pacer.onRenderedFrame(now());
      if (!decision.capture || decision.captureIndex === null) return;
      const canvas = ports.getCanvas();
      if (!canvas) return;
      const info = getPoseAndTelemetry();
      if (!info) return;
      session.captureRenderedFrame(canvas, {
        frameIndex: decision.captureIndex,
        renderFrame: decision.renderFrame,
        perfMs: decision.perfMs,
        elapsedMs: decision.elapsedMs,
        dtRenderMs: decision.dtRenderMs,
        dtCaptureMs: decision.dtCaptureMs,
        ...(info.camera ? { camera: info.camera } : {}),
        view: info.view,
        ...(info.telemetry ? { telemetry: info.telemetry } : {}),
      });
      emit();
    });
  };

  const waitForNextEndFrame = (timeoutMs: number): Promise<boolean> => new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      off();
      resolve(ok);
    };
    const off = ports.subscribeEndFrame(() => finish(true));
    timer = setTimeout(() => finish(false), timeoutMs);
    ports.requestRender();
  });

  const waitForTilesIfRequested = async (token: number, waitForTiles: boolean): Promise<void> => {
    if (!waitForTiles || !ports.isStreamingTiles) return;
    const deadline = now() + MAX_TILE_WAIT_MS;
    while (!disposed && token === playbackToken && activity === "playing" && ports.isStreamingTiles() && now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, TILE_WAIT_POLL_MS));
    }
  };

  const finalizeCaptureSession = async (): Promise<void> => {
    const activeSession = captureSession;
    captureSession = null;
    if (!activeSession) return;
    try {
      artifacts = await activeSession.finish();
      if (artifacts.budgetExceeded) {
        notice = "Capture memory limit reached; kept all frames captured so far.";
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      activeSession.dispose();
    }
  };

  const stopRecording = async (): Promise<CameraTrack | null> => {
    if (activity !== "recording" && activity !== "recording-paused") return track;
    const stopNowMs = now();
    if (recPausedAtMs !== null) {
      recPausedTotalMs += Math.max(0, stopNowMs - recPausedAtMs);
      recPausedAtMs = null;
    }
    const finalElapsedMs = Math.max(recLastFrameElapsedMs, stopNowMs - recStartMs - recPausedTotalMs);
    // Ensure final camera pose is captured even if the user stopped moving earlier.
    recordSampleNow(finalElapsedMs, 0, recRenderedFrames, true);

    detachObservers();
    activity = "finalizing";
    emit();

    const durationMs = recSamples.length > 0
      ? Math.max(0, recSamples[recSamples.length - 1]!.tMs - recSamples[0]!.tMs)
      : 0;
    const builtTrack: CameraTrack = {
      schema: CAMERA_TRACK_SCHEMA,
      version: CAMERA_TRACK_VERSION,
      metadata: {
        ...(recMetadata ?? { recordedAtIso: new Date().toISOString() }),
        durationMs,
        sampleCount: recSamples.length,
        renderedFrameCount: recRenderedFrames,
      },
      samples: recSamples,
    };
    track = builtTrack;
    playbackTimeMs = 0;
    playbackSampleIndex = 0;

    await finalizeCaptureSession();
    recPacer = null;
    activity = "idle";
    emit();
    return track;
  };

  const stopPlayback = async (): Promise<void> => {
    if (activity !== "playing" && activity !== "playing-paused") return;
    playbackToken++;
    cancelPlaybackRaf();
    detachObservers();
    activity = "finalizing";
    emit();

    await finalizeCaptureSession();
    recPacer = null;
    activePlaybackOpts = null;
    restoreSavedSettings();
    activity = "idle";
    emit();
  };

  const runRealtimePlaybackTick = (token: number): void => {
    if (disposed || token !== playbackToken || activity !== "playing" || !track || !activePlaybackOpts) return;
    const currentMs = now();
    const dt = Math.max(0, currentMs - playbackLastTickMs);
    playbackLastTickMs = currentMs;

    const totalDuration = track.metadata.durationMs;
    const nextTime = playbackTimeMs + dt * activePlaybackOpts.speed;
    if (totalDuration <= 0 || nextTime >= totalDuration) {
      if (activePlaybackOpts.loop && totalDuration > 0 && !activePlaybackOpts.captureDuringPlayback) {
        playbackTimeMs = nextTime % totalDuration;
      } else {
        playbackTimeMs = totalDuration;
        const sampled = sampleTrackAt(track, playbackTimeMs);
        if (sampled) {
          playbackSampleIndex = sampled.index;
          applySamplePose(sampled.sample);
        }
        emit();
        void stopPlayback();
        return;
      }
    } else {
      playbackTimeMs = nextTime;
    }

    const sampled = sampleTrackAt(track, playbackTimeMs);
    if (sampled) {
      playbackSampleIndex = sampled.index;
      applySamplePose(sampled.sample);
    }
    emit();
    playbackRafId = ports.window.requestAnimationFrame(() => runRealtimePlaybackTick(token));
  };

  const runFixedDtPlayback = async (token: number): Promise<void> => {
    if (!track || !activePlaybackOpts) return;
    const loadedTrack = track;
    const opts = activePlaybackOpts;
    const stepMs = Math.max(1, opts.fixedDtMs);
    const totalDuration = loadedTrack.metadata.durationMs;
    let stepIndex = 0;

    while (!disposed && token === playbackToken) {
      if (activity === "playing-paused") {
        await new Promise(resolve => setTimeout(resolve, 40));
        continue;
      }
      if (activity !== "playing") return;

      const sampled = sampleTrackAt(loadedTrack, playbackTimeMs);
      if (!sampled) break;
      playbackSampleIndex = sampled.index;
      applySamplePose(sampled.sample);

      // Wait for Babylon to render this exact step pose.
      await waitForNextEndFrame(FIXED_DT_FRAME_TIMEOUT_MS);
      if (disposed || token !== playbackToken || activity !== "playing") return;

      if (opts.waitForTiles) {
        await waitForTilesIfRequested(token, true);
        if (disposed || token !== playbackToken || activity !== "playing") return;
        // One extra render after tiles finish streaming so the captured frame shows settled tiles.
        await waitForNextEndFrame(FIXED_DT_FRAME_TIMEOUT_MS);
        if (disposed || token !== playbackToken || activity !== "playing") return;
      }

      // Deterministic capture: capture exactly one frame per fixed-dt step with exact synthetic elapsed time.
      if (opts.captureDuringPlayback && captureSession) {
        const canvas = ports.getCanvas();
        if (canvas) {
          const livePose = readCurrentPose() ?? { camera: sampled.sample.camera, view: sampled.sample.view };
          const telemetry = includeTelemetry ? readTelemetry(ports) : undefined;
          captureSession.captureRenderedFrame(canvas, {
            frameIndex: stepIndex,
            renderFrame: stepIndex,
            perfMs: now(),
            elapsedMs: stepIndex * stepMs,
            dtRenderMs: stepIndex === 0 ? 0 : stepMs,
            dtCaptureMs: stepIndex === 0 ? 0 : stepMs,
            ...(livePose.camera ? { camera: livePose.camera } : {}),
            view: livePose.view,
            ...(telemetry ? { telemetry } : {}),
          });
        }
        if (captureSession.budgetExceeded) break;
      }

      stepIndex++;
      emit();

      if (totalDuration <= 0 || playbackTimeMs >= totalDuration) {
        if (opts.loop && totalDuration > 0 && !opts.captureDuringPlayback) {
          playbackTimeMs = 0;
        } else {
          break;
        }
      } else {
        playbackTimeMs = Math.min(totalDuration, playbackTimeMs + stepMs * opts.speed);
      }
    }

    if (!disposed && token === playbackToken && (activity === "playing" || activity === "playing-paused")) {
      await stopPlayback();
    }
  };

  return {
    snapshot(): RecorderStateSnapshot {
      const pacerStats = recPacer?.stats();
      const elapsedMs = activity === "recording"
        ? Math.max(0, now() - recStartMs - recPausedTotalMs)
        : activity === "recording-paused" && recPausedAtMs !== null
          ? Math.max(0, recPausedAtMs - recStartMs - recPausedTotalMs)
          : track?.metadata.durationMs ?? 0;

      return {
        activity,
        elapsedMs,
        durationMs: track?.metadata.durationMs ?? elapsedMs,
        sampleCount: activity === "recording" || activity === "recording-paused"
          ? recSamples.length
          : track?.samples.length ?? 0,
        renderedFrames: pacerStats ? pacerStats.renderedFrames : (track?.metadata.renderedFrameCount ?? recRenderedFrames),
        capturedFrames: captureSession
          ? captureSession.capturedCount
          : (artifacts?.manifest.capturedFrameCount ?? 0),
        droppedByEncoder: captureSession
          ? captureSession.droppedByEncoder
          : (artifacts?.droppedByEncoder ?? 0),
        captureBytes: captureSession
          ? captureSession.totalBytes
          : (artifacts?.totalBytes ?? 0),
        budgetExceeded: captureSession
          ? captureSession.budgetExceeded
          : (artifacts?.budgetExceeded ?? false),
        playbackTimeMs,
        playbackSampleIndex,
        hasTrack: track !== null && track.samples.length > 0,
        hasFramesArchive: Boolean(artifacts && artifacts.frames.length > 0),
        hasVideo: Boolean(artifacts?.videoBlob),
        videoExtension: artifacts?.videoExtension ?? null,
        videoMime: artifacts?.videoMime ?? null,
        includeTelemetry,
        showHudIndicator,
        captureConfig: { ...captureConfig },
        playbackOptions: { ...playbackOptions },
        capabilities,
        trackMetadata: track?.metadata ?? recMetadata,
        notice,
        error,
      };
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },

    async refreshCapabilities() {
      capabilities = await probeCaptureCapabilities();
      emit();
      return capabilities;
    },

    setCaptureConfig(partial) {
      captureConfig = {
        ...captureConfig,
        ...partial,
        targetFps: partial.targetFps !== undefined ? clampTargetFps(partial.targetFps) : captureConfig.targetFps,
        maxEdge: partial.maxEdge !== undefined ? Math.max(0, Math.round(partial.maxEdge)) : captureConfig.maxEdge,
        imageQuality: partial.imageQuality !== undefined
          ? Math.min(1, Math.max(0.1, partial.imageQuality))
          : captureConfig.imageQuality,
        maxBufferBytes: partial.maxBufferBytes !== undefined
          ? Math.max(1024 * 1024, Math.round(partial.maxBufferBytes))
          : captureConfig.maxBufferBytes,
      };
      recPacer?.setTargetFps(captureConfig.targetFps);
      emit();
    },

    setPlaybackOptions(partial) {
      playbackOptions = {
        ...playbackOptions,
        ...partial,
        speed: partial.speed !== undefined && Number.isFinite(partial.speed)
          ? Math.min(16, Math.max(0.1, partial.speed))
          : playbackOptions.speed,
        fixedDtMs: partial.fixedDtMs !== undefined && Number.isFinite(partial.fixedDtMs)
          ? Math.min(1000, Math.max(1, partial.fixedDtMs))
          : playbackOptions.fixedDtMs,
      };
      emit();
    },

    setIncludeTelemetry(include) {
      includeTelemetry = Boolean(include);
      emit();
    },

    setShowHudIndicator(show) {
      showHudIndicator = Boolean(show);
      saveHudPref(ports.storage, showHudIndicator);
      emit();
    },

    async startRecording(): Promise<boolean> {
      if (activity !== "idle") return false;
      error = null;
      notice = null;
      artifacts = null;

      const pose = readCurrentPose();
      if (!pose) {
        error = "Camera state is not available yet.";
        emit();
        return false;
      }

      const canvas = ports.getCanvas();
      const wantsVisualCapture = captureConfig.mode !== "camera-only";
      if (wantsVisualCapture) {
        if (!canvas || canvas.width < 1 || canvas.height < 1) {
          error = "Rendering canvas is not ready for frame capture.";
          emit();
          return false;
        }
        try {
          captureSession = await createFrameCaptureSession({
            document: ports.window.document,
            sourceWidth: canvas.width,
            sourceHeight: canvas.height,
            config: captureConfig,
            onBudgetExceeded: () => {
              notice = "Capture memory limit reached — stopping recording cleanly.";
              void stopRecording();
            },
            onError: (err) => {
              error = err.message;
              emit();
            },
          });
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          emit();
          return false;
        }
      }

      recSamples = [];
      recStartMs = now();
      recPausedAtMs = null;
      recPausedTotalMs = 0;
      recLastFrameElapsedMs = 0;
      recRenderedFrames = 0;
      recMetadata = {
        recordedAtIso: new Date().toISOString(),
        appBuild: ports.appBuild,
        rendererMode: ports.rendererMode(),
        viewport: canvas
          ? {
            width: canvas.clientWidth || canvas.width,
            height: canvas.clientHeight || canvas.height,
            devicePixelRatio: ports.window.devicePixelRatio || 1,
          }
          : undefined,
        skyTime: readSkyTime(ports.settings, ports.getSkyEnvironment()),
        settingsSnapshot: captureSettingsSnapshot(ports.settings),
        durationMs: 0,
        sampleCount: 0,
        renderedFrameCount: 0,
      };

      // Always record the initial pose at t=0.
      recordSampleNow(0, 0, 0, true);

      activity = "recording";
      offAfterRender = ports.subscribeAfterRender(() => {
        if (activity !== "recording") return;
        const frameNow = now();
        const elapsed = Math.max(0, frameNow - recStartMs - recPausedTotalMs);
        const dt = Math.max(0, elapsed - recLastFrameElapsedMs);
        recLastFrameElapsedMs = elapsed;
        recRenderedFrames++;
        recordSampleNow(elapsed, dt, recRenderedFrames, false);
        emit();
      });

      if (captureSession) {
        recPacer = createFrameCapturePacer({ targetFps: captureConfig.targetFps });
        offEndFrame = attachCaptureOnEndFrame(recPacer, captureSession, () => {
          const current = readCurrentPose();
          if (!current) return null;
          const telemetry = includeTelemetry ? readTelemetry(ports) : undefined;
          return { ...current, ...(telemetry ? { telemetry } : {}) };
        });
        // Trigger one frame immediately so the initial pose is captured even if the camera starts still.
        ports.requestRender();
      }

      emit();
      return true;
    },

    pauseRecording(): void {
      if (activity !== "recording") return;
      const pauseAt = now();
      recPausedAtMs = pauseAt;
      recPacer?.pause(pauseAt);
      activity = "recording-paused";
      emit();
    },

    resumeRecording(): void {
      if (activity !== "recording-paused") return;
      const resumeAt = now();
      if (recPausedAtMs !== null) {
        recPausedTotalMs += Math.max(0, resumeAt - recPausedAtMs);
        recPausedAtMs = null;
      }
      recPacer?.resume(resumeAt);
      activity = "recording";
      ports.requestRender();
      emit();
    },

    stopRecording,

    clear(): void {
      if (activity !== "idle") return;
      track = null;
      artifacts = null;
      recSamples = [];
      recMetadata = null;
      recRenderedFrames = 0;
      playbackTimeMs = 0;
      playbackSampleIndex = 0;
      notice = null;
      error = null;
      emit();
    },

    loadTrack(input: string | CameraTrack): CameraTrack {
      if (activity !== "idle") {
        throw new Error("Stop recording or playback before loading another camera track.");
      }
      const parsed = parseCameraTrack(input);
      track = parsed;
      artifacts = null;
      playbackTimeMs = 0;
      playbackSampleIndex = 0;
      notice = `Loaded ${parsed.samples.length} camera sample${parsed.samples.length === 1 ? "" : "s"} (${(parsed.metadata.durationMs / 1000).toFixed(2)} s).`;
      error = null;
      emit();
      return parsed;
    },

    async startPlayback(overrides?: Partial<PlaybackOptions> & { startTimeMs?: number }): Promise<boolean> {
      if (activity !== "idle") return false;
      if (!track || track.samples.length === 0) {
        error = "No camera track is loaded to play back.";
        emit();
        return false;
      }
      error = null;
      notice = null;

      const opts: PlaybackOptions = {
        ...playbackOptions,
        ...(overrides ?? {}),
      };
      activePlaybackOpts = opts;

      if (overrides?.startTimeMs !== undefined && Number.isFinite(overrides.startTimeMs)) {
        playbackTimeMs = Math.min(track.metadata.durationMs, Math.max(0, overrides.startTimeMs));
      } else if (playbackTimeMs >= track.metadata.durationMs) {
        playbackTimeMs = 0;
      }

      if (opts.captureDuringPlayback && captureConfig.mode !== "camera-only") {
        const canvas = ports.getCanvas();
        if (!canvas || canvas.width < 1 || canvas.height < 1) {
          error = "Rendering canvas is not ready for playback capture.";
          activePlaybackOpts = null;
          emit();
          return false;
        }
        artifacts = null;
        try {
          captureSession = await createFrameCaptureSession({
            document: ports.window.document,
            sourceWidth: canvas.width,
            sourceHeight: canvas.height,
            config: captureConfig,
            onBudgetExceeded: () => {
              notice = "Capture memory limit reached during playback — stopping cleanly.";
              void stopPlayback();
            },
            onError: (err) => {
              error = err.message;
              emit();
            },
          });
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          activePlaybackOpts = null;
          emit();
          return false;
        }
      }

      applyPlaybackEnvironment(track, opts);

      const token = ++playbackToken;
      activity = "playing";

      if (opts.mode === "realtime") {
        if (captureSession) {
          recPacer = createFrameCapturePacer({ targetFps: captureConfig.targetFps });
          offEndFrame = attachCaptureOnEndFrame(recPacer, captureSession, () => {
            const current = readCurrentPose();
            if (!current) return null;
            const telemetry = includeTelemetry ? readTelemetry(ports) : undefined;
            return { ...current, ...(telemetry ? { telemetry } : {}) };
          });
        }
        const initial = sampleTrackAt(track, playbackTimeMs);
        if (initial) {
          playbackSampleIndex = initial.index;
          applySamplePose(initial.sample);
        }
        playbackLastTickMs = now();
        emit();
        playbackRafId = ports.window.requestAnimationFrame(() => runRealtimePlaybackTick(token));
      } else {
        emit();
        void runFixedDtPlayback(token);
      }

      return true;
    },

    pausePlayback(): void {
      if (activity !== "playing") return;
      cancelPlaybackRaf();
      recPacer?.pause(now());
      activity = "playing-paused";
      emit();
    },

    resumePlayback(): void {
      if (activity !== "playing-paused" || !activePlaybackOpts) return;
      recPacer?.resume(now());
      activity = "playing";
      if (activePlaybackOpts.mode === "realtime") {
        playbackLastTickMs = now();
        const token = playbackToken;
        playbackRafId = ports.window.requestAnimationFrame(() => runRealtimePlaybackTick(token));
      }
      emit();
    },

    stopPlayback,

    seek(timeMs: number): CameraTrackSample | null {
      if (!track || track.samples.length === 0) return null;
      const clamped = Math.min(track.metadata.durationMs, Math.max(0, timeMs));
      playbackTimeMs = clamped;
      const sampled = sampleTrackAt(track, clamped);
      if (!sampled) return null;
      playbackSampleIndex = sampled.index;
      applySamplePose(sampled.sample);
      emit();
      return sampled.sample;
    },

    stepSample(index: number): CameraTrackSample | null {
      if (!track || track.samples.length === 0) return null;
      const clampedIndex = Math.min(track.samples.length - 1, Math.max(0, Math.round(index)));
      const sample = track.samples[clampedIndex]!;
      playbackSampleIndex = clampedIndex;
      playbackTimeMs = sample.tMs;
      applySamplePose(sample);
      emit();
      return sample;
    },

    stepBy(delta: number): CameraTrackSample | null {
      if (!track || track.samples.length === 0) return null;
      const target = Math.min(track.samples.length - 1, Math.max(0, playbackSampleIndex + Math.round(delta)));
      return this.stepSample(target);
    },

    getTrack(): CameraTrack | null {
      return track;
    },

    exportTrackJson(pretty = true): string | null {
      return track ? serializeTrackJson(track, pretty) : null;
    },

    exportTrackNdjson(): string | null {
      return track ? serializeTrackNdjson(track) : null;
    },

    exportFramesZipBlob(): Blob | null {
      if (!artifacts || artifacts.frames.length === 0) return null;
      return buildCaptureArchiveBlob(artifacts, track);
    },

    exportVideoBlob() {
      if (!artifacts?.videoBlob || !artifacts.videoExtension || !artifacts.videoMime) return null;
      return {
        blob: artifacts.videoBlob,
        extension: artifacts.videoExtension,
        mime: artifacts.videoMime,
      };
    },

    agentStatus(): RecorderAgentStatus {
      const snap = this.snapshot();
      return {
        activity: snap.activity,
        hasTrack: snap.hasTrack,
        sampleCount: snap.sampleCount,
        durationMs: snap.durationMs,
        playbackTimeMs: snap.playbackTimeMs,
        playbackSampleIndex: snap.playbackSampleIndex,
        renderedFrames: snap.renderedFrames,
        capturedFrames: snap.capturedFrames,
        error: snap.error,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      playbackToken++;
      cancelPlaybackRaf();
      detachObservers();
      captureSession?.dispose();
      captureSession = null;
      restoreSavedSettings();
      listeners.clear();
    },
  };
}

export type { CaptureContentMode, FrameImageFormat };
