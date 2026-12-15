/**
 * Live sharing and opt-in remote agent control, loaded when the Share tab is first shown, or at
 * once on a page opened from a share's link or reloaded while hosting (index.ts).
 */
import { createRemoteAgentHost, type RemoteAgentController } from "../agent/remoteHost";
import { mountAgentShare, type AgentShareApp, type MountedAgentShare } from "./agentFeature";
import { browserNetwork, type ShareApp } from "./appPorts";
import { createShareController, type ShareController } from "./controller";
import { createSharePanel } from "./panel";

export { mountAgentShare, type AgentShareApp, type MountedAgentShare };

export interface MountedShare {
  readonly controller: ShareController;
  readonly agent: RemoteAgentController | null;
  dispose(): void;
}

/** Runs live sharing + opt-in remote agent control (off by default) and fills the Share tab. */
export function mountLiveShare(app: ShareApp, element: HTMLElement): MountedShare {
  const network = browserNetwork(app.window);
  const controller = createShareController(app, { network });
  const agent = app.agent
    ? createRemoteAgentHost({
      window: app.window,
      app: app.agent,
      build: app.build,
      appName: app.appName,
      network,
      relay: controller.preferences().relay,
    })
    : null;
  const offRelay = agent
    ? controller.subscribe(() => { agent.setRelay(controller.preferences().relay); })
    : () => {};
  const panel = createSharePanel(app.window.document, element, controller, agent);
  return {
    controller,
    agent,
    dispose() {
      offRelay();
      panel.destroy();
      agent?.dispose();
      controller.dispose();
    },
  };
}
