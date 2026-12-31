/**
 * Lazy entry point for `@foss-earth/gmoc` in `foss-earth/app`.
 * Dynamically imported ONLY when the `GMOC` tab is opened or `gmoc.enabled=1` is set.
 */
import {
  GMOC_SETTING_IDS,
  GMOC_PRESETS,
  defaultGmocState,
  type GmocColorBy,
  type GmocDensityTier,
  type GmocDepthMode,
  type GmocSpeedPreset,
  type GmocState,
} from "@foss-earth/gmoc";
import { createGmocLayer, type GmocLayerHandle } from "@foss-earth/gmoc/render";
import { createGmocPanel } from "@foss-earth/gmoc/panel";
import "@foss-earth/gmoc/panel.css";
import { PANINI_VERTEX_GLSL, PANINI_VERTEX_WGSL, paniniVertexUniforms } from "@foss-earth/renderer/babylon";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { GmocHostPorts } from "./index";

export interface MountedGmocFeature {
  readonly layer: GmocLayerHandle;
  dispose(): void;
}

function readStateFromSettings(settings: SettingsRegistry): GmocState {
  const base = defaultGmocState("./gmoc-data/manifest.json");
  const get = <T>(id: string, fallback: T): T =>
    settings.has(id) ? (settings.get(id) as T) : fallback;

  const rawMode = get<string>(GMOC_SETTING_IDS.mode, base.mode);
  const dualFlag = get<boolean>(GMOC_SETTING_IDS.dualDepth, rawMode === "dual");
  // Honor explicit `gmoc.dualDepth` or `gmoc.mode`
  const mode: GmocDepthMode = rawMode === "single" || rawMode === "dual"
    ? rawMode
    : (dualFlag ? "dual" : "single");

  const rawColor = get<string>(GMOC_SETTING_IDS.colorBy, base.colorBy);
  const colorBy: GmocColorBy =
    rawColor === "depth" || rawColor === "amoc" || rawColor === "temperature" || rawColor === "salinity" || rawColor === "speed"
      ? rawColor
      : base.colorBy;

  const rawSpeed = get<string>(GMOC_SETTING_IDS.speed, base.speed);
  const speed: GmocSpeedPreset =
    rawSpeed === "slow" || rawSpeed === "normal" || rawSpeed === "fast" ? rawSpeed : base.speed;

  const rawDensity = get<string>(GMOC_SETTING_IDS.density, base.density);
  const density: GmocDensityTier =
    rawDensity === "auto" || rawDensity === "low" || rawDensity === "medium" || rawDensity === "high"
      ? rawDensity
      : base.density;

  const dataUrl = get<string>(GMOC_SETTING_IDS.dataUrl, base.dataUrl).trim() || base.dataUrl;

  return {
    ...base,
    enabled: Boolean(get<boolean>(GMOC_SETTING_IDS.enabled, false)),
    playing: Boolean(get<boolean>(GMOC_SETTING_IDS.playing, true)),
    mode,
    depthMeters: Number(get<number>(GMOC_SETTING_IDS.depthMeters, base.depthMeters)) || base.depthMeters,
    deepDepthMeters: Number(get<number>(GMOC_SETTING_IDS.deepDepthMeters, base.deepDepthMeters)) || base.deepDepthMeters,
    colorBy,
    speed,
    density,
    trailLength: Number(get<number>(GMOC_SETTING_IDS.trailLength, base.trailLength)) || base.trailLength,
    scalarOverlay: Boolean(get<boolean>(GMOC_SETTING_IDS.scalarOverlay, false)),
    dataUrl,
  };
}

export function mountGmocFeature(
  ports: GmocHostPorts,
  container: HTMLElement,
): MountedGmocFeature {
  const { runtime, settings } = ports;
  let syncingSettings = false;

  const initialState = readStateFromSettings(settings);
  const url = new URL(ports.document.URL);
  if (url.searchParams.get("launch") === "gmoc" && !url.searchParams.has("scene") && !url.hash) {
    const global = GMOC_PRESETS.find(preset => preset.id === "global-perpetual-ocean");
    if (global) ports.setViewState(global.camera);
  }
  const layer = createGmocLayer({
    scene: runtime.scene,
    parent: runtime.getWorldRoot?.() ?? null,
    initialState,
    profiler: runtime.frameProfile?.profiler ?? null,
    panini: {
      vertexGlsl: PANINI_VERTEX_GLSL,
      vertexWgsl: PANINI_VERTEX_WGSL,
      getUniforms: paniniVertexUniforms,
    },
    requestRender: () => runtime.requestRender(),
    onContinuousChange: active => ports.setContinuous(active),
    onManifestLoaded: () => panel.sync(),
    onStateChange: next => {
      syncSettingsFromState(next);
      panel.sync();
    },
    onError: message => {
      ports.onError?.(`GMOC: ${message}`);
      panel.sync();
    },
  });

  function setIfDiff(id: string, value: unknown): void {
    if (!settings.has(id)) return;
    if (!Object.is(settings.get(id), value)) {
      settings.set(id, value as never);
    }
  }

  function syncSettingsFromState(next: GmocState): void {
    if (syncingSettings) return;
    syncingSettings = true;
    try {
      setIfDiff(GMOC_SETTING_IDS.enabled, next.enabled);
      setIfDiff(GMOC_SETTING_IDS.playing, next.playing);
      setIfDiff(GMOC_SETTING_IDS.mode, next.mode);
      setIfDiff(GMOC_SETTING_IDS.dualDepth, next.mode === "dual");
      setIfDiff(GMOC_SETTING_IDS.depthMeters, next.depthMeters);
      setIfDiff(GMOC_SETTING_IDS.deepDepthMeters, next.deepDepthMeters);
      setIfDiff(GMOC_SETTING_IDS.colorBy, next.colorBy);
      setIfDiff(GMOC_SETTING_IDS.speed, next.speed);
      setIfDiff(GMOC_SETTING_IDS.density, next.density);
      setIfDiff(GMOC_SETTING_IDS.trailLength, next.trailLength);
      setIfDiff(GMOC_SETTING_IDS.scalarOverlay, next.scalarOverlay);
      setIfDiff(GMOC_SETTING_IDS.dataUrl, next.dataUrl);
    } finally {
      syncingSettings = false;
    }
  }

  const panel = createGmocPanel({
    document: ports.document,
    getState: () => layer.getState(),
    setState: partial => layer.setState(partial),
    getManifest: () => layer.getManifest(),
    getTelemetry: () => layer.getTelemetry(),
    onFlyTo: cam => {
      ports.setViewState({
        latDeg: cam.latDeg,
        lonDeg: cam.lonDeg,
        zoomMeters: cam.zoomMeters,
        headingDeg: cam.headingDeg,
        pitchDeg: cam.pitchDeg,
      });
    },
  });

  container.replaceChildren(panel.element);

  // Reflect external settings changes (e.g. Settings tab / presets / URL / Share) live into GMOC
  const gmocSettingIdSet = new Set<string>(Object.values(GMOC_SETTING_IDS));
  const offSettings = settings.subscribe(changed => {
    if (syncingSettings) return;
    let relevant = false;
    for (const id of changed) {
      if (gmocSettingIdSet.has(id)) {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;
    syncingSettings = true;
    try {
      const patch: { -readonly [K in keyof GmocState]?: GmocState[K] } = {};
      if (changed.has(GMOC_SETTING_IDS.enabled)) patch.enabled = Boolean(settings.get(GMOC_SETTING_IDS.enabled));
      if (changed.has(GMOC_SETTING_IDS.playing)) patch.playing = Boolean(settings.get(GMOC_SETTING_IDS.playing));
      if (changed.has(GMOC_SETTING_IDS.mode)) {
        const m = settings.get(GMOC_SETTING_IDS.mode);
        if (m === "single" || m === "dual") patch.mode = m;
      } else if (changed.has(GMOC_SETTING_IDS.dualDepth)) {
        patch.mode = settings.get(GMOC_SETTING_IDS.dualDepth) === true ? "dual" : "single";
      }
      if (changed.has(GMOC_SETTING_IDS.depthMeters)) patch.depthMeters = Number(settings.get(GMOC_SETTING_IDS.depthMeters));
      if (changed.has(GMOC_SETTING_IDS.deepDepthMeters)) patch.deepDepthMeters = Number(settings.get(GMOC_SETTING_IDS.deepDepthMeters));
      if (changed.has(GMOC_SETTING_IDS.colorBy)) patch.colorBy = settings.get(GMOC_SETTING_IDS.colorBy) as GmocColorBy;
      if (changed.has(GMOC_SETTING_IDS.speed)) patch.speed = settings.get(GMOC_SETTING_IDS.speed) as GmocSpeedPreset;
      if (changed.has(GMOC_SETTING_IDS.density)) patch.density = settings.get(GMOC_SETTING_IDS.density) as GmocDensityTier;
      if (changed.has(GMOC_SETTING_IDS.trailLength)) patch.trailLength = Number(settings.get(GMOC_SETTING_IDS.trailLength));
      if (changed.has(GMOC_SETTING_IDS.scalarOverlay)) patch.scalarOverlay = Boolean(settings.get(GMOC_SETTING_IDS.scalarOverlay));
      if (changed.has(GMOC_SETTING_IDS.dataUrl)) patch.dataUrl = String(settings.get(GMOC_SETTING_IDS.dataUrl) ?? "").trim();
      layer.setState(patch);
      panel.sync();
    } finally {
      syncingSettings = false;
    }
  });

  // Hook into the globe frame lifecycle (zero work while disabled)
  const beforeRenderObserver = runtime.scene.onBeforeRenderObservable.add(() => {
    const cam = runtime.geospatialCamera ?? runtime.scene.activeCamera;
    const canvas = runtime.engine.getRenderingCanvas?.();
    const worldRoot = runtime.getWorldRoot?.() ?? null;
    layer.update({
      nowMs: performance.now(),
      camera: cam,
      worldMatrix: worldRoot ? worldRoot.computeWorldMatrix(true) : null,
      viewportWidthCss: canvas?.clientWidth || undefined,
      viewportHeightCss: canvas?.clientHeight || undefined,
    });
  });

  return {
    layer,
    dispose(): void {
      offSettings();
      runtime.scene.onBeforeRenderObservable.remove(beforeRenderObserver);
      panel.dispose();
      layer.dispose();
      ports.setContinuous(false);
      container.replaceChildren();
    },
  };
}
