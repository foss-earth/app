import { describe, expect, it } from "vitest";
import {
  angleLerp,
  CAMERA_TRACK_SCHEMA,
  CAMERA_TRACK_VERSION,
  cameraPoseEquals,
  cameraPoseFromSnapshot,
  normalizeHeadingDeg,
  normalizeLongitudeDeg,
  parseCameraTrack,
  sampleTrackAt,
  sanitizeSettingsSnapshot,
  serializeTrackJson,
  serializeTrackNdjson,
  shortestAngleDelta,
  snapshotFromSample,
  type CameraTrack,
  type CameraTrackSample,
} from "./track";

function makeSample(overrides: Partial<CameraTrackSample> & { i: number; tMs: number }): CameraTrackSample {
  return {
    dtMs: 16.67,
    renderFrame: overrides.i,
    camera: {
      center: [6378137, 0, 0],
      yaw: 0,
      pitch: 0.4,
      radius: 1000,
      fov: 0.8,
    },
    view: {
      latDeg: 45,
      lonDeg: 0,
      headingDeg: 0,
      pitchDeg: 45,
      zoomMeters: 1000,
    },
    ...overrides,
  };
}

function makeTrack(samples: CameraTrackSample[]): CameraTrack {
  return {
    schema: CAMERA_TRACK_SCHEMA,
    version: CAMERA_TRACK_VERSION,
    metadata: {
      recordedAtIso: "2026-06-15T12:00:00.000Z",
      appBuild: "test-sha",
      rendererMode: "webgpu",
      viewport: { width: 1280, height: 720, devicePixelRatio: 2 },
      skyTime: { mode: "fixed", date: "2026-06-15", utcHours: 12.5, utcMs: 1781526600000 },
      settingsSnapshot: { "sky.model": "physical", "map.ocean": "surface" },
      durationMs: samples.length > 0 ? samples[samples.length - 1]!.tMs : 0,
      sampleCount: samples.length,
    },
    samples,
  };
}

describe("track angle helpers", () => {
  it("computes shortest signed angular deltas across 360 and 2π wrap boundaries", () => {
    expect(shortestAngleDelta(355, 5, 360)).toBeCloseTo(10, 6);
    expect(shortestAngleDelta(5, 355, 360)).toBeCloseTo(-10, 6);
    expect(shortestAngleDelta(179, -179, 360)).toBeCloseTo(2, 6);
    expect(shortestAngleDelta(-179, 179, 360)).toBeCloseTo(-2, 6);
    expect(shortestAngleDelta(Math.PI - 0.1, -Math.PI + 0.1, Math.PI * 2)).toBeCloseTo(0.2, 6);
  });

  it("normalizes longitudes and headings cleanly", () => {
    expect(normalizeLongitudeDeg(181)).toBeCloseTo(-179, 6);
    expect(normalizeLongitudeDeg(-181)).toBeCloseTo(179, 6);
    expect(normalizeHeadingDeg(-10)).toBeCloseTo(350, 6);
    expect(normalizeHeadingDeg(370)).toBeCloseTo(10, 6);
    expect(angleLerp(350, 10, 0.5, 360)).toBeCloseTo(360, 6);
  });
});

describe("track serialization and validation", () => {
  it("round-trips a full camera track through JSON and NDJSON with telemetry", () => {
    const track = makeTrack([
      makeSample({
        i: 0,
        tMs: 0,
        dtMs: 0,
        telemetry: { fps: 60, ev100: 12.4, adaptedEv100: 12.1, exposureHeld: null, settled: true },
      }),
      makeSample({
        i: 1,
        tMs: 50,
        dtMs: 50,
        view: { latDeg: 45.1, lonDeg: -93.2, headingDeg: 15, pitchDeg: 50, zoomMeters: 2000 },
        telemetry: { fps: 59.5, ev100: 11.8, exposureHeld: "bright" },
      }),
    ]);

    const json = serializeTrackJson(track, true);
    const fromJson = parseCameraTrack(json);
    expect(fromJson.schema).toBe(CAMERA_TRACK_SCHEMA);
    expect(fromJson.version).toBe(CAMERA_TRACK_VERSION);
    expect(fromJson.samples).toHaveLength(2);
    expect(fromJson.samples[1]!.view.lonDeg).toBeCloseTo(-93.2, 5);
    expect(fromJson.samples[1]!.telemetry?.exposureHeld).toBe("bright");
    expect(fromJson.metadata.skyTime?.date).toBe("2026-06-15");

    const ndjson = serializeTrackNdjson(track);
    expect(ndjson.trim().split("\n")).toHaveLength(3);
    const fromNdjson = parseCameraTrack(ndjson);
    expect(fromNdjson.samples).toHaveLength(2);
    expect(fromNdjson.samples[0]!.telemetry?.ev100).toBeCloseTo(12.4, 3);
    expect(fromNdjson.samples[1]!.tMs).toBe(50);
  });

  it("redacts sensitive setting IDs and strips Google API keys from settingsSnapshot", () => {
    const cleaned = sanitizeSettingsSnapshot({
      "sky.model": "physical",
      "map.source.googleKey": "AIzaSyA1234567890123456789012",
      "account.token": "secret-token",
      "camera.note": "AIzaSyB9999999999999999999999",
      "camera.range": { min: 1, max: 10 },
    });
    expect(cleaned).toEqual({
      "sky.model": "physical",
      "camera.range": { min: 1, max: 10 },
    });
  });

  it("rejects malformed tracks, unknown schema/version, and non-monotonic timestamps", () => {
    expect(() => parseCameraTrack("not json")).toThrow();
    expect(() => parseCameraTrack({ schema: "other", version: 1, metadata: {}, samples: [] })).toThrow(/schema/i);
    expect(() => parseCameraTrack({ schema: CAMERA_TRACK_SCHEMA, version: 99, metadata: {}, samples: [] })).toThrow(/version/i);
    expect(() => parseCameraTrack({ schema: CAMERA_TRACK_SCHEMA, version: 1, metadata: {}, samples: [] })).toThrow(/at least one sample/i);
    expect(() => parseCameraTrack(makeTrack([
      makeSample({ i: 0, tMs: 100 }),
      makeSample({ i: 1, tMs: 50 }),
    ]))).toThrow(/non-decreasing/i);
  });
});

describe("track playback interpolation", () => {
  it("interpolates cleanly across the antimeridian (±180° lon) and heading wraparound (355° → 5°)", () => {
    const track = makeTrack([
      makeSample({
        i: 0,
        tMs: 0,
        camera: { center: [100, 0, 0], yaw: Math.PI - 0.1, pitch: 0.2, radius: 1000, fov: 0.8 },
        view: { latDeg: 10, lonDeg: 179, headingDeg: 355, pitchDeg: 30, zoomMeters: 1000 },
      }),
      makeSample({
        i: 1,
        tMs: 100,
        camera: { center: [200, 0, 0], yaw: -Math.PI + 0.1, pitch: 0.6, radius: 4000, fov: 1.0 },
        view: { latDeg: 20, lonDeg: -179, headingDeg: 5, pitchDeg: 50, zoomMeters: 4000 },
      }),
    ]);

    const mid = sampleTrackAt(track, 50)!;
    expect(mid.index).toBe(0);
    expect(mid.alpha).toBeCloseTo(0.5, 6);
    expect(Math.abs(mid.sample.view.lonDeg)).toBeCloseTo(180, 5);
    expect(mid.sample.view.headingDeg % 360).toBeCloseTo(0, 5);
    expect(mid.sample.view.latDeg).toBeCloseTo(15, 5);
    expect(mid.sample.view.zoomMeters).toBeCloseTo(2000, 3);
    expect(mid.sample.camera?.radius).toBeCloseTo(2000, 3);
    expect(mid.sample.camera?.center[0]).toBeCloseTo(150, 5);
    expect(Math.abs(mid.sample.camera!.yaw)).toBeCloseTo(Math.PI, 5);
  });

  it("handles clamping at ends, geodetic-only samples, and snapshot conversions", () => {
    const s0 = makeSample({ i: 0, tMs: 0, camera: undefined });
    const s1 = makeSample({
      i: 1,
      tMs: 200,
      camera: undefined,
      view: { latDeg: 50, lonDeg: 10, headingDeg: 90, pitchDeg: 60, zoomMeters: 9000 },
    });
    const track = makeTrack([s0, s1]);

    expect(sampleTrackAt(track, -10)?.sample.tMs).toBe(0);
    expect(sampleTrackAt(track, 500)?.sample.tMs).toBe(200);
    const mid = sampleTrackAt(track, 100)!;
    expect(mid.sample.camera).toBeUndefined();
    expect(snapshotFromSample(mid.sample)).toBeNull();
    expect(mid.sample.view.zoomMeters).toBeCloseTo(3000, 3);

    const withCam = makeSample({ i: 0, tMs: 0 });
    const nav = snapshotFromSample(withCam)!;
    expect(nav.version).toBe(1);
    const roundTripped = cameraPoseFromSnapshot(nav);
    expect(cameraPoseEquals(withCam, { camera: roundTripped.camera, view: roundTripped.view })).toBe(true);
  });
});
