/**
 * Lazy Share tab for opt-in remote agent control without globe live-sharing (e.g. 0SFS).
 * Kept tiny so PeerJS, crypto and panel CSS load only when the Share tab is first shown.
 */
import type { AgentShareApp, MountedAgentShare } from "./agentFeature";

export type { AgentShareApp };

export interface AgentShareTab {
  /** The Share tab's content. */
  readonly element: HTMLElement;
  /** The Share tab was shown: its controls load. */
  shown(): void;
  dispose(): void;
}

export interface AgentShareOptions {
  app: AgentShareApp;
  load(): Promise<typeof import("./agentFeature")>;
}

export function createAgentShare(options: AgentShareOptions): AgentShareTab {
  const { app } = options;
  const document = app.window.document;
  const element = document.createElement("div");
  element.className = "foss-earth-status-section foss-earth-share foss-earth-share--agent-only";
  const note = (text: string): HTMLParagraphElement => {
    const line = document.createElement("p");
    line.className = "foss-earth-choices__note";
    line.textContent = text;
    return line;
  };
  element.append(note("Loading…"));
  let mounted: MountedAgentShare | null = null;
  let loading: Promise<MountedAgentShare | null> | null = null;
  let disposed = false;
  const mount = (): Promise<MountedAgentShare | null> => loading ??= options.load().then(feature => {
    if (disposed) return null;
    mounted = feature.mountAgentShare(app, element);
    return mounted;
  }, (error: unknown) => {
    loading = null;
    if (!disposed) element.replaceChildren(note(`Share controls could not load. ${error instanceof Error ? error.message : String(error)}`));
    return null;
  });
  return {
    element,
    shown() { void mount(); },
    dispose() {
      if (disposed) return;
      disposed = true;
      mounted?.dispose();
      mounted = null;
    },
  };
}
