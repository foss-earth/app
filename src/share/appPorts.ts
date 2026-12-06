/**
 * The app's side of a live share (docs/docs/proposals/live-sharing.html): its globe camera, 360°
 * viewer, scenes, tabs and settings, as the ports the host and guest sessions run on (session.ts).
 */
import type { NavigationSnapshot } from "@foss-earth/engine";
import type { SceneController } from "@foss-earth/scenes/browser";
import type { LookState } from "@foss-earth/sphere-image";
import type { ParameterValue, SettingsRegistry } from "@g-ai/3d-ui/settings";
import type { ExposedAgentApp } from "../agent/host";
import { SHARE_TAB_ID } from "./link";
import { createBrowserPeerFactory } from "./peerTransport";
import type { CameraSample, LookSample } from "./protocol";
import { isWorkspaceShare, round } from "./protocol";
import { createSceneFollower, sceneShareOf, type SceneTracker } from "./sceneMirror";
import type { GuestPorts, HostPorts, NetworkPorts } from "./session";
import { createSettingsFollower, mirroredSettings } from "./settingsMirror";
import { createWorkspaceFollower, workspaceShareOf, type OwnLayoutStore, type SideId, type WorkspaceLike, type WorkspacePort } from "./workspaceMirror";

/** The window tabs, as the app's overlay handle has them. */
export interface ShareOverlay {
  openTabInSlot(tabId: string, slotId: SideId): void;
  closeTab(tabId: string): void;
  setSlotCollapsed?(slotId: SideId, collapsed: boolean): void;
  readonly workspace: { getSnapshot(): WorkspaceLike; subscribe(listener: () => void): () => void };
}

/** What the app gives a live share and opt-in remote agent control. */
export interface ShareApp {
  window: Window;
  settings: SettingsRegistry;
  camera: {
    capture(): NavigationSnapshot | null;
    /** False while something else, such as a 360° image, holds the camera. */
    restore(snapshot: NavigationSnapshot): boolean;
    /** True while something else holds the camera. */
    held(): boolean;
    /** Calls back after each frame the app draws. */
    subscribeFrames(listener: () => void): () => void;
  };
  viewer: {
    face(view: Partial<LookState>, options?: { durationMs?: number }): boolean;
    status(): { phase: string; view?: LookState | null };
  };
  scenes: SceneController;
  /** Follows which scene was loaded from where, from the app's start. */
  sceneTracker: SceneTracker;
  /** The app's own address, which scene paths are relative to. */
  baseUrl: string;
  /** The window tabs, once they are up. */
  overlay(): ShareOverlay | null;
  /** This build, such as a source version. */
  build: string;
  /** The Google key the globe uses, wherever it came from, such as the build's environment. */
  googleApiKey(): string | null;
  /** Live app surface for opt-in remote agent control on the Share tab (off by default). */
  agent?: ExposedAgentApp;
}

/** The reason a guest's settings show while it follows. */
export const SHARE_FORCE_REASON = "Following a live share";
const GOOGLE_KEY_ID = "map.source.googleKey";

function localStorageOf(window: Window): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function browserNetwork(window: Window): NetworkPorts {
  return {
    crypto: window.crypto,
    createPeer: createBrowserPeerFactory(localStorageOf(window)),
    createSocket: url => new (window as Window & typeof globalThis).WebSocket(url),
    closeFlushMs: 80,
    onWake(callback) {
      const visible = (): void => { if (window.document.visibilityState === "visible") callback(); };
      window.addEventListener("online", callback);
      window.addEventListener("focus", callback);
      window.document.addEventListener("visibilitychange", visible);
      return () => {
        window.removeEventListener("online", callback);
        window.removeEventListener("focus", callback);
        window.document.removeEventListener("visibilitychange", visible);
      };
    },
    timers: { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => window.clearTimeout(handle as number) },
    now: () => window.performance.now(),
  };
}

function cameraSampleOf(snapshot: NavigationSnapshot): Omit<CameraSample, "t"> {
  const { camera, view } = snapshot;
  return {
    c: [camera.center.x, camera.center.y, camera.center.z],
    yaw: camera.yaw, pitch: camera.pitch, r: camera.radius, fov: camera.fov,
    v: [round(view.latDeg, 7), round(view.lonDeg, 7), round(view.headingDeg, 3), round(view.pitchDeg, 3), round(view.zoomMeters, 2)],
  };
}

export function snapshotOf(sample: CameraSample): NavigationSnapshot {
  return {
    version: 1,
    view: { latDeg: sample.v[0], lonDeg: sample.v[1], headingDeg: sample.v[2], pitchDeg: sample.v[3], zoomMeters: sample.v[4] },
    camera: { center: { x: sample.c[0], y: sample.c[1], z: sample.c[2] }, yaw: sample.yaw, pitch: sample.pitch, radius: sample.r, fov: sample.fov },
  };
}

/** The tabs as a port; the overlay may mount after the share starts. */
function workspacePort(app: ShareApp): WorkspacePort & { dispose(): void } {
  const listeners = new Set<() => void>();
  let off: (() => void) | null = null;
  let timer: number | null = null;
  const attach = (): void => {
    if (off || listeners.size === 0) return;
    const overlay = app.overlay();
    if (!overlay) { timer ??= app.window.setTimeout(() => { timer = null; attach(); }, 250); return; }
    off = overlay.workspace.subscribe(() => { for (const listener of [...listeners]) listener(); });
    for (const listener of [...listeners]) listener();
  };
  return {
    snapshot: () => app.overlay()?.workspace.getSnapshot() ?? null,
    subscribe(listener) {
      listeners.add(listener);
      attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        off?.(); off = null;
        if (timer !== null) app.window.clearTimeout(timer);
        timer = null;
      };
    },
    open: (tabId, side) => app.overlay()?.openTabInSlot(tabId, side),
    close: tabId => app.overlay()?.closeTab(tabId),
    setCollapsed: (side, collapsed) => app.overlay()?.setSlotCollapsed?.(side, collapsed),
    dispose() {
      listeners.clear();
      off?.(); off = null;
      if (timer !== null) app.window.clearTimeout(timer);
      timer = null;
    },
  };
}

/** The scene's phase and image: what a stalled pose waits for. */
function subscribeScenePhase(scenes: SceneController, listener: () => void): () => void {
  let last = "";
  return scenes.subscribe(state => {
    const key = `${state.status?.phase ?? ""} ${state.status?.active ?? ""}`;
    if (key === last) return;
    last = key;
    listener();
  });
}

export function hostPorts(app: ShareApp, policy: () => { keys: boolean }): HostPorts & { dispose(): void } {
  const port = workspacePort(app);
  return {
    settings() {
      const { keys } = policy();
      const key = keys ? app.googleApiKey()?.trim() : null;
      const extra: Record<string, ParameterValue> = key ? { [GOOGLE_KEY_ID]: key } : {};
      return mirroredSettings(app.settings, { keys }, extra);
    },
    subscribeSettings: listener => app.settings.subscribe(() => listener()),
    camera() {
      if (app.camera.held()) return null;
      const snapshot = app.camera.capture();
      return snapshot ? cameraSampleOf(snapshot) : null;
    },
    look() {
      const status = app.viewer.status();
      const view = status.phase === "immersive" ? status.view : null;
      return view ? { h: round(view.headingDeg, 4), p: round(view.pitchDeg, 4), f: round(view.verticalFovDeg, 4) } : null;
    },
    scene: () => sceneShareOf(app.scenes, app.sceneTracker),
    subscribeScene: listener => app.scenes.subscribe(() => listener()),
    workspace() {
      const snapshot = port.snapshot();
      return snapshot ? workspaceShareOf(snapshot) : null;
    },
    subscribeWorkspace: listener => port.subscribe(listener),
    subscribeFrames: listener => app.camera.subscribeFrames(listener),
    app: app.build,
    dispose: () => port.dispose(),
  };
}

/** Session storage: the guest's own tabs while it follows, for a reload meanwhile. */
export const SHARE_OWN_TABS_KEY = "foss-earth.share.own-tabs";

function ownLayoutStore(window: Window): OwnLayoutStore {
  return {
    load() {
      try {
        const value: unknown = JSON.parse(window.sessionStorage.getItem(SHARE_OWN_TABS_KEY) ?? "null");
        return isWorkspaceShare(value) ? value : null;
      } catch { return null; }
    },
    save(layout) {
      try {
        if (layout) window.sessionStorage.setItem(SHARE_OWN_TABS_KEY, JSON.stringify(layout));
        else window.sessionStorage.removeItem(SHARE_OWN_TABS_KEY);
      } catch { /* Storage is best effort: a reload then keeps the host's tabs. */ }
    },
  };
}

export function guestPorts(app: ShareApp, timers: NetworkPorts["timers"]): GuestPorts & { dispose(): void } {
  const port = workspacePort(app);
  const workspace = createWorkspaceFollower(port, timers, { keep: ownLayoutStore(app.window), stay: SHARE_TAB_ID });
  const scene = createSceneFollower(app.scenes, app.sceneTracker, app.baseUrl);
  return {
    settings: createSettingsFollower(app.settings, SHARE_FORCE_REASON),
    restoreCamera: sample => app.camera.restore(snapshotOf(sample)),
    face: (sample: LookSample) => app.viewer.face({ headingDeg: sample.h, pitchDeg: sample.p, verticalFovDeg: sample.f }, { durationMs: 0 }),
    scene,
    subscribeScene: listener => subscribeScenePhase(app.scenes, listener),
    workspace,
    frame(callback) {
      const handle = app.window.requestAnimationFrame(() => callback());
      return () => app.window.cancelAnimationFrame(handle);
    },
    app: app.build,
    dispose() { scene.dispose(); workspace.dispose(); port.dispose(); },
  };
}
