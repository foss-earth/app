/**
 * Live sharing's place in the app (docs/docs/proposals/live-sharing.html): the Share tab, with the
 * rest loaded when the tab is first shown, or at once on a page opened from a share's link or
 * reloaded while it hosted. Kept small: everything else is in feature.ts's chunk.
 */
import type { ShareApp } from "./appPorts";
import type { MountedShare } from "./feature";
import { SHARE_HOSTING_KEY, readShareInvite } from "./link";
import { createSceneTracker } from "./sceneMirror";

export { createAgentShare, type AgentShareApp, type AgentShareOptions, type AgentShareTab } from "./agentShare";
export type { ShareApp, ShareOverlay } from "./appPorts";

export interface LiveShare {
  /** The Share tab's content. */
  readonly element: HTMLElement;
  /** The Share tab was shown: its controls load. */
  shown(): void;
  dispose(): void;
}

export interface LiveShareOptions {
  app: Omit<ShareApp, "sceneTracker">;
  load(): Promise<typeof import("./feature")>;
  /** False in embedded hosts that own the page URL hash. Defaults to true. */
  followLocationHash?: boolean;
}

function hostedBeforeReload(window: Window): boolean {
  try { return window.sessionStorage.getItem(SHARE_HOSTING_KEY) === "1"; } catch { return false; }
}

export function createLiveShare(options: LiveShareOptions): LiveShare {
  const { app } = options;
  const { window } = app;
  const document = window.document;
  const element = document.createElement("div");
  element.className = "foss-earth-status-section foss-earth-share";
  const note = (text: string): HTMLParagraphElement => {
    const line = document.createElement("p");
    line.className = "foss-earth-choices__note";
    line.textContent = text;
    return line;
  };
  element.append(note("Loading…"));
  // Made now, so the scene opened at start is known by where it came from when sharing starts later.
  const sceneTracker = createSceneTracker(app.scenes, app.baseUrl);
  let mounted: MountedShare | null = null;
  let loading: Promise<MountedShare | null> | null = null;
  let disposed = false;
  const mount = (): Promise<MountedShare | null> => loading ??= options.load().then(feature => {
    if (disposed) return null;
    mounted = feature.mountLiveShare({ ...app, sceneTracker }, element);
    return mounted;
  }, (error: unknown) => {
    // A later showing tries again.
    loading = null;
    if (!disposed) element.replaceChildren(note(`Sharing could not load. ${error instanceof Error ? error.message : String(error)}`));
    return null;
  });
  const followLocationHash = options.followLocationHash !== false;
  const follow = (): void => {
    const invite = readShareInvite(window.location.hash);
    if (invite) void mount().then(share => share?.controller.join(invite));
  };
  if (followLocationHash) {
    window.addEventListener("hashchange", follow);
    if (readShareInvite(window.location.hash)) follow();
    else if (hostedBeforeReload(window)) void mount().then(share => share?.controller.host());
  }
  return {
    element,
    shown() { void mount(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (followLocationHash) window.removeEventListener("hashchange", follow);
      sceneTracker.dispose();
      mounted?.dispose();
      mounted = null;
    },
  };
}
