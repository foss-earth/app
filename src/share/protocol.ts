/**
 * What a host and the people watching say to each other, inside sealed frames
 * (docs/docs/proposals/live-sharing.html). The host owns every message but `join` and `leave`.
 * Every message carries its sender's id and a sequence number, so a repeated or late frame is
 * dropped, and the sender's clock, so a guest can play motion back at the pace it was made.
 */
import type { ParameterValue } from "@g-ai/tabs-ui/settings";

export const SHARE_PROTOCOL = 1;

/** The globe camera: exactly what `restoreNavigationSnapshot` puts back. */
export interface CameraSample {
  /** Host clock, ms. */
  t: number;
  /** Orbit centre, ECEF metres. */
  c: [number, number, number];
  yaw: number;
  pitch: number;
  /** Metres from the centre. */
  r: number;
  /** Vertical field of view, radians. */
  fov: number;
  /** For display: latitude, longitude, heading, pitch, zoom metres. */
  v: [number, number, number, number, number];
}

/** A 360° image's view. */
export interface LookSample {
  t: number;
  h: number;
  p: number;
  f: number;
}

/** A scene the app offers by id, one under the app's address, or one elsewhere. */
export type SceneSource = { example: string } | { path: string } | { url: string };

export interface SceneShare {
  source: SceneSource;
  /** The 360° image the host is in or entering, or null on the map. */
  active: string | null;
  view: { headingDeg: number; pitchDeg: number; verticalFovDeg: number } | null;
}

export interface SideShare {
  tabs: string[];
  active: string | null;
  /** Tabs a context such as a 360° image put away; a guest neither opens nor closes them. */
  hidden: string[];
  /** True while the side's window is minimized. */
  collapsed?: boolean;
}

export interface WorkspaceShare {
  primary: SideShare;
  secondary: SideShare;
}

export type ShareMessage =
  | { type: "join" }
  | { type: "leave" }
  | { type: "state"; protocol: number; app: string; settings: Record<string, ParameterValue>; scene: SceneShare | null; workspace: WorkspaceShare | null; camera: CameraSample | null; look: LookSample | null }
  | { type: "settings"; set: Record<string, ParameterValue>; unset: string[] }
  | { type: "camera"; sample: CameraSample }
  | { type: "look"; sample: LookSample }
  | { type: "scene"; scene: SceneShare | null }
  | { type: "workspace"; workspace: WorkspaceShare }
  | { type: "end" };

export interface ShareEnvelope {
  /** The sender's id for this page load. */
  from: string;
  /** Increases with every message the sender seals. */
  n: number;
  body: ShareMessage;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeEnvelope(envelope: ShareEnvelope): Uint8Array {
  return encoder.encode(JSON.stringify(envelope));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const finiteList = (value: unknown, length: number): value is number[] => Array.isArray(value) && value.length === length && value.every(finite);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(entry => typeof entry === "string");

function isParameterValue(value: unknown): value is ParameterValue {
  if (typeof value === "string" || typeof value === "boolean" || finite(value)) return true;
  return isRecord(value) && finite(value.min) && finite(value.max);
}

export function isCameraSample(value: unknown): value is CameraSample {
  return isRecord(value) && finite(value.t) && finiteList(value.c, 3) && finite(value.yaw) && finite(value.pitch)
    && finite(value.r) && value.r > 0 && finite(value.fov) && value.fov > 0 && finiteList(value.v, 5);
}

export function isLookSample(value: unknown): value is LookSample {
  return isRecord(value) && finite(value.t) && finite(value.h) && finite(value.p) && finite(value.f) && value.f > 0;
}

function isSceneShare(value: unknown): value is SceneShare {
  if (!isRecord(value) || !isRecord(value.source)) return false;
  const source = value.source;
  const sourceOk = typeof source.example === "string" || typeof source.path === "string" || typeof source.url === "string";
  const view = value.view;
  const viewOk = view === null || (isRecord(view) && finite(view.headingDeg) && finite(view.pitchDeg) && finite(view.verticalFovDeg));
  return sourceOk && (value.active === null || typeof value.active === "string") && viewOk;
}

function isSide(value: unknown): value is SideShare {
  return isRecord(value) && strings(value.tabs) && (value.active === null || typeof value.active === "string") && strings(value.hidden)
    && (value.collapsed === undefined || typeof value.collapsed === "boolean");
}

export function isWorkspaceShare(value: unknown): value is WorkspaceShare {
  return isRecord(value) && isSide(value.primary) && isSide(value.secondary);
}

function isSettings(value: unknown): value is Record<string, ParameterValue> {
  return isRecord(value) && Object.values(value).every(isParameterValue);
}

function isMessage(value: unknown): value is ShareMessage {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "join": case "leave": case "end": return true;
    case "state":
      return finite(value.protocol) && typeof value.app === "string" && isSettings(value.settings)
        && (value.scene === null || isSceneShare(value.scene)) && (value.workspace === null || isWorkspaceShare(value.workspace))
        && (value.camera === null || isCameraSample(value.camera)) && (value.look === null || isLookSample(value.look));
    case "settings": return isSettings(value.set) && strings(value.unset);
    case "camera": return isCameraSample(value.sample);
    case "look": return isLookSample(value.sample);
    case "scene": return value.scene === null || isSceneShare(value.scene);
    case "workspace": return isWorkspaceShare(value.workspace);
    default: return false;
  }
}

/** The envelope in a frame's plaintext, or null when it is not one this version understands. */
export function decodeEnvelope(plaintext: Uint8Array): ShareEnvelope | null {
  let value: unknown;
  try { value = JSON.parse(decoder.decode(plaintext)); } catch { return null; }
  if (!isRecord(value) || typeof value.from !== "string" || !finite(value.n) || !isMessage(value.body)) return null;
  return { from: value.from, n: value.n, body: value.body };
}

/** Drops a frame seen before or overtaken by a later one from the same sender. */
export function createSequenceGuard(limit = 64) {
  const last = new Map<string, number>();
  return {
    accept(envelope: Pick<ShareEnvelope, "from" | "n">): boolean {
      const seen = last.get(envelope.from);
      if (seen !== undefined && envelope.n <= seen) return false;
      last.delete(envelope.from);
      last.set(envelope.from, envelope.n);
      // Senders come and go with page loads; the oldest are forgotten.
      if (last.size > limit) last.delete(last.keys().next().value!);
      return true;
    },
  };
}

/** Rounds to `digits` decimals, so unchanged values compare equal and messages stay short. */
export function round(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}
