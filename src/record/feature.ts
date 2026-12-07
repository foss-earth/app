/**
 * Lazy entry point for camera recording, playback, and frame/video capture
 * (docs/docs/proposals/camera-recording-capture.html).
 * Loaded on demand when the Record tab is opened or an agent RPC invokes it.
 */
import { createRecorderController, type RecorderAppPorts, type RecorderController, type RecorderStateSnapshot } from "./controller";
import { createRecordPanel } from "./panel";

export interface MountedCameraRecorder {
  readonly controller: RecorderController;
  dispose(): void;
}

export function mountCameraRecorder(
  ports: RecorderAppPorts,
  element: HTMLElement,
  onStateChange?: (snapshot: RecorderStateSnapshot) => void,
): MountedCameraRecorder {
  const controller = createRecorderController(ports);
  const panel = createRecordPanel(ports.window.document, element, controller);
  const offState = onStateChange
    ? controller.subscribe(() => onStateChange(controller.snapshot()))
    : () => {};
  onStateChange?.(controller.snapshot());
  return {
    controller,
    dispose(): void {
      offState();
      panel.destroy();
      controller.dispose();
    },
  };
}
