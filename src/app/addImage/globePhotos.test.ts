import { describe, expect, it, vi } from "vitest";
import { createOrbitViewSnapshot, ecef, geodeticPoint, type NavigationSnapshot } from "@foss-earth/engine";
import { createImageDocumentRegistry, type ImageDocumentDescription } from "../../imageTabs/imageDocuments";
import { createGlobePhotos, resolvePhotoPose, type PhotoPlacement } from "./globePhotos";

const meshes = vi.hoisted(() => ({ create: vi.fn(() => ({ draw: vi.fn(), dispose: vi.fn() })) }));
vi.mock("@foss-earth/sphere-image/babylon", () => ({ createPhotoPyramidRenderer: meshes.create }));

const photo: ImageDocumentDescription = { assetKey: "test", revision: "300x200", title: "Bridge", mimeType: "image/jpeg",
  width: 300, height: 200, encodedBytes: 10, source: { kind: "url", url: "https://example.org/bridge.jpg" } };
const ground: PhotoPlacement = { latitudeDeg: 0, longitudeDeg: 0, heightReference: "ground", heightMeters: 8, headingDeg: 0, pitchDeg: 0, fovDeg: 60 };
const absolute: PhotoPlacement = { ...ground, heightReference: "ellipsoid" };

function setup(height: number | null = 0) {
  let beforeRender: () => void = () => {};
  const registry = createImageDocumentRegistry();
  const source = { width: 300, height: 200, texture: {} };
  const snapshot = createOrbitViewSnapshot({ latitudeDeg: 0, longitudeDeg: 0, heightMeters: 8, headingDeg: 0, pitchDeg: -35, distanceMeters: 30, verticalFovDeg: 60 });
  const restore = vi.fn((next: NavigationSnapshot) => { Object.assign(snapshot, next); return true; });
  const camera = { eye: [6378145, 0, -36], viewportHeightCssPx: 600,
    view: { forward: [0, 0, 1], up: [1, 0, 0], right: [0, 1, 0], verticalFovRad: 1, aspect: 1, centerNdc: [0.5, 0] } };
  let revision = 1;
  const sample = vi.fn(() => height === null ? null : { heightMeters: height });
  const raycast = vi.fn<() => object | null>(() => null);
  const texture = vi.fn<() => typeof source | null>(() => source);
  const pick = vi.fn(), onMap = vi.fn(() => true), remove = vi.fn(), reveal = vi.fn();
  const ports = {
    runtime: {
      scene: { onBeforeRenderObservable: { add(fn: () => void) { beforeRender = fn; return fn; }, remove } },
      surface: { sample, raycast, revision: () => revision },
      getViewState: () => snapshot.view, captureNavigationSnapshot: () => snapshot, restoreNavigationSnapshot: restore,
      getPresentationView: () => null, getNavigationState: () => null,
    },
    images: { registry, texture, error: () => null },
    canvas: { getBoundingClientRect: () => ({ left: 10, top: 20, width: 600, height: 600 }) },
    renderer: { available: true, cameraFrame: () => camera, pick }, now: () => 100,
    onMap, requestRender: vi.fn(), reveal,
    viewerSettings: () => ({ look: { reducedMotion: true }, appearance: { markerDiameterCssPx: { min: 32 }, hitTargetDiameterCssPx: 44 } }),
  };
  const photos = createGlobePhotos(ports as unknown as Parameters<typeof createGlobePhotos>[0]);
  return {
    photos, registry, sample, raycast, texture, pick, remove, restore, onMap, reveal, snapshot,
    frame: () => beforeRender(), ground(value: number | null) { revision++; height = value; },
  };
}

describe("flat photographs on the globe", () => {
  it("puts the apex at the capture coordinates and uses true north, clockwise heading and upward pitch", () => {
    const pose = resolvePhotoPose(ground, () => 20)!;
    expect(pose.apex).toEqual(geodeticPoint(0, 0, 28));
    expect(pose.up[0]).toBeCloseTo(1);
    expect(pose.forward[2]).toBeCloseTo(1);
    expect(pose.fovRad).toBeCloseTo(Math.PI / 3);
    const sample = vi.fn();
    const tilted = resolvePhotoPose({ ...absolute, headingDeg: 90, pitchDeg: 30 }, sample)!;
    expect(sample).not.toHaveBeenCalled();
    expect(tilted.forward[0]).toBeCloseTo(0.5);
    expect(tilted.forward[1]).toBeCloseTo(Math.cos(Math.PI / 6));
    expect(tilted.forward[2]).toBeCloseTo(0);
    expect(resolvePhotoPose(ground, () => null)).toBeNull();
  });

  it("waits for terrain and adjusts only the resting overview when finer ground arrives", () => {
    const p = setup(null);
    expect(p.photos.place(photo, ground)).toBe(true);
    const current = () => p.photos.getSnapshot().photos[0].pose?.apex;
    p.frame();
    expect(current()).toBeUndefined();
    p.ground(330); p.frame();
    expect(current()).toEqual(geodeticPoint(0, 0, 338));
    expect(p.snapshot.camera.center).toEqual(ecef(current()!));
    p.frame();
    expect(p.sample).toHaveBeenCalledTimes(3);
    p.ground(224); p.frame();
    expect(p.snapshot.camera.center).toEqual(ecef(geodeticPoint(0, 0, 232)));
    p.ground(null); p.frame();
    expect(current()).toEqual(geodeticPoint(0, 0, 232));
    Object.assign(p.snapshot, { view: { ...p.snapshot.view, latDeg: 1 } });
    p.restore.mockClear();
    p.ground(225); p.frame();
    expect(current()).toEqual(geodeticPoint(0, 0, 233));
    expect(p.restore).not.toHaveBeenCalled();
    expect(p.reveal).toHaveBeenCalledOnce();
    p.photos.dispose();
  });

  it("uses the displayed viewport, surface occlusion and the closest overlapping visible image", () => {
    const p = setup();
    p.photos.place(photo, absolute); p.frame();
    const id = p.photos.getSnapshot().photos[0].document.id;
    expect(p.photos.pick(460, 320, null)).toBe(id);
    expect(p.photos.pick(310, 320, null)).toBeNull();
    expect(p.photos.pick(600, 630, null)).toBeNull();
    p.raycast.mockReturnValueOnce({});
    expect(p.photos.pick(460, 320, null)).toBeNull();
    p.pick.mockReturnValue([{ id: "orb", depthMeters: 2, onSilhouette: true }]);
    expect(p.photos.pick(460, 320, "orb")).toBeNull();
    p.pick.mockReturnValue([{ id: "orb", depthMeters: 2, onSilhouette: false }]);
    expect(p.photos.pick(460, 320, "orb")).toBe(id);
    p.texture.mockReturnValue(null);
    expect(p.photos.pick(460, 320, null)).toBeNull();
    expect(p.photos.enter(id)).toBe(false);
    p.onMap.mockReturnValue(false);
    expect(p.photos.show(id)).toBe(false);
    expect(p.photos.place(photo, absolute)).toBe(false);
    p.photos.dispose();
  });

  it("edits a single marker and releases only the placement's hold", () => {
    const p = setup();
    const tab = p.registry.open(photo);
    p.photos.place(photo, absolute); p.frame();
    const mesh = meshes.create.mock.results.at(-1)!.value;
    const id = p.photos.getSnapshot().photos[0].document.id;
    p.photos.hover(id); p.frame();
    expect(mesh.draw).toHaveBeenLastCalledWith(expect.objectContaining({ hover: 1 }));
    p.photos.place(photo, { ...absolute, headingDeg: 113 }); p.frame();
    expect(p.photos.getSnapshot().photos).toHaveLength(1);
    expect(p.photos.getSnapshot().photos[0].placement.headingDeg).toBe(113);
    expect(p.sample).not.toHaveBeenCalled();
    p.photos.remove(id);
    expect(mesh.dispose).toHaveBeenCalledOnce();
    expect(p.registry.documentOf(tab.tabId)?.id).toBe(id);
    expect(p.registry.getSnapshot().placed.size).toBe(0);
    p.photos.dispose();
    expect(p.remove).toHaveBeenCalledOnce();
  });

  it("refuses invalid placement before acquiring an image", () => {
    const p = setup();
    for (const bad of [{ latitudeDeg: 100 }, { longitudeDeg: NaN }, { headingDeg: -10 }, { heightMeters: -2 }, { fovDeg: 180 }]) {
      expect(p.photos.place(photo, { ...ground, ...bad })).toBe(false);
    }
    expect(p.registry.getSnapshot().documents.size).toBe(0);
    expect(p.restore).not.toHaveBeenCalled();
    p.photos.dispose();
  });
});
