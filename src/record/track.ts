/**
 * Versioned camera track model, serialization (JSON & NDJSON), validation, and
 * antimeridian-/pole-safe interpolation (docs/docs/proposals/camera-recording-capture.html).
 */
import type { GlobeViewState, NavigationSnapshot } from "@foss-earth/engine";
import type { ParameterValue } from "@g-ai/tabs-ui/settings";
import { isSensitiveSettingId } from "../agent/redact";

export const CAMERA_TRACK_SCHEMA = "foss-earth.camera-track" as const;
export const CAMERA_TRACK_VERSION = 1 as const;

export interface CameraPoseEcef {
  /** Orbit centre in ECEF metres. */
  center: [number, number, number];
  /** Radians. */
  yaw: number;
  /** Radians. */
  pitch: number;
  /** Orbit distance in metres (> 0). */
  radius: number;
  /** Vertical field of view in radians (> 0). */
  fov: number;
}

export type CameraPoseView = GlobeViewState;

export interface FrameTelemetry {
  fps?: number | null;
  utcMs?: number | null;
  sunElevationDeg?: number | null;
  sunAzimuthDeg?: number | null;
  ev100?: number | null;
  meteredEv100?: number | null;
  adaptedEv100?: number | null;
  evBase?: number | null;
  evTarget?: number | null;
  evDisplay?: number | null;
  activeShare?: number | null;
  settled?: boolean | null;
  exposureHeld?: "dark" | "bright" | null;
  whiteLuminance?: number | null;
}

export interface CameraTrackSample {
  /** Sequential sample index (0-based). */
  i: number;
  /** Elapsed time from recording start in milliseconds (monotonic, >= 0). */
  tMs: number;
  /** Milliseconds since previous rendered frame (>= 0). */
  dtMs: number;
  /** Monotonic rendered frame index when this sample was captured. */
  renderFrame: number;
  /** Exact ECEF orbit state when available (preferred for bit-exact playback). */
  camera?: CameraPoseEcef;
  /** Human-readable geodetic view state. */
  view: CameraPoseView;
  /** Optional sky/exposure/performance telemetry captured on the same frame. */
  telemetry?: FrameTelemetry;
}

export interface CameraTrackSkyTime {
  mode: "now" | "fixed";
  date?: string | null;
  utcHours?: number | null;
  utcMs?: number | null;
}

export interface CameraTrackViewport {
  width: number;
  height: number;
  devicePixelRatio: number;
}

export interface CameraTrackMetadata {
  recordedAtIso: string;
  appBuild?: string;
  rendererMode?: string;
  viewport?: CameraTrackViewport;
  skyTime?: CameraTrackSkyTime;
  settingsSnapshot?: Record<string, ParameterValue>;
  durationMs: number;
  sampleCount: number;
  renderedFrameCount?: number;
  notes?: string;
}

export interface CameraTrack {
  schema: typeof CAMERA_TRACK_SCHEMA;
  version: typeof CAMERA_TRACK_VERSION;
  metadata: CameraTrackMetadata;
  samples: CameraTrackSample[];
}

export interface SampledTrackPose {
  sample: CameraTrackSample;
  /** Lower bounding sample index in `track.samples`. */
  index: number;
  /** Interpolation factor in [0, 1] between `index` and `index + 1`. */
  alpha: number;
}

const TWO_PI = Math.PI * 2;
const POSE_EPS_METERS = 1e-4;
const POSE_EPS_RAD = 1e-6;
const POSE_EPS_DEG = 1e-6;
const MIN_RADIUS_METERS = 1e-3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isParameterValue(value: unknown): value is ParameterValue {
  if (typeof value === "string" || typeof value === "boolean" || isFiniteNumber(value)) return true;
  if (!isRecord(value)) return false;
  return isFiniteNumber(value.min) && isFiniteNumber(value.max) && Object.keys(value).length === 2;
}

function roundTo(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

/** Shortest signed angular delta from `from` to `to` in a full turn (`2π` or `360`). */
export function shortestAngleDelta(from: number, to: number, turn: number): number {
  let delta = (to - from) % turn;
  if (delta > turn / 2) delta -= turn;
  if (delta < -turn / 2) delta += turn;
  return delta;
}

/** Shortest-arc angular interpolation from `a` to `b` for a full turn (`2π` or `360`). */
export function angleLerp(a: number, b: number, s: number, turn: number): number {
  return a + shortestAngleDelta(a, b, turn) * s;
}

/** Normalizes longitude to [-180, 180]. */
export function normalizeLongitudeDeg(lonDeg: number): number {
  let lon = ((lonDeg + 180) % 360 + 360) % 360 - 180;
  if (lon === -180 && lonDeg > 0) lon = 180;
  return lon;
}

/** Normalizes heading to [0, 360). */
export function normalizeHeadingDeg(headingDeg: number): number {
  const norm = ((headingDeg % 360) + 360) % 360;
  return norm === 360 ? 0 : norm;
}

function lerp(a: number, b: number, s: number): number {
  return a + (b - a) * s;
}

function logLerp(a: number, b: number, s: number): number {
  const safeA = Math.max(a, MIN_RADIUS_METERS);
  const safeB = Math.max(b, MIN_RADIUS_METERS);
  return Math.exp(lerp(Math.log(safeA), Math.log(safeB), s));
}

/** Converts an engine `NavigationSnapshot` to serializable ECEF + geodetic poses. */
export function cameraPoseFromSnapshot(snapshot: NavigationSnapshot): { camera: CameraPoseEcef; view: CameraPoseView } {
  const { camera, view } = snapshot;
  return {
    camera: {
      center: [camera.center.x, camera.center.y, camera.center.z],
      yaw: camera.yaw,
      pitch: camera.pitch,
      radius: camera.radius,
      fov: camera.fov,
    },
    view: {
      latDeg: roundTo(view.latDeg, 7),
      lonDeg: roundTo(view.lonDeg, 7),
      headingDeg: roundTo(view.headingDeg, 4),
      pitchDeg: roundTo(view.pitchDeg, 4),
      zoomMeters: roundTo(view.zoomMeters, 3),
    },
  };
}

/** Converts a track sample back into a `NavigationSnapshot` if ECEF camera data is present. */
export function snapshotFromSample(sample: Pick<CameraTrackSample, "camera" | "view">): NavigationSnapshot | null {
  if (!sample.camera) return null;
  const { center, yaw, pitch, radius, fov } = sample.camera;
  return {
    version: 1,
    camera: {
      center: { x: center[0], y: center[1], z: center[2] },
      yaw,
      pitch,
      radius,
      fov,
    },
    view: { ...sample.view },
  };
}

/** True when two camera poses are effectively identical (within sub-pixel/sub-millimetre epsilon). */
export function cameraPoseEquals(
  a: Pick<CameraTrackSample, "camera" | "view">,
  b: Pick<CameraTrackSample, "camera" | "view">,
): boolean {
  if (a.camera && b.camera) {
    return (
      Math.abs(a.camera.center[0] - b.camera.center[0]) <= POSE_EPS_METERS
      && Math.abs(a.camera.center[1] - b.camera.center[1]) <= POSE_EPS_METERS
      && Math.abs(a.camera.center[2] - b.camera.center[2]) <= POSE_EPS_METERS
      && Math.abs(shortestAngleDelta(a.camera.yaw, b.camera.yaw, TWO_PI)) <= POSE_EPS_RAD
      && Math.abs(a.camera.pitch - b.camera.pitch) <= POSE_EPS_RAD
      && Math.abs(a.camera.radius - b.camera.radius) <= Math.max(POSE_EPS_METERS, a.camera.radius * 1e-7)
      && Math.abs(a.camera.fov - b.camera.fov) <= POSE_EPS_RAD
    );
  }
  return (
    Math.abs(a.view.latDeg - b.view.latDeg) <= POSE_EPS_DEG
    && Math.abs(shortestAngleDelta(a.view.lonDeg, b.view.lonDeg, 360)) <= POSE_EPS_DEG
    && Math.abs(shortestAngleDelta(a.view.headingDeg, b.view.headingDeg, 360)) <= POSE_EPS_DEG
    && Math.abs(a.view.pitchDeg - b.view.pitchDeg) <= POSE_EPS_DEG
    && Math.abs(a.view.zoomMeters - b.view.zoomMeters) <= Math.max(POSE_EPS_METERS, a.view.zoomMeters * 1e-7)
  );
}

/** Smoothly interpolates between two camera samples (shortest-arc angles, log-space zoom/radius). */
export function interpolateSample(a: CameraTrackSample, b: CameraTrackSample, rawAlpha: number): CameraTrackSample {
  const s = Math.min(1, Math.max(0, rawAlpha));
  if (s <= 0) return a;
  if (s >= 1) return b;

  const camera: CameraPoseEcef | undefined = a.camera && b.camera
    ? {
      center: [
        lerp(a.camera.center[0], b.camera.center[0], s),
        lerp(a.camera.center[1], b.camera.center[1], s),
        lerp(a.camera.center[2], b.camera.center[2], s),
      ],
      yaw: angleLerp(a.camera.yaw, b.camera.yaw, s, TWO_PI),
      pitch: lerp(a.camera.pitch, b.camera.pitch, s),
      radius: logLerp(a.camera.radius, b.camera.radius, s),
      fov: lerp(a.camera.fov, b.camera.fov, s),
    }
    : undefined;

  const view: CameraPoseView = {
    latDeg: lerp(a.view.latDeg, b.view.latDeg, s),
    lonDeg: normalizeLongitudeDeg(angleLerp(a.view.lonDeg, b.view.lonDeg, s, 360)),
    headingDeg: normalizeHeadingDeg(angleLerp(a.view.headingDeg, b.view.headingDeg, s, 360)),
    pitchDeg: lerp(a.view.pitchDeg, b.view.pitchDeg, s),
    zoomMeters: logLerp(a.view.zoomMeters, b.view.zoomMeters, s),
  };

  return {
    i: s < 0.5 ? a.i : b.i,
    tMs: lerp(a.tMs, b.tMs, s),
    dtMs: lerp(a.dtMs, b.dtMs, s),
    renderFrame: Math.round(lerp(a.renderFrame, b.renderFrame, s)),
    ...(camera ? { camera } : {}),
    view,
    ...(s < 0.5 ? (a.telemetry ? { telemetry: a.telemetry } : {}) : (b.telemetry ? { telemetry: b.telemetry } : {})),
  };
}

/** Evaluates a camera track at `timeMs` using binary search + interpolation. */
export function sampleTrackAt(track: CameraTrack, timeMs: number): SampledTrackPose | null {
  const { samples } = track;
  if (samples.length === 0) return null;
  if (samples.length === 1 || timeMs <= samples[0]!.tMs) {
    return { sample: samples[0]!, index: 0, alpha: 0 };
  }
  const lastIndex = samples.length - 1;
  if (timeMs >= samples[lastIndex]!.tMs) {
    return { sample: samples[lastIndex]!, index: lastIndex, alpha: 0 };
  }
  let lo = 0;
  let hi = lastIndex;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.tMs <= timeMs) lo = mid;
    else hi = mid;
  }
  const a = samples[lo]!;
  const b = samples[hi]!;
  const span = b.tMs - a.tMs;
  const alpha = span > 0 ? (timeMs - a.tMs) / span : 0;
  return {
    sample: interpolateSample(a, b, alpha),
    index: lo,
    alpha,
  };
}

/** Strips any sensitive settings from a snapshot before export or after import. */
export function sanitizeSettingsSnapshot(
  snapshot: Record<string, ParameterValue> | undefined,
): Record<string, ParameterValue> | undefined {
  if (!snapshot) return undefined;
  const clean: Record<string, ParameterValue> = {};
  for (const [id, value] of Object.entries(snapshot)) {
    if (isSensitiveSettingId(id)) continue;
    if (!isParameterValue(value)) continue;
    if (typeof value === "string" && /AIza[0-9A-Za-z_-]{20,}/.test(value)) continue;
    clean[id] = typeof value === "object" ? { min: value.min, max: value.max } : value;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

/** Serializes a camera track as pretty or compact JSON. */
export function serializeTrackJson(track: CameraTrack, pretty = true): string {
  const cleanTrack: CameraTrack = {
    schema: CAMERA_TRACK_SCHEMA,
    version: CAMERA_TRACK_VERSION,
    metadata: {
      ...track.metadata,
      ...(track.metadata.settingsSnapshot
        ? { settingsSnapshot: sanitizeSettingsSnapshot(track.metadata.settingsSnapshot) }
        : {}),
      sampleCount: track.samples.length,
      durationMs: track.samples.length > 0
        ? Math.max(0, track.samples[track.samples.length - 1]!.tMs - track.samples[0]!.tMs)
        : 0,
    },
    samples: track.samples,
  };
  return JSON.stringify(cleanTrack, null, pretty ? 2 : undefined);
}

/** Serializes a camera track as NDJSON (line 1 = header, subsequent lines = samples). */
export function serializeTrackNdjson(track: CameraTrack): string {
  const header = {
    type: "header",
    schema: CAMERA_TRACK_SCHEMA,
    version: CAMERA_TRACK_VERSION,
    metadata: {
      ...track.metadata,
      ...(track.metadata.settingsSnapshot
        ? { settingsSnapshot: sanitizeSettingsSnapshot(track.metadata.settingsSnapshot) }
        : {}),
      sampleCount: track.samples.length,
      durationMs: track.samples.length > 0
        ? Math.max(0, track.samples[track.samples.length - 1]!.tMs - track.samples[0]!.tMs)
        : 0,
    },
  };
  const lines = [JSON.stringify(header)];
  for (const sample of track.samples) {
    lines.push(JSON.stringify({ type: "sample", ...sample }));
  }
  return `${lines.join("\n")}\n`;
}

function parseCameraPoseEcef(value: unknown, label: string): CameraPoseEcef {
  if (!isRecord(value)) throw new Error(`${label}.camera must be an object.`);
  const center = value.center;
  if (!Array.isArray(center) || center.length !== 3 || !center.every(isFiniteNumber)) {
    throw new Error(`${label}.camera.center must be [x, y, z].`);
  }
  if (!isFiniteNumber(value.yaw) || !isFiniteNumber(value.pitch)) {
    throw new Error(`${label}.camera yaw/pitch must be finite numbers.`);
  }
  if (!isFiniteNumber(value.radius) || value.radius <= 0) {
    throw new Error(`${label}.camera.radius must be > 0.`);
  }
  if (!isFiniteNumber(value.fov) || value.fov <= 0 || value.fov >= Math.PI) {
    throw new Error(`${label}.camera.fov must be in (0, π).`);
  }
  return {
    center: [center[0], center[1], center[2]],
    yaw: value.yaw,
    pitch: value.pitch,
    radius: value.radius,
    fov: value.fov,
  };
}

function parseCameraPoseView(value: unknown, label: string): CameraPoseView {
  if (!isRecord(value)) throw new Error(`${label}.view must be an object.`);
  const { latDeg, lonDeg, headingDeg, pitchDeg, zoomMeters } = value;
  if (!isFiniteNumber(latDeg) || latDeg < -90 || latDeg > 90) throw new Error(`${label}.view.latDeg out of range.`);
  if (!isFiniteNumber(lonDeg) || lonDeg < -360 || lonDeg > 360) throw new Error(`${label}.view.lonDeg out of range.`);
  if (!isFiniteNumber(headingDeg)) throw new Error(`${label}.view.headingDeg must be finite.`);
  if (!isFiniteNumber(pitchDeg) || pitchDeg < -90 || pitchDeg > 90) throw new Error(`${label}.view.pitchDeg out of range.`);
  if (!isFiniteNumber(zoomMeters) || zoomMeters <= 0) throw new Error(`${label}.view.zoomMeters must be > 0.`);
  return {
    latDeg,
    lonDeg: normalizeLongitudeDeg(lonDeg),
    headingDeg: normalizeHeadingDeg(headingDeg),
    pitchDeg,
    zoomMeters,
  };
}

function parseTelemetry(value: unknown): FrameTelemetry | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) return undefined;
  const out: FrameTelemetry = {};
  const numKeys = [
    "fps", "utcMs", "sunElevationDeg", "sunAzimuthDeg",
    "ev100", "meteredEv100", "adaptedEv100", "evBase", "evTarget", "evDisplay",
    "activeShare", "whiteLuminance",
  ] as const;
  for (const key of numKeys) {
    const raw = value[key];
    if (raw === null || isFiniteNumber(raw)) out[key] = raw;
  }
  if (typeof value.settled === "boolean" || value.settled === null) out.settled = value.settled;
  if (value.exposureHeld === "dark" || value.exposureHeld === "bright" || value.exposureHeld === null) {
    out.exposureHeld = value.exposureHeld;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSample(raw: unknown, fallbackIndex: number): CameraTrackSample {
  const label = `samples[${fallbackIndex}]`;
  if (!isRecord(raw)) throw new Error(`${label} must be an object.`);
  if (!isFiniteNumber(raw.tMs) || raw.tMs < 0) throw new Error(`${label}.tMs must be a non-negative number.`);
  const dtMs = isFiniteNumber(raw.dtMs) && raw.dtMs >= 0 ? raw.dtMs : 0;
  const renderFrame = isFiniteNumber(raw.renderFrame) && raw.renderFrame >= 0 ? Math.round(raw.renderFrame) : fallbackIndex;
  const i = isFiniteNumber(raw.i) && raw.i >= 0 ? Math.round(raw.i) : fallbackIndex;
  const view = parseCameraPoseView(raw.view, label);
  const camera = raw.camera !== undefined ? parseCameraPoseEcef(raw.camera, label) : undefined;
  const telemetry = parseTelemetry(raw.telemetry);
  return {
    i,
    tMs: raw.tMs,
    dtMs,
    renderFrame,
    ...(camera ? { camera } : {}),
    view,
    ...(telemetry ? { telemetry } : {}),
  };
}

function parseMetadata(raw: unknown, samples: readonly CameraTrackSample[]): CameraTrackMetadata {
  const obj = isRecord(raw) ? raw : {};
  const recordedAtIso = typeof obj.recordedAtIso === "string" && obj.recordedAtIso.trim()
    ? obj.recordedAtIso
    : new Date().toISOString();
  let viewport: CameraTrackViewport | undefined;
  if (isRecord(obj.viewport) && isFiniteNumber(obj.viewport.width) && isFiniteNumber(obj.viewport.height)) {
    viewport = {
      width: Math.max(1, Math.round(obj.viewport.width)),
      height: Math.max(1, Math.round(obj.viewport.height)),
      devicePixelRatio: isFiniteNumber(obj.viewport.devicePixelRatio) && obj.viewport.devicePixelRatio > 0
        ? obj.viewport.devicePixelRatio
        : 1,
    };
  }
  let skyTime: CameraTrackSkyTime | undefined;
  if (isRecord(obj.skyTime) && (obj.skyTime.mode === "now" || obj.skyTime.mode === "fixed")) {
    skyTime = {
      mode: obj.skyTime.mode,
      ...(typeof obj.skyTime.date === "string" || obj.skyTime.date === null ? { date: obj.skyTime.date } : {}),
      ...(isFiniteNumber(obj.skyTime.utcHours) || obj.skyTime.utcHours === null ? { utcHours: obj.skyTime.utcHours } : {}),
      ...(isFiniteNumber(obj.skyTime.utcMs) || obj.skyTime.utcMs === null ? { utcMs: obj.skyTime.utcMs } : {}),
    };
  }
  let settingsSnapshot: Record<string, ParameterValue> | undefined;
  if (isRecord(obj.settingsSnapshot)) {
    const candidate: Record<string, ParameterValue> = {};
    for (const [id, val] of Object.entries(obj.settingsSnapshot)) {
      if (isParameterValue(val)) candidate[id] = val;
    }
    settingsSnapshot = sanitizeSettingsSnapshot(candidate);
  }
  const durationMs = samples.length > 0
    ? Math.max(0, samples[samples.length - 1]!.tMs - samples[0]!.tMs)
    : 0;
  return {
    recordedAtIso,
    ...(typeof obj.appBuild === "string" ? { appBuild: obj.appBuild } : {}),
    ...(typeof obj.rendererMode === "string" ? { rendererMode: obj.rendererMode } : {}),
    ...(viewport ? { viewport } : {}),
    ...(skyTime ? { skyTime } : {}),
    ...(settingsSnapshot ? { settingsSnapshot } : {}),
    durationMs,
    sampleCount: samples.length,
    ...(isFiniteNumber(obj.renderedFrameCount) && obj.renderedFrameCount >= 0
      ? { renderedFrameCount: Math.round(obj.renderedFrameCount) }
      : {}),
    ...(typeof obj.notes === "string" ? { notes: obj.notes } : {}),
  };
}

function validateTrackObject(raw: unknown): CameraTrack {
  if (!isRecord(raw)) throw new Error("Camera track must be a JSON object.");
  if (raw.schema !== CAMERA_TRACK_SCHEMA) {
    throw new Error(`Unsupported camera track schema: expected "${CAMERA_TRACK_SCHEMA}".`);
  }
  if (raw.version !== CAMERA_TRACK_VERSION) {
    throw new Error(`Unsupported camera track version: expected ${CAMERA_TRACK_VERSION}.`);
  }
  if (!Array.isArray(raw.samples) || raw.samples.length === 0) {
    throw new Error("Camera track must contain at least one sample.");
  }
  const samples = raw.samples.map((entry, idx) => parseSample(entry, idx));
  for (let i = 1; i < samples.length; i++) {
    if (samples[i]!.tMs < samples[i - 1]!.tMs) {
      throw new Error(`Camera track timestamps must be non-decreasing (samples[${i}].tMs < samples[${i - 1}].tMs).`);
    }
  }
  return {
    schema: CAMERA_TRACK_SCHEMA,
    version: CAMERA_TRACK_VERSION,
    metadata: parseMetadata(raw.metadata, samples),
    samples,
  };
}

/** Parses and validates a camera track from JSON text, NDJSON text, or a plain JS object. */
export function parseCameraTrack(input: string | unknown): CameraTrack {
  if (typeof input !== "string") return validateTrackObject(input);
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Camera track input is empty.");
  // Try standard JSON first.
  try {
    return validateTrackObject(JSON.parse(trimmed));
  } catch (jsonError) {
    // Fall back to NDJSON when multiple lines are present.
    const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length < 2) {
      throw jsonError instanceof Error ? jsonError : new Error("Invalid camera track JSON.");
    }
    let header: Record<string, unknown> | null = null;
    const rawSamples: unknown[] = [];
    for (let idx = 0; idx < lines.length; idx++) {
      let parsed: unknown;
      try { parsed = JSON.parse(lines[idx]!); }
      catch { throw new Error(`Invalid NDJSON on line ${idx + 1}.`); }
      if (!isRecord(parsed)) throw new Error(`NDJSON line ${idx + 1} must be a JSON object.`);
      if (idx === 0 && (parsed.type === "header" || parsed.schema === CAMERA_TRACK_SCHEMA)) {
        header = parsed;
      } else {
        rawSamples.push(parsed);
      }
    }
    if (!header) throw new Error("NDJSON camera track is missing a header line.");
    return validateTrackObject({
      schema: header.schema,
      version: header.version,
      metadata: header.metadata,
      samples: rawSamples,
    });
  }
}
