import { createOrbitViewSnapshot, ecef, enuFrame, geodeticPoint, presentationFromView, vec3, type GlobeViewState } from "@foss-earth/engine";
import { worldViewportClientRect } from "@foss-earth/engine/browser";
import type { BabylonRuntime } from "@foss-earth/engine/babylon";
import { paniniOutputToSourceNdc } from "@foss-earth/renderer";
import { photoPyramid, pickPhotoPyramid, viewRay, type PhotoPose } from "@foss-earth/sphere-image";
import { createPhotoPyramidRenderer, type OrbHit, type RectangleSurfaceDraw, type SphereRenderer } from "@foss-earth/sphere-image/babylon";
import type { ImageDocument, ImageDocumentDescription } from "../../imageTabs/imageDocuments";
import type { ImageSurfaceHost } from "../../imageTabs/imageSurfaceHost";
import { enterPhoto, type PhotoViewPorts } from "./photoView";

export interface PhotoPlacement {
  latitudeDeg: number;
  longitudeDeg: number;
  heightMeters: number;
  heightReference: "ground" | "ellipsoid";
  headingDeg: number;
  pitchDeg: number;
  fovDeg: number;
}

export interface PlacedPhoto {
  document: ImageDocument;
  placement: PhotoPlacement;
  pose: PhotoPose | null;
}

interface PhotoState {
  photos: readonly PlacedPhoto[];
  active: PlacedPhoto | null;
  error: string | null;
}

interface Entry extends PlacedPhoto {
  mesh: ReturnType<typeof createPhotoPyramidRenderer> | null;
  hover: number;
}

interface PhotoPorts extends PhotoViewPorts {
  runtime: BabylonRuntime;
  renderer: SphereRenderer;
  images: ImageSurfaceHost;
  onMap(): boolean;
  reveal(): void;
}

export function resolvePhotoPose(place: PhotoPlacement, ground: () => number | null): PhotoPose | null {
  const { longitudeDeg: lon, latitudeDeg: lat, headingDeg, pitchDeg, fovDeg, heightMeters } = place;
  const surface = place.heightReference === "ground" ? ground() : 0;
  if (surface === null || !Number.isFinite(surface)) return null;
  const apex = geodeticPoint(lon, lat, surface + heightMeters);
  const view = presentationFromView(enuFrame(lon, lat), apex, { headingDeg, pitchDeg, rollDeg: 0, verticalFovDeg: fovDeg });
  return { apex, forward: vec3(view.forward), up: vec3(view.up), fovRad: view.verticalFovRad };
}

function nearer(a: OrbHit, b: OrbHit): boolean {
  return a.onSilhouette !== b.onSilhouette ? a.onSilhouette : a.depthMeters < b.depthMeters;
}

export type GlobePhotos = ReturnType<typeof createGlobePhotos>;

/** Session placements survive the closing of individual image tabs and the replacement of a tour. */
export function createGlobePhotos(ports: PhotoPorts) {
  const { canvas, runtime, renderer, images, requestRender } = ports;
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let state: PhotoState = { photos: [], active: null, error: null };
  let active: { entry: Entry; view: ReturnType<typeof enterPhoto> } | null = null;
  let focus: { entry: Entry; view: GlobeViewState } | null = null;
  let surfaceRevision: number | undefined;
  let hovered: string | null = null, lastFrame = 0;
  let disposed = false;
  function publish(error: string | null = null) {
    const photos = [...entries.values()].map(({ document, placement, pose }) => ({ document, placement, pose }));
    state = { photos, active: photos.find(p => p.document === active?.entry.document) ?? null, error };
    for (const listener of listeners) listener();
    requestRender();
  }
  function unavailable(message: string) { publish(message); return false; }
  const onMap = () => !disposed && !active && ports.onMap() && !runtime.getNavigationState();
  const cameraFrame = () => !disposed && ports.onMap() && !runtime.getPresentationView() ? renderer.cameraFrame() : null;
  const resolve = (place: PhotoPlacement) => resolvePhotoPose(place,
    () => runtime.surface.sample(place.latitudeDeg, place.longitudeDeg)?.heightMeters ?? null);
  function show(id: string) {
    const entry = entries.get(id);
    if (!entry || !onMap()) return false;
    const current = runtime.captureNavigationSnapshot();
    if (!current) return false;
    const { latitudeDeg, longitudeDeg, headingDeg, pitchDeg, fovDeg } = entry.placement;
    // A three-quarter view exposes the point, the edges and the whole print, even for a level photo.
    const zoomMeters = Math.max(34, 46 * Math.tan(fovDeg * Math.PI / 360));
    const overview = createOrbitViewSnapshot({ latitudeDeg, longitudeDeg, heightMeters: 0, headingDeg: (headingDeg + 134) % 360,
      pitchDeg: pitchDeg < -45 ? -60 : -28, distanceMeters: zoomMeters, verticalFovDeg: current.camera.fov * 180 / Math.PI });
    if (!runtime.restoreNavigationSnapshot(entry.pose
      ? { ...overview, camera: { ...overview.camera, center: ecef(entry.pose.apex) } } : overview)) return false;
    focus = { entry, view: runtime.getViewState() ?? overview.view };
    ports.reveal();
    return true;
  }
  // An initial terrain tile can be hundreds of metres from street level. Keep a
  // relative photo on the displayed ground, and follow it only while the map is
  // still looking at the placement. Never pull someone back after a pan.
  function refreshGround() {
    const revision = runtime.surface.revision?.();
    if (revision !== undefined && revision === surfaceRevision) return;
    surfaceRevision = revision;
    let changed = false;
    for (const entry of entries.values()) {
      if (entry.placement.heightReference !== "ground") continue;
      const pose = resolve(entry.placement), before = entry.pose;
      if (!pose || (before && pose.apex.every((n, i) => Math.abs(n - before.apex[i]) < 0.005))) continue;
      entry.pose = pose;
      changed = true;
      if (entry !== focus?.entry) continue;
      const { view } = focus, current = runtime.captureNavigationSnapshot();
      if (!current || Math.abs(view.latDeg - current.view.latDeg) > 1e-8 || Math.abs(view.lonDeg - current.view.lonDeg) > 1e-8
        || Math.abs(view.zoomMeters - current.view.zoomMeters) > 0.001 || Math.abs(view.headingDeg - current.view.headingDeg) > 0.001
        || Math.abs(view.pitchDeg - current.view.pitchDeg) > 0.001) {
        focus = null;
        continue;
      }
      runtime.restoreNavigationSnapshot({ ...current, camera: { ...current.camera, center: ecef(pose.apex) } });
    }
    if (changed) publish(state.error);
  }
  function place(description: ImageDocumentDescription, placement: PhotoPlacement) {
    if (!onMap()) return unavailable("Return to the map to place a photo.");
    if (!renderer.available || !runtime.getViewState()) return unavailable(renderer.unavailableReason ?? "This map cannot display photo markers.");
    const { latitudeDeg, longitudeDeg, headingDeg, pitchDeg, fovDeg, heightMeters } = placement;
    if (!(Math.abs(latitudeDeg) <= 90 && Math.abs(longitudeDeg) <= 180 && Math.abs(pitchDeg) <= 90 &&
        headingDeg >= 0 && headingDeg <= 360 && fovDeg >= 20 && fovDeg <= 120 && Number.isFinite(heightMeters)
        && (placement.heightReference === "ellipsoid" || (placement.heightReference === "ground" && heightMeters >= 0)))) {
      return unavailable("Check the coordinates, height and direction of the photograph.");
    }
    const document = images.registry.place(description);
    const existing = entries.get(document.id);
    const pose = resolve(placement);
    surfaceRevision = undefined;
    entries.set(document.id, { document, placement: { ...placement }, pose, mesh: existing?.mesh ?? null, hover: 0 });
    show(document.id);
    publish();
    return true;
  }
  function remove(id: string) {
    const entry = entries.get(id);
    if (!entry) return;
    if (entry === active?.entry) active.view.dispose();
    if (entry === focus?.entry) focus = null;
    if (hovered === id) hovered = null;
    entry.mesh?.dispose();
    entries.delete(id);
    images.registry.removePlacement(id);
    publish();
  }
  function enter(id: string) {
    const entry = entries.get(id);
    if (!entry || !onMap()) return unavailable("Return to the map before entering a photo.");
    const frame = renderer.cameraFrame(), source = images.texture(id);
    if (!entry.pose || !frame || !source) return unavailable(images.error(id) ?? "The photo or its location is still loading.");
    hovered = null;
    try {
      const view = enterPhoto(ports, frame, entry.pose, source, () => { active = null; if (!disposed) publish(); });
      active = { entry, view };
      ports.reveal();
      publish();
      return true;
    } catch (error) { return unavailable(error instanceof Error ? error.message : String(error)); }
  }
  function hover(id: string | null) {
    if (hovered === id) return;
    hovered = id;
    requestRender();
  }
  const occluded = (eye: PhotoPose["apex"], dir: PhotoPose["forward"], depth: number) =>
    runtime.surface.raycast(ecef(eye), ecef(dir), depth) !== null;
  function pick(x: number, y: number, panorama: string | null) {
    if (!entries.size || !onMap()) return null;
    const frame = renderer.cameraFrame(), rect = worldViewportClientRect(canvas);
    if (!frame || !rect.width || !rect.height) return null;
    const u = (x - rect.left) / rect.width, v = (y - rect.top) / rect.height;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    const projection = runtime.paniniProjection?.();
    const [sx, sy] = projection ? paniniOutputToSourceNdc(2 * u - 1, 1 - 2 * v, projection) : [2 * u - 1, 1 - 2 * v];
    const ray = viewRay(frame.view, (sx + 1) / 2, (1 - sy) / 2);
    const { appearance } = ports.viewerSettings();
    let best: OrbHit | null = null;
    for (const [id, entry] of entries) {
      if (!entry.pose || !images.texture(id)) continue;
      const shape = photoPyramid(entry.pose, frame, appearance.markerDiameterCssPx.min, entry.hover);
      const hit = pickPhotoPyramid(shape, ray, appearance.hitTargetDiameterCssPx);
      if (!hit || occluded(frame.eye, hit.direction, hit.depthMeters)) continue;
      const candidate = { ...hit, id };
      if (!best || nearer(candidate, best)) best = candidate;
    }
    if (best && panorama) {
      const sphere = renderer.pick(x, y, occluded)[0];
      if (sphere && !nearer(best, sphere)) return null;
    }
    return best?.id ?? null;
  }
  const observer = runtime.scene.onBeforeRenderObservable.add(() => {
    if (!entries.size) return;
    const now = ports.now(), elapsed = Math.max(0, now - lastFrame);
    lastFrame = now;
    if (active) {
      if (!images.texture(active.entry.document.id)) active.view.dispose();
      else {
        try { active.view.frame(now); }
        catch (error) { active?.view.dispose(); unavailable(error instanceof Error ? error.message : String(error)); }
      }
    }
    if (onMap()) refreshGround();
    const frame = cameraFrame();
    const settings = ports.viewerSettings();
    for (const [id, entry] of entries) {
      const source = images.texture(id);
      if (!frame || !entry.pose || !source) { entry.mesh?.draw(null); continue; }
      const goal = hovered === id && !active ? 1 : 0;
      const step = settings.look.reducedMotion || !settings.hoverDurationMs ? 1 : elapsed / settings.hoverDurationMs;
      entry.hover += Math.sign(goal - entry.hover) * Math.min(step, Math.abs(goal - entry.hover));
      if (entry.hover !== goal) requestRender();
      entry.mesh ??= createPhotoPyramidRenderer(runtime.scene, id, { requestRender, onError: message => publish(message) });
      const shape = photoPyramid(entry.pose, frame, settings.appearance.markerDiameterCssPx.min, entry.hover);
      entry.mesh.draw({ frame, shape, source, hover: entry.hover });
    }
  });
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    place, remove, show, enter, pick, hover, cameraFrame,
    active: () => !!active,
    exit: () => active?.view.exit(),
    fit: () => active?.view.fit(),
    draw: (): RectangleSurfaceDraw | null => active?.view.draw() ?? null,
    dispose() {
      disposed = true;
      runtime.scene.onBeforeRenderObservable.remove(observer);
      listeners.clear();
      active?.view.dispose();
      for (const id of entries.keys()) remove(id);
    },
  };
}
