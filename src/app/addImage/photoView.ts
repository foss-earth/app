import { ecef, largestSafeArea } from "@foss-earth/engine";
import { worldViewportClientRect, worldViewportRect } from "@foss-earth/engine/browser";
import { length, sub } from "@foss-earth/images";
import {
  createRectangleCameraTarget, fitRectangleCamera, flightIn, flightProgress, rectangleScaleLimits, resizeRectangleCamera,
  type Flight, type FlightPose, type ImageCameraTarget, type PhotoPose, type ViewerNavigationPresentation,
} from "@foss-earth/sphere-image";
import type { RectangleSurfaceDraw, RectangleSurfaceTexture, SphereCameraFrame } from "@foss-earth/sphere-image/babylon";
import { globeViewerMath } from "@foss-earth/sphere-image/globe";
import { handBackFlight, type ViewerInputPorts, type ViewerNavigationPorts, type ViewerSettings } from "@foss-earth/sphere-image/viewer";
import { attemptEarthCleanup } from "../nativeResources";

export interface PhotoViewPorts {
  canvas: HTMLCanvasElement;
  navigation: ViewerNavigationPorts;
  input: ViewerInputPorts<ImageCameraTarget>;
  viewerSettings(): ViewerSettings;
  now(): number;
  requestRender(): void;
}

const presented = (pose: FlightPose): ViewerNavigationPresentation => ({
  position: ecef(pose.position), forward: ecef(pose.forward), up: ecef(pose.up), verticalFovRad: pose.verticalFovRad,
});

function reverse(flight: Flight): Flight {
  return { pose: s => flight.pose(1 - s), radius: s => flight.radius(1 - s), surface: 1 - flight.surface };
}

/** Draw across the world as usual, but fit the full print between the windows and controls.
 * The input target remains in viewport coordinates so a gesture still anchors under the pointer. */
function fitPhoto(canvas: HTMLCanvasElement, extent: { width: number; height: number }, viewport: ReturnType<typeof worldViewportRect>) {
  const doc = canvas.ownerDocument;
  if (!doc) return fitRectangleCamera(extent, viewport);
  const world = worldViewportClientRect(canvas);
  if (!world.width || !world.height) return fitRectangleCamera(extent, viewport);
  const sx = viewport.width / world.width, sy = viewport.height / world.height;
  const obstacles = Array.from(doc.querySelectorAll("[data-occlude-world], #app-log, .hud-bar, .foss-earth-sphere-return"), element => {
    const rect = element.getBoundingClientRect();
    return { x: (rect.left - world.left) * sx, y: (rect.top - world.top) * sy, width: rect.width * sx, height: rect.height * sy };
  });
  const space = largestSafeArea({ ...viewport, x: 0, y: 0 }, obstacles, 4);
  if (!space) return fitRectangleCamera(extent, viewport);
  const camera = fitRectangleCamera(extent, space);
  return { ...camera, x: camera.x + space.x, y: camera.y + space.y };
}

/** A map flight owns navigation only while the photograph is open. The rectangle uses the
 * same image camera as an inspection tab and the same measured viewport as the globe. */
export function enterPhoto(ports: PhotoViewPorts, frame: SphereCameraFrame, pose: PhotoPose,
  source: RectangleSurfaceTexture, onClose: () => void) {
  const { navigation, input, canvas, requestRender } = ports;
  const settings = ports.viewerSettings();
  const extent = { width: source.width, height: source.height };
  let viewport = worldViewportRect(canvas);
  let camera = fitPhoto(canvas, extent, viewport);
  let fitted = true, closed = false, opacity = 0;
  let stepped = ports.now();
  const target = createRectangleCameraTarget({
    get: () => camera,
    set(next) { camera = next; fitted = false; requestRender(); },
    viewport: () => viewport,
    limits: () => rectangleScaleLimits(extent, viewport, { width: extent.width, pixelsPerCss: canvas.width / Math.max(1, canvas.clientWidth) }),
  });
  const marker = pose.apex;
  const distance = length(sub(marker, frame.eye));
  const path = settings.flightDurationMs > 0 && !settings.look.reducedMotion
    ? flightIn(globeViewerMath, { ...frame.view, position: frame.eye }, marker, Math.min(1, distance / 2), { verticalFovRad: pose.fovRad })
    : null;
  const acquired = navigation.acquire();
  if (!acquired.ok) throw new Error(acquired.message);
  const { lease } = acquired;
  let binding: ReturnType<typeof input.attach> | null = null;
  let transition: {
    flight: Flight | null; durationMs: number; startedMs: number; t: number; leaving: boolean;
    watch: ReturnType<typeof input.cancelOnInput>; release(): void;
  } | null = null;

  function stopTransition() {
    const current = transition;
    transition = null;
    if (current) { try { current.watch.stop(); } finally { current.release(); } }
  }
  function aborted() { close("cancelled"); }
  function close(reason: "cancelled" | "exit" | "disposed", glide = false) {
    if (closed) return;
    closed = true;
    lease.signal.removeEventListener("abort", aborted);
    const move = transition;
    const live = !lease.released && !lease.signal.aborted;
    attemptEarthCleanup([
      () => binding?.detach(),
      () => {
        if (!live) return;
        lease.setPresentationView(null);
        if (glide && move?.flight) {
          handBackFlight(navigation, lease, { ...move, flight: move.flight, marker }, true, move.watch.press(), move.watch.touches?.());
        } else navigation.restore(lease.overview, lease);
      },
      stopTransition,
      () => { if (!lease.released) lease.release(reason); },
      () => { if (live && reason === "exit") navigation.returnFocus(lease); },
      onClose, requestRender,
    ], "Photo view cleanup failed.");
  }
  function settle() {
    stopTransition();
    opacity = 1;
    lease.setPresentationView({ position: ecef(marker), forward: ecef(pose.forward), up: ecef(pose.up), verticalFovRad: pose.fovRad });
    binding = input.attach({ model: target, lease, requestFrame: requestRender, userInput() {}, exit });
    stepped = ports.now();
    requestRender();
  }
  function begin(leaving: boolean) {
    const flight = path && leaving ? reverse(path) : path;
    const durationMs = flight ? settings.flightDurationMs : settings.look.reducedMotion ? settings.reducedFadeDurationMs : settings.fadeDurationMs;
    if (durationMs <= 0) { if (leaving) close("exit"); else settle(); return; }
    const cancel = new AbortController();
    const release = lease.holdRendering();
    try {
      transition = { flight, durationMs, startedMs: ports.now(), t: 0, leaving, watch: input.cancelOnInput(cancel), release };
    } catch (error) { release(); throw error; }
    cancel.signal.addEventListener("abort", () => close("cancelled", true), { once: true });
    if (leaving) lease.setPresentationView(null);
    requestRender();
  }
  function exit() {
    if (closed || transition?.leaving) return;
    if (transition) { close("exit"); return; }
    const previous = binding; binding = null;
    try { previous?.detach(); begin(true); }
    catch (error) { close("cancelled"); throw error; }
  }
  lease.signal.addEventListener("abort", aborted, { once: true });
  try { begin(false); }
  catch (error) { close("cancelled"); throw error; }
  return {
    exit,
    fit() { target.cancelInertia(); fitted = true; camera = fitPhoto(canvas, extent, viewport); requestRender(); },
    dispose: () => close("disposed"),
    frame(now: number) {
      const next = worldViewportRect(canvas);
      if (fitted) camera = fitPhoto(canvas, extent, next);
      else if (next.width !== viewport.width || next.height !== viewport.height) camera = resizeRectangleCamera(camera, viewport, next);
      viewport = next;
      const move = transition;
      if (move) {
        move.t = Math.max(0, Math.min(1, (now - move.startedMs) / move.durationMs));
        const s = flightProgress(move.t);
        if (move.flight) navigation.place(lease, presented(move.flight.pose(s)), marker);
        // Reach the photograph in the last part of the approach. Reverse the same path on departure.
        const exposure = move.leaving ? 1 - s : s;
        const mix = move.flight ? Math.max(0, (exposure - 0.5) * 2) : exposure;
        opacity = mix * mix * (3 - 2 * mix);
        if (move.t >= 1) { if (move.leaving) close("exit"); else settle(); }
      } else if (target.step(now - stepped)) requestRender();
      stepped = now;
    },
    draw(): RectangleSurfaceDraw | null {
      if (closed || !opacity || !canvas.clientWidth || !canvas.clientHeight) return null;
      const x = canvas.width / canvas.clientWidth, y = canvas.height / canvas.clientHeight;
      const left = Math.round(viewport.x * x), top = Math.round(viewport.y * y);
      return {
        framebufferRect: { x: left, y: top, width: Math.round((viewport.x + viewport.width) * x) - left, height: Math.round((viewport.y + viewport.height) * y) - top },
        pixelsPerCss: { x, y }, extent, camera, opacity,
        left: { source }, right: null, wipe: 1, sampling: "linear", background: [0.035, 0.044, 0.058],
      };
    },
  };
}
