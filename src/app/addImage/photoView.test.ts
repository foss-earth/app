import { describe, expect, it, vi } from "vitest";
import { createOrbitViewSnapshot, geodeticPoint } from "@foss-earth/engine";
import { setWorldViewportSource } from "@foss-earth/engine/browser";
import type { ImageCameraTarget, PhotoPose } from "@foss-earth/sphere-image";
import type { RectangleSurfaceTexture, SphereCameraFrame } from "@foss-earth/sphere-image/babylon";
import type { ViewerNavigationLease, ViewerSettings } from "@foss-earth/sphere-image/viewer";
import { enterPhoto, type PhotoViewPorts } from "./photoView";

const pose: PhotoPose = { apex: geodeticPoint(0, 0, 8), forward: [0, 0, 1], up: [1, 0, 0], fovRad: Math.PI / 3 };
const source = { width: 400, height: 200, texture: {} } as RectangleSurfaceTexture;
const frame = { eye: [pose.apex[0], 0, -40], view: { forward: pose.forward, up: pose.up, right: [0, 1, 0], verticalFovRad: 1, aspect: 1.5 } } as SphereCameraFrame;

function setup(reduced = false) {
  const overview = createOrbitViewSnapshot({ latitudeDeg: 0, longitudeDeg: 0, heightMeters: 8, distanceMeters: 40,
    headingDeg: 0, pitchDeg: -15, verticalFovDeg: 65 });
  const canvas = { clientWidth: 900, clientHeight: 600, width: 1800, height: 1200 } as HTMLCanvasElement;
  const abort = new AbortController(), closed = vi.fn(), release = vi.fn(), endFrames = vi.fn();
  const lease: ViewerNavigationLease = { overview, signal: abort.signal, get released() { return release.mock.calls.length > 0; },
    release, setPresentationView: vi.fn(), holdRendering: vi.fn(() => endFrames) };
  let now = 100, target: ImageCameraTarget, cancel: AbortController;
  const detach = vi.fn(), stop = vi.fn(), restore = vi.fn(), glide = vi.fn(), place = vi.fn(), returnFocus = vi.fn();
  const ports: PhotoViewPorts = {
    canvas, now: () => now, requestRender: vi.fn(),
    viewerSettings: () => ({ flightDurationMs: 400, fadeDurationMs: 150, reducedFadeDurationMs: 0, look: { reducedMotion: reduced } } as ViewerSettings),
    navigation: { acquire: () => ({ ok: true, lease }), place, restore, glide, inertiaDecay: () => 0.9, returnFocus },
    input: {
      attach({ model }) { target = model; return { detach }; },
      cancelOnInput(controller) { cancel = controller; return { stop, press: () => null }; },
    },
  };
  return { open: () => enterPhoto(ports, frame, pose, source, closed), ports, canvas, closed, lease, abort, release, detach, stop,
    restore, glide, place, endFrames, returnFocus, input: () => target, interrupt: () => cancel.abort(), time: (step: number) => now += step };
}

describe("entering a placed photograph", () => {
  it("flies in, fades, attaches the flat camera, then flies back to the exact saved overview", () => {
    const p = setup(), view = p.open();
    expect(view.draw()).toBeNull();
    view.frame(p.time(110));
    expect(view.draw()!.opacity).toBeGreaterThan(0);
    expect(view.draw()!.opacity).toBeLessThan(1);
    view.frame(p.time(290));
    expect(view.draw()).toMatchObject({ opacity: 1, camera: { scale: 2.25, x: 0, y: 75 } });
    expect(p.lease.setPresentationView).toHaveBeenLastCalledWith(expect.objectContaining({ position: { x: pose.apex[0], y: 0, z: 0 } }));
    p.input().drag(40, 15, 20);
    expect(view.draw()!.camera).toMatchObject({ x: 40, y: 90 });
    p.input().wheel(-100, { x: 250, y: 120 });
    expect(view.draw()!.camera!.scale).toBeGreaterThan(2.25);
    view.fit();
    expect(view.draw()!.camera).toEqual({ scale: 2.25, x: 0, y: 75 });
    view.exit();
    expect(p.detach).toHaveBeenCalledOnce();
    view.frame(p.time(400));
    expect(p.restore).toHaveBeenCalledWith(p.lease.overview, p.lease);
    expect(p.release).toHaveBeenCalledWith("exit");
    expect(p.returnFocus).toHaveBeenCalledOnce();
    expect(p.endFrames).toHaveBeenCalledTimes(2);
    expect(p.stop).toHaveBeenCalledTimes(2);
    expect(view.draw()).toBeNull();
    view.dispose();
    expect(p.closed).toHaveBeenCalledOnce();
  });

  it("fits the measured split viewport and resizes without flying in reduced motion", () => {
    const p = setup(true);
    const viewport = { x: 0, y: 300, width: 900, height: 300 };
    const clear = setWorldViewportSource(p.canvas, () => viewport);
    const view = p.open();
    expect(view.draw()).toMatchObject({
      framebufferRect: { x: 0, y: 600, width: 1800, height: 600 }, camera: { scale: 1.5, x: 150, y: 0 },
    });
    viewport.y = 400; viewport.height = 200;
    view.frame(p.time(8));
    expect(view.draw()!.camera).toEqual({ scale: 1, x: 250, y: 0 });
    view.exit(); clear();
    expect(p.place).not.toHaveBeenCalled();
    expect(p.lease.holdRendering).not.toHaveBeenCalled();
    expect(p.restore).toHaveBeenCalledOnce();
  });

  it("hands an interrupted flight back with its momentum and retires its listeners", () => {
    const p = setup(), view = p.open();
    view.frame(p.time(70));
    p.interrupt();
    expect(p.glide).toHaveBeenCalledWith(p.lease, expect.anything(), pose.apex, expect.objectContaining({ inputSince: 100, press: null }));
    expect(p.restore).not.toHaveBeenCalled();
    expect(p.release).toHaveBeenCalledWith("cancelled");
    expect(p.endFrames).toHaveBeenCalledOnce();
    expect(p.stop).toHaveBeenCalledOnce();
    expect(view.draw()).toBeNull();
  });

  it("does not take the camera back from a superseding navigation owner", () => {
    const p = setup(true), view = p.open();
    p.abort.abort(); view.dispose();
    expect(p.restore).not.toHaveBeenCalled();
    expect(p.detach).toHaveBeenCalledOnce();
    expect(p.closed).toHaveBeenCalledOnce();
    expect(p.returnFocus).not.toHaveBeenCalled();
  });

  it("releases navigation when attaching input fails", () => {
    const p = setup(true);
    p.ports.input.attach = () => { throw new Error("lost input"); };
    expect(p.open).toThrow("lost input");
    expect(p.restore).toHaveBeenCalledOnce();
    expect(p.release).toHaveBeenCalledOnce();
  });
});
