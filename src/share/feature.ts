/**
 * Live sharing, loaded when the Share tab is first shown, or at once on a page opened from a
 * share's link or reloaded while hosting (index.ts).
 */
import type { ShareApp } from "./appPorts";
import { createShareController, type ShareController } from "./controller";
import { createSharePanel } from "./panel";

export interface MountedShare {
  readonly controller: ShareController;
  dispose(): void;
}

/** Runs the share and fills the Share tab's element with its controls. */
export function mountLiveShare(app: ShareApp, element: HTMLElement): MountedShare {
  const controller = createShareController(app);
  const panel = createSharePanel(app.window.document, element, controller);
  return {
    controller,
    dispose() {
      panel.destroy();
      controller.dispose();
    },
  };
}
