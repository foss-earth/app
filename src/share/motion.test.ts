// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createClock, createPlayer, createSampler, interpolateCamera, interpolateLook, type Timers } from "./motion";
import type { CameraSample, LookSample } from "./protocol";

function fakeTime() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  const timers: Timers = {
    setTimeout(callback, ms) { const id = next++; pending.set(id, { at: now + ms, callback }); return id; },
    clearTimeout(handle) { pending.delete(handle as number); },
  };
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      pending.delete(due[0]);
      now = due[1].at;
      due[1].callback();
    }
    now = end;
  };
  return { timers, advance, now: () => now };
}

describe("sampling the host's motion", () => {
  it("sends at most once an interval, and always the place motion stops", () => {
    const time = fakeTime();
    const sent: number[] = [];
    const sampler = createSampler<number>({ intervalMs: 33, key: String, send: value => sent.push(value), now: time.now, timers: time.timers });
    sampler.offer(1);
    expect(sent).toEqual([1]);
    time.advance(10); sampler.offer(2);
    time.advance(10); sampler.offer(3);
    expect(sent).toEqual([1]);
    time.advance(13);
    expect(sent).toEqual([1, 3]);
    // The same value offered again on later frames does not cancel it.
    time.advance(5); sampler.offer(4); time.advance(5); sampler.offer(4);
    time.advance(40);
    expect(sent).toEqual([1, 3, 4]);
    sampler.offer(4);
    expect(sent).toEqual([1, 3, 4]);
    // Someone joined: the same place goes again, still no sooner than the interval allows.
    sampler.reset(); sampler.offer(4);
    expect(sent).toEqual([1, 3, 4]);
    time.advance(20);
    expect(sent).toEqual([1, 3, 4, 4]);
    sampler.offer(5); sampler.stop(); time.advance(100);
    expect(sent).toEqual([1, 3, 4, 4]);
  });
});

describe("playing it back", () => {
  const look = (t: number, h: number): LookSample => ({ t, h, p: 0, f: 60 });

  it("estimates when the host's samples are due from the fastest arrival", () => {
    const clock = createClock();
    expect(clock.hostTime(0)).toBeNull();
    clock.observe(100, 1150); clock.observe(133, 1170); clock.observe(166, 1240);
    expect(clock.hostTime(1200, 120)).toBe(1200 - 1037 - 120);
  });

  it("shows the first sample at once, then glides between samples a little behind the host", () => {
    const shown: LookSample[] = [];
    const player = createPlayer<LookSample>({ interpolate: interpolateLook, apply: sample => { shown.push(sample); } });
    player.push(look(0, 10), 1000);
    expect(player.step(1000)).toBe(true);
    expect(shown.at(-1)?.h).toBe(10);
    player.push(look(33, 20), 1033);
    player.push(look(66, 30), 1066);
    // 120 ms behind: host time 0 at 1120.
    player.step(1120 + 16.5);
    expect(shown.at(-1)?.h).toBeCloseTo(15);
    player.step(1120 + 49.5);
    expect(shown.at(-1)?.h).toBeCloseTo(25);
    expect(player.step(1120 + 66)).toBe(false);
    expect(shown.at(-1)?.h).toBe(30);
    const count = shown.length;
    expect(player.step(1300)).toBe(false);
    expect(shown.length).toBe(count);
  });

  it("starts a move after a pause just before its sample, not at the pause's start", () => {
    const shown: LookSample[] = [];
    const player = createPlayer<LookSample>({ interpolate: interpolateLook, apply: sample => { shown.push(sample); } });
    player.push(look(0, 0), 0); player.step(0);
    player.push(look(5000, 100), 5000);
    player.step(5120 - 100);
    expect(shown.at(-1)?.h).toBe(0);
    player.step(5120 - 50);
    expect(shown.at(-1)?.h).toBeCloseTo(50);
  });

  it("waits while a sample cannot be shown, and shows it again when asked", () => {
    let open = false;
    const shown: LookSample[] = [];
    const player = createPlayer<LookSample>({ interpolate: interpolateLook, apply: sample => { if (!open) return false; shown.push(sample); return true; } });
    player.push(look(0, 40), 0);
    expect(player.step(500)).toBe(false);
    expect(shown).toEqual([]);
    open = true;
    player.retry();
    player.step(510);
    expect(shown.map(sample => sample.h)).toEqual([40]);
    player.step(520);
    expect(shown.length).toBe(1);
    player.retry(); player.step(530);
    expect(shown.length).toBe(2);
  });

  it("keeps only what playback needs while no frames are drawn, and ignores samples out of order", () => {
    const player = createPlayer<LookSample>({ interpolate: interpolateLook, apply: () => {} });
    for (let t = 0; t <= 10_000; t += 33) player.push(look(t, t / 100), t);
    player.push(look(5, 1), 10_000);
    expect(player.latest()?.t).toBe(9999);
    // Only the samples since playback's time, ~120 ms behind, remain.
    const shown: LookSample[] = [];
    const probe = createPlayer<LookSample>({ interpolate: interpolateLook, apply: sample => { shown.push(sample); } });
    for (let t = 0; t <= 10_000; t += 33) probe.push(look(t, t), t);
    probe.step(10_000);
    expect(shown[0]!.h).toBeGreaterThan(9800);
  });

  it("turns the short way round and zooms evenly", () => {
    const a: CameraSample = { t: 0, c: [0, 0, 0], yaw: Math.PI - 0.1, pitch: 0, r: 100, fov: 1, v: [0, 179, 359, 0, 100] };
    const b: CameraSample = { t: 10, c: [10, 0, 0], yaw: -Math.PI + 0.1, pitch: 0.2, r: 10_000, fov: 1, v: [0, -179, 1, 0, 10_000] };
    const mid = interpolateCamera(a, b, 0.5);
    expect(Math.abs(Math.abs(mid.yaw) - Math.PI)).toBeLessThan(1e-9);
    expect(mid.r).toBeCloseTo(1000);
    expect(mid.c[0]).toBe(5);
    expect(Math.abs(mid.v[1])).toBeCloseTo(180);
    expect([0, 360]).toContain(Math.round(((mid.v[2] % 360) + 360) % 360));
    const turned = interpolateLook({ t: 0, h: 350, p: 0, f: 30 }, { t: 1, h: 10, p: 10, f: 120 }, 0.5);
    expect(turned.h).toBe(360);
    expect(turned.p).toBe(5);
    expect(turned.f).toBeCloseTo(60);
  });
});
