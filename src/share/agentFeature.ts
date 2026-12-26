/**
 * Lazy chunk for an agent-only Share tab (e.g. 0SFS). Loads PeerJS, the remote agent host,
 * approval modal, and Share panel CSS without pulling globe live-sharing or scenes.
 */
import type { ExposedAgentApp } from "../agent/host";
import { createRemoteAgentHost, type RemoteAgentController } from "../agent/remoteHost";
import { browserNetwork } from "./browserNetwork";
import { createSharePanel } from "./panel";
import { readPreferences, SHARE_PREFERENCES_KEY } from "./preferences";

export interface AgentShareApp {
  window: Window;
  agent: ExposedAgentApp;
  build: string;
  /** Visible app name shown in agent approval prompts (defaults to "FOSS Earth"). */
  appName?: string;
  /** Use the code alone for verified direct LAN connections. */
  allowPairedLan?: boolean;
}

export interface MountedAgentShare {
  readonly agent: RemoteAgentController;
  dispose(): void;
}

function localStorageOf(window: Window): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

/** Runs opt-in remote agent control (off by default) and fills an agent-only Share tab. */
export function mountAgentShare(app: AgentShareApp, element: HTMLElement): MountedAgentShare {
  const network = browserNetwork(app.window);
  const storage = localStorageOf(app.window);
  let relay = readPreferences(storage).relay;
  const agent = createRemoteAgentHost({
    window: app.window,
    app: app.agent,
    build: app.build,
    appName: app.appName,
    allowPairedLan: app.allowPairedLan,
    network,
    relay,
  });
  const panel = createSharePanel(app.window.document, element, null, agent, {
    relay: {
      get: () => relay,
      set(next) {
        relay = next;
        try {
          const prefs = readPreferences(storage);
          storage?.setItem(SHARE_PREFERENCES_KEY, JSON.stringify({ ...prefs, relay: next }));
        } catch { /* Best-effort preference persistence. */ }
      },
    },
  });
  return {
    agent,
    dispose() {
      panel.destroy();
      agent.dispose();
    },
  };
}
