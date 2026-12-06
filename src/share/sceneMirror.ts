/**
 * Scenes in a live share (docs/docs/proposals/live-sharing.html): which scene the host has open, and
 * which 360° image it is in. A guest loads the same scene and goes into the same image itself, so
 * each end draws them natively; only how the image is turned is streamed (motion.ts).
 */
import { sceneManifestUrl, type SceneController } from "@foss-earth/scenes/browser";
import type { SceneShare, SceneSource } from "./protocol";

export interface SceneTracker {
  /** Where the scene now open came from; null when none is, or when it was open before tracking began. */
  source(): SceneSource | null;
  dispose(): void;
}

/** Names a scene by the app's example id, its path under the app, or its full address, in that order. */
export function sceneSourceOf(url: string, controller: Pick<SceneController, "examples">, baseUrl: string): SceneSource {
  for (const example of controller.examples) {
    try { if (sceneManifestUrl(example.url, baseUrl).href === url) return { example: example.id }; }
    catch { /* The controller already refused it. */ }
  }
  if (url.startsWith(baseUrl)) return { path: url.slice(baseUrl.length) };
  return { url };
}

/** The address a guest loads a source from: under its own app address for a path. */
export function sceneInput(source: SceneSource, baseUrl: string): { input: string; exampleId: boolean } {
  if ("example" in source) return { input: source.example, exampleId: true };
  if ("path" in source) return { input: new URL(source.path, baseUrl).href, exampleId: false };
  return { input: source.url, exampleId: false };
}

/** Follows the controller from now on. Make it as soon as the controller exists, to see the startup scene load. */
export function createSceneTracker(controller: SceneController, baseUrl: string): SceneTracker {
  let loading: string | null = controller.state().loading;
  let loaded: SceneSource | null = null;
  const off = controller.subscribe(state => {
    if (state.loading) { loading = state.loading; return; }
    if (loading !== null && state.errors.length === 0 && state.status) loaded = sceneSourceOf(loading, controller, baseUrl);
    loading = null;
    if (!state.status) loaded = null;
  });
  return { source: () => loaded, dispose: off };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What the host shows: its scene and the image it is in or entering. */
export function sceneShareOf(controller: SceneController, tracker: SceneTracker): SceneShare | null {
  const status = controller.state().status;
  const source = tracker.source();
  if (!status || !source) return null;
  const active = status.target ?? status.active;
  const view = status.view ?? null;
  return { source, active: status.phase === "exiting" ? null : active, view: view ? { headingDeg: view.headingDeg, pitchDeg: view.pitchDeg, verticalFovDeg: view.verticalFovDeg } : null };
}

export interface SceneFollower {
  follow(share: SceneShare | null): void;
  dispose(): void;
}

/**
 * Guest side: loads, enters and leaves as the host does. Each action is tried once for what the
 * host shows, so an image this device cannot open is not retried in a loop.
 */
export function createSceneFollower(controller: SceneController, tracker: SceneTracker, baseUrl: string): SceneFollower {
  let desired: SceneShare | null | undefined;
  let tried = new Set<string>();
  const once = (action: string): boolean => {
    if (tried.has(action)) return false;
    tried.add(action);
    return true;
  };
  function reconcile(): void {
    if (desired === undefined) return;
    const state = controller.state();
    if (state.loading) return;
    if (desired === null) {
      if (state.status && once("unload")) controller.unload();
      return;
    }
    const current = tracker.source();
    if (!current || !sameJson(current, desired.source)) {
      if (once(`load ${JSON.stringify(desired.source)}`)) {
        const { input, exampleId } = sceneInput(desired.source, baseUrl);
        void controller.load(input, { exampleId });
      }
      return;
    }
    const status = state.status, handle = controller.handle();
    if (!status || !handle) return;
    // Wait for a flight in or out to land before the next one.
    if (status.phase === "entering" || status.phase === "exiting" || status.phase === "preparing") return;
    if (desired.active === null) {
      if (status.active !== null && once("exit")) void handle.exit();
      return;
    }
    if (status.active === desired.active) return;
    if (once(`enter ${desired.active}`)) void handle.enter(desired.active, desired.view ? { view: desired.view } : {});
  }
  const off = controller.subscribe(() => reconcile());
  return {
    follow(share) {
      if (desired !== undefined && sameJson(share, desired)) return;
      const sameTarget = desired !== undefined && desired !== null && share !== null && sameJson(share.source, desired.source) && share.active === desired.active;
      desired = share;
      // A new view of the same image is the look stream's to show; anything else may be tried afresh.
      if (!sameTarget) tried = new Set();
      reconcile();
    },
    dispose: off,
  };
}
