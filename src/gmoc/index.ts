/**
 * Thin eager shell for the lazy `GMOC` tab (`host:gmoc`).
 *
 * Strictly zero Babylon.js, zero `@foss-earth/gmoc/render`, zero `@foss-earth/gmoc/stream`,
 * zero `@foss-earth/gmoc/panel`, and zero CSS imports so normal globe boot downloads
 * 0 KB of GMOC JS and 0 KB of `.gmocpack` ocean data while GMOC is disabled.
 */
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { GlobeViewState } from "@foss-earth/engine";
import type { BabylonRuntime } from "@foss-earth/engine/babylon";
import type { MountedGmocFeature } from "./feature";

export const GMOC_TAB_ID = "host:gmoc" as const;

export interface GmocHostPorts {
  readonly document: Document;
  readonly runtime: BabylonRuntime;
  readonly settings: SettingsRegistry;
  readonly setContinuous: (active: boolean) => void;
  readonly setViewState: (partial: Partial<GlobeViewState>) => void;
  readonly getWorldMatrix?: () => ReturnType<NonNullable<BabylonRuntime["scene"]["getTransformMatrix"]>> | null;
  readonly onError?: (message: string) => void;
}

export interface GmocHostHandle {
  readonly element: HTMLElement;
  /** Called when the GMOC tab becomes visible so its lazy chunk loads on demand. */
  shown(): void;
  /** Inspect telemetry if loaded, or null while GMOC remains unloaded. */
  getTelemetry(): unknown | null;
  dispose(): void;
}

export interface GmocShellOptions {
  readonly ports: GmocHostPorts;
  readonly load: () => Promise<typeof import("./feature")>;
}

export function createGmocHost(options: GmocShellOptions): GmocHostHandle {
  const { ports } = options;
  const doc = ports.document;
  const element = doc.createElement("div");
  element.className = "foss-earth-status-section foss-earth-gmoc";

  const makeNote = (text: string): HTMLParagraphElement => {
    const p = doc.createElement("p");
    p.className = "foss-earth-choices__note";
    p.textContent = text;
    return p;
  };
  element.append(makeNote("Loading GMOC ocean currents…"));

  let mounted: MountedGmocFeature | null = null;
  let loading: Promise<MountedGmocFeature | null> | null = null;
  let disposed = false;

  const ensureMounted = (): Promise<MountedGmocFeature | null> => {
    if (disposed) return Promise.resolve(null);
    loading ??= options.load().then(
      feature => {
        if (disposed) return null;
        mounted = feature.mountGmocFeature(ports, element);
        return mounted;
      },
      (err: unknown) => {
        loading = null;
        const msg = err instanceof Error ? err.message : String(err);
        if (!disposed) {
          element.replaceChildren(makeNote(`GMOC could not load. ${msg}`));
          ports.onError?.(`GMOC: ${msg}`);
        }
        return null;
      },
    );
    return loading;
  };

  // Watch `gmoc.enabled`: if enabled via URL (`?set.gmoc.enabled=1`), saved state, or settings search, load immediately.
  let offEnabled: (() => void) | null = null;
  if (ports.settings.has("gmoc.enabled")) {
    if (ports.settings.get("gmoc.enabled") === true) {
      void ensureMounted();
    }
    offEnabled = ports.settings.watch("gmoc.enabled", value => {
      if (value === true) void ensureMounted();
    });
  }

  return {
    element,
    shown() {
      void ensureMounted();
    },
    getTelemetry() {
      return mounted ? mounted.layer.getTelemetry() : null;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      offEnabled?.();
      offEnabled = null;
      mounted?.dispose();
      mounted = null;
      ports.setContinuous(false);
    },
  };
}
