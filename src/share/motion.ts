/**
 * Motion in a live share (docs/docs/proposals/live-sharing.html). The host sends where the camera is,
 * on its own frames, at most 30 times a second, and always the place it stops. A guest plays the
 * samples back a little behind real time, between the two that straddle that moment, so the camera
 * glides as the host's did however the samples arrive.
 */
import type { CameraSample, LookSample } from "./protocol";
import { round } from "./protocol";

/** Host clock milliseconds between samples. */
export const SAMPLE_INTERVAL_MS = 33;
/** How far behind the host a guest plays: room for samples that arrive unevenly. */
export const PLAYBACK_DELAY_MS = 120;
/** A sample after a pause starts moving this long before its time, not at the pause's start. */
const MAX_STEP_MS = 100;
/** The arrival times a guest's clock estimate keeps. */
const CLOCK_WINDOW_MS = 10_000;

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * Host side: called with the value on each frame, sends at most every `intervalMs`, and sends the
 * last value it was given once frames stop, so the guest ends where the host ended.
 */
export function createSampler<T>(options: { intervalMs?: number; key(value: T): string; send(value: T): void; now(): number; timers: Timers }) {
  const interval = options.intervalMs ?? SAMPLE_INTERVAL_MS;
  /** The last value offered, and the last sent. */
  let offeredKey: string | null = null;
  let sentKey: string | null = null;
  let sentAt = -Infinity;
  let pending: { value: T; key: string } | null = null;
  let timer: unknown = null;
  const flush = (): void => {
    if (timer !== null) { options.timers.clearTimeout(timer); timer = null; }
    if (pending === null) return;
    const { value, key } = pending;
    pending = null;
    sentAt = options.now();
    sentKey = key;
    options.send(value);
  };
  return {
    offer(value: T): void {
      const key = options.key(value);
      if (key === offeredKey) return;
      offeredKey = key;
      // Back where the guest already is: nothing to send.
      if (key === sentKey) { pending = null; return; }
      pending = { value, key };
      const wait = sentAt + interval - options.now();
      if (wait <= 0) flush();
      else timer ??= options.timers.setTimeout(() => { timer = null; flush(); }, wait);
    },
    /** Sends the next value even when it is the same, as after a guest joins. */
    reset(): void { offeredKey = null; sentKey = null; },
    stop(): void { if (timer !== null) options.timers.clearTimeout(timer); timer = null; pending = null; },
  };
}

export function cameraKey(sample: Omit<CameraSample, "t">): string {
  return [sample.c[0], sample.c[1], sample.c[2], sample.r].map(value => round(value, 3)).concat(
    [sample.yaw, sample.pitch, sample.fov].map(value => round(value, 6))).join(",");
}

export function lookKey(sample: Omit<LookSample, "t">): string {
  return [sample.h, sample.p, sample.f].map(value => round(value, 3)).join(",");
}

/** The shorter way round from a to b, in the unit whose full turn is `turn`. */
function angleLerp(a: number, b: number, s: number, turn: number): number {
  let delta = (b - a) % turn;
  if (delta > turn / 2) delta -= turn;
  if (delta < -turn / 2) delta += turn;
  return a + delta * s;
}
const lerp = (a: number, b: number, s: number): number => a + (b - a) * s;

export function interpolateCamera(a: CameraSample, b: CameraSample, s: number): CameraSample {
  return {
    t: lerp(a.t, b.t, s),
    c: [lerp(a.c[0], b.c[0], s), lerp(a.c[1], b.c[1], s), lerp(a.c[2], b.c[2], s)],
    yaw: angleLerp(a.yaw, b.yaw, s, Math.PI * 2),
    pitch: lerp(a.pitch, b.pitch, s),
    // Zoom feels even in ratios, not metres.
    r: Math.exp(lerp(Math.log(a.r), Math.log(b.r), s)),
    fov: lerp(a.fov, b.fov, s),
    v: [lerp(a.v[0], b.v[0], s), angleLerp(a.v[1], b.v[1], s, 360), angleLerp(a.v[2], b.v[2], s, 360), lerp(a.v[3], b.v[3], s), Math.exp(lerp(Math.log(Math.max(a.v[4], 1e-3)), Math.log(Math.max(b.v[4], 1e-3)), s))],
  };
}

export function interpolateLook(a: LookSample, b: LookSample, s: number): LookSample {
  return { t: lerp(a.t, b.t, s), h: angleLerp(a.h, b.h, s, 360), p: lerp(a.p, b.p, s), f: Math.exp(lerp(Math.log(a.f), Math.log(b.f), s)) };
}

/**
 * Guest side: when a sample from the host clock should play on this one. Each sample arrives no
 * sooner than its network delay; the smallest gap seen lately is that delay plus the clocks' offset.
 */
export function createClock() {
  const seen: { at: number; gap: number }[] = [];
  let offset: number | null = null;
  return {
    observe(hostTime: number, arrived: number): void {
      seen.push({ at: arrived, gap: arrived - hostTime });
      while (seen.length > 1 && seen[0]!.at < arrived - CLOCK_WINDOW_MS) seen.shift();
      offset = Math.min(...seen.map(entry => entry.gap));
    },
    /** Host time to show now, or null before any sample. */
    hostTime(now: number, delayMs = PLAYBACK_DELAY_MS): number | null {
      return offset === null ? null : now - offset - delayMs;
    },
  };
}

export interface Player<T extends { t: number }> {
  push(sample: T, arrived: number): void;
  /** Shows the sample due now. True while motion is still to come and can be shown. */
  step(now: number): boolean;
  /** Shows the sample due on the next step even if it was shown, as once a 360° image has opened. */
  retry(): void;
  /** Drops the samples, as when the host goes into a 360° image. */
  clear(): void;
  latest(): T | null;
}

/**
 * Plays samples back through `apply`, on whatever frames the guest draws. `apply` returns false
 * when it cannot show a sample now, as on the globe while the guest is still in a 360° image: the
 * player then waits for the next sample or a `retry()`.
 */
export function createPlayer<T extends { t: number }>(options: { interpolate(a: T, b: T, s: number): T; apply(sample: T): boolean | void; delayMs?: number }): Player<T> {
  const clock = createClock();
  let samples: T[] = [];
  let shown: T | null = null;
  /** Drops the samples already played: keeps the one before `time` and those after it. */
  const prune = (time: number): void => {
    let drop = 0;
    while (drop < samples.length - 1 && samples[drop + 1]!.t <= time) drop++;
    if (drop) samples = samples.slice(drop);
  };
  return {
    push(sample, arrived) {
      clock.observe(sample.t, arrived);
      // A sample from before the last one shown or kept is out of order: the later one stands.
      const last = samples.at(-1);
      if (last && sample.t <= last.t) return;
      samples.push(sample);
      // A page in the background draws no frames: keep what playback still needs, not every sample.
      const time = clock.hostTime(arrived, options.delayMs);
      if (time !== null) prune(time);
    },
    step(now) {
      const time = clock.hostTime(now, options.delayMs);
      if (time === null || samples.length === 0) return false;
      prune(time);
      const [a, b] = samples;
      let next: T;
      if (time < a!.t) {
        // Not due yet. A guest that has shown nothing, as on joining, goes there at once.
        if (shown !== null) return true;
        next = a!;
      } else if (!b) {
        next = a!;
      } else {
        const start = Math.max(a!.t, b.t - MAX_STEP_MS);
        next = time <= start ? a! : options.interpolate(a!, b, (time - start) / (b.t - start));
      }
      if (next !== shown) {
        if (options.apply(next) === false) return false;
        shown = next;
      }
      return samples.length > 1 || time < a!.t;
    },
    retry() { shown = null; },
    clear() { samples = []; shown = null; },
    latest: () => samples.at(-1) ?? null,
  };
}
