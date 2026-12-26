/**
 * Shared RPC host for inspecting and controlling a live FOSS Earth tab.
 * Used by both the dev server bridge (src/dev/agentBridgeClient.ts) and the opt-in
 * peer-to-peer remote agent host (src/agent/remoteHost.ts) so both share one implementation
 * with identical validation and secret redaction.
 */
import type { AbstractEngine, Camera } from "@babylonjs/core";
import { redactIssueReport, reportSecrets } from "@g-ai/tabs-ui/diagnostics";
import { formatValue, type ParameterValue, type SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { AgentRecorderPort } from "../record/index.ts";
import { readDisplayedCanvasFrame, type FrameCacheEngine, type LastFrameCache } from "./frameCache.ts";
import { AGENT_ACTION_METHODS, AGENT_METHODS } from "./protocol.ts";
import { isSensitiveSettingId, redactBridgeData } from "./redact.ts";

export { AGENT_ACTION_METHODS, AGENT_METHODS };

const CHANGED = new Set(["user", "url", "preset", "host"]);

interface SourceSummary { id: string; label: string | null }

interface AgentSkyEnvironment {
  model?: string;
  direct?: "sun" | "moon" | null;
  ev100?: number;
  meteredEv100?: number;
  adaptedEv100?: number;
  meterPolicy?: string;
  meterGroundShare?: number;
  exposureHeld?: "dark" | "bright" | null;
  whiteLuminance?: number;
  exposure?: {
    requestedPipeline?: string;
    pipeline?: string;
    preset?: string;
    toneOperator?: string;
    meterPattern?: string;
    evBase?: number;
    evDisplay?: number;
    evTarget?: number;
    meteredEv100?: number;
    keyEv100?: number;
    highlightEv100?: number;
    priorEv100?: number | null;
    activeShare?: number;
    settled?: boolean;
    ownsExposureCompensation?: boolean;
    cost?: {
      histogramGpuMs?: number;
      readbackLatencyMs?: number;
      toneMapGpuMs?: number;
      rtBytes?: number;
      dispatches?: number;
    };
  } | null;
  illumination?: {
    utcMs?: number;
    sunElevationDeg?: number;
    sunAzimuthDeg?: number;
    meteredLux?: number;
  };
}

export interface AgentRuntime {
  status: {
    mode: string;
    message?: string;
    rasterBaseMap?: { id?: string; label?: string } | null;
    displayedRasterBaseMap?: { id?: string; label?: string } | null;
    terrainSource?: { id?: string; label?: string } | null;
    lastError?: string | null;
  };
  renderer: { mode: string; requested?: string; fallbackReason?: string | null };
  getViewState(): { latDeg: number; lonDeg: number; headingDeg: number; pitchDeg: number; zoomMeters: number } | null;
  setViewState(partial: Partial<{ latDeg: number; lonDeg: number; headingDeg: number; pitchDeg: number; zoomMeters: number }>): void;
  getTileMetrics?(): { visibleTiles: number; activeTiles: number } | null;
  getOceanTiles?(): { sea: number; land: number } | null;
  getMapImagery?(): { path: string; requestedSource: string | null; displayedSource: string | null; atlas: { capacity: number; freeSlots: number; estimatedGpuBytes: number } | null } | null;
  isRendering?(): boolean;
  isStreamingTiles?(): boolean;
  requestRender?(): void;
  /** Test double. The running app captures the last rendered frame by default, or re-renders on `rerender: true`. */
  captureFrame?(maxEdge: number, options?: { rerender?: boolean }): Promise<MapFrame>;
  sky?: { getEnvironment?(): AgentSkyEnvironment | null } | null;
  engine: FrameCacheEngine & { getFps?(): number };
  scene?: { activeCamera?: unknown };
  geospatialCamera?: unknown;
}

export interface ExposedDiagnostics {
  report(options?: { allSettings?: boolean }): Promise<string>;
  trail: { steps(): readonly { ms: number; text: string; count?: number; lastMs?: number }[] };
}

export interface ExposedAgentApp {
  settings: SettingsRegistry;
  runtime: AgentRuntime;
  diagnostics: ExposedDiagnostics;
  /** Last-rendered frame cache attached while an agent bridge/host is active. */
  lastFrame?: Pick<LastFrameCache, "capture">;
  /** Optional camera recorder & playback port (`src/record/index.ts`). */
  recorder?: AgentRecorderPort;
}

export interface MapFrame { mime: "image/jpeg"; width: number; height: number; dataUrl: string }

interface ConsoleLine { level: "warning" | "error"; text: string; at: number }

const consoleLines: ConsoleLine[] = [];
let restoreConsole: (() => void) | null = null;

function remember(level: "warning" | "error", args: readonly unknown[]): void {
  const text = args.map(describeArg).join(" ").replace(/\s+/g, " ").trim().slice(0, 500);
  if (!text) return;
  consoleLines.push({ level, text, at: Date.now() });
  if (consoleLines.length > 100) consoleLines.shift();
}

function describeArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  return typeof value;
}

function ensureConsoleTap(): void {
  if (restoreConsole) return;
  const warn = console.warn.bind(console);
  const error = console.error.bind(console);
  console.warn = ((...args: unknown[]) => { remember("warning", args); warn(...args); }) as Console["warn"];
  console.error = ((...args: unknown[]) => { remember("error", args); error(...args); }) as Console["error"];
  restoreConsole = () => {
    console.warn = warn as Console["warn"];
    console.error = error as Console["error"];
    restoreConsole = null;
  };
}

/** Drops the console tap. Tests call this so later tests see the original console. */
export function resetAgentConsoleTap(): void {
  restoreConsole?.();
  consoleLines.length = 0;
}

export function exposedAgentApp(): ExposedAgentApp | null {
  const host = (globalThis as { __fossEarthAgentHost?: Partial<ExposedAgentApp> }).__fossEarthAgentHost;
  if (!host?.settings || !host.runtime || !host.diagnostics) return null;
  return host as ExposedAgentApp;
}

function secretsOf(settings: SettingsRegistry): string[] {
  try { return reportSecrets(settings); }
  catch { return []; }
}

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function settingId(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i.test(value) || value.length > 120) {
    throw new Error("The setting id is not valid.");
  }
  return value;
}

function parameterValue(value: unknown): ParameterValue | null {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const record = objectOf(value);
  if (typeof record.min === "number" && typeof record.max === "number" && Number.isFinite(record.min) && Number.isFinite(record.max) && Object.keys(record).length === 2) {
    return { min: record.min, max: record.max };
  }
  return null;
}

function layerIsSet(value: ParameterValue | undefined): boolean {
  if (value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function plain(value: ParameterValue): ParameterValue {
  return typeof value === "object" ? { min: value.min, max: value.max } : value;
}

function textOf(settings: SettingsRegistry, id: string, value: ParameterValue): string {
  try {
    const state = settings.inspect(id);
    return formatValue(state.spec, value, state.choices);
  } catch {
    return "";
  }
}

function projectSetting(settings: SettingsRegistry, id: string, scope: "full" | "brief"): Record<string, unknown> {
  const state = settings.inspect(id);
  if (state.spec.sensitive || isSensitiveSettingId(id)) {
    const set = [state.value, state.layers.saved?.value, state.layers.url?.value, state.layers.forced?.value, state.layers.hostDefault?.value].some(layerIsSet);
    return { id, sensitive: true, set };
  }
  const row: Record<string, unknown> = {
    id,
    value: plain(state.value),
    text: textOf(settings, id, state.value),
    defaultValue: plain(state.defaultValue),
    provenance: state.provenance,
  };
  if (scope === "brief") return row;
  const layers: Record<string, unknown> = {
    default: { value: plain(state.layers.default.value), derivedFrom: state.layers.default.derivedFrom },
  };
  if (state.layers.hostDefault) layers.hostDefault = { value: plain(state.layers.hostDefault.value), derivedFrom: state.layers.hostDefault.derivedFrom };
  if (state.layers.saved) layers.saved = { value: plain(state.layers.saved.value), ...(state.layers.saved.preset ? { preset: state.layers.saved.preset } : {}) };
  if (state.layers.url) layers.url = { value: plain(state.layers.url.value) };
  if (state.layers.forced) layers.forced = { value: plain(state.layers.forced.value), reason: state.layers.forced.reason };
  row.layers = layers;
  return row;
}

function settingsResult(settings: SettingsRegistry, params: Record<string, unknown>): unknown {
  const scope = params.scope === "changed" || params.scope === "inspect" ? params.scope : "effective";
  if (scope === "inspect") {
    const id = settingId(params.id);
    if (!settings.has(id)) throw new Error(`No setting ${id}.`);
    return { scope, setting: projectSetting(settings, id, "full") };
  }
  const rows = settings.list().flatMap(spec => {
    if (scope === "changed" && !CHANGED.has(settings.inspect(spec.id).provenance)) return [];
    return [projectSetting(settings, spec.id, "brief")];
  });
  return { scope, settings: rows };
}

function sourceSummary(source: { id?: string; label?: string } | null | undefined): SourceSummary | null {
  if (!source || typeof source.id !== "string" || !source.id) return null;
  return { id: source.id, label: typeof source.label === "string" ? source.label : null };
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function skySummary(runtime: AgentRuntime): Record<string, unknown> | null {
  const env = runtime.sky?.getEnvironment?.();
  if (!env) return null;
  const light = env.illumination;
  const utcMs = finite(light?.utcMs);
  return {
    model: typeof env.model === "string" ? env.model : null,
    direct: env.direct ?? null,
    utcIso: utcMs !== null ? new Date(utcMs).toISOString() : null,
    sunElevationDeg: finite(light?.sunElevationDeg),
    sunAzimuthDeg: finite(light?.sunAzimuthDeg),
    meteredLux: finite(light?.meteredLux),
    ev100: finite(env.ev100),
    meteredEv100: finite(env.meteredEv100),
    adaptedEv100: finite(env.adaptedEv100),
    meterPolicy: typeof env.meterPolicy === "string" ? env.meterPolicy : null,
    meterGroundShare: finite(env.meterGroundShare),
    exposureHeld: env.exposureHeld === "dark" || env.exposureHeld === "bright" ? env.exposureHeld : null,
    whiteLuminance: finite(env.whiteLuminance),
    ...(env.exposure ? {
      exposure: {
        requestedPipeline: typeof env.exposure.requestedPipeline === "string" ? env.exposure.requestedPipeline : null,
        pipeline: typeof env.exposure.pipeline === "string" ? env.exposure.pipeline : null,
        preset: typeof env.exposure.preset === "string" ? env.exposure.preset : null,
        toneOperator: typeof env.exposure.toneOperator === "string" ? env.exposure.toneOperator : null,
        meterPattern: typeof env.exposure.meterPattern === "string" ? env.exposure.meterPattern : null,
        evBase: finite(env.exposure.evBase),
        evDisplay: finite(env.exposure.evDisplay),
        evTarget: finite(env.exposure.evTarget),
        meteredEv100: finite(env.exposure.meteredEv100),
        keyEv100: finite(env.exposure.keyEv100),
        highlightEv100: finite(env.exposure.highlightEv100),
        priorEv100: finite(env.exposure.priorEv100),
        activeShare: finite(env.exposure.activeShare),
        settled: typeof env.exposure.settled === "boolean" ? env.exposure.settled : null,
        ownsExposureCompensation: typeof env.exposure.ownsExposureCompensation === "boolean" ? env.exposure.ownsExposureCompensation : null,
        cost: env.exposure.cost ? {
          histogramGpuMs: finite(env.exposure.cost.histogramGpuMs),
          readbackLatencyMs: finite(env.exposure.cost.readbackLatencyMs),
          toneMapGpuMs: finite(env.exposure.cost.toneMapGpuMs),
          rtBytes: finite(env.exposure.cost.rtBytes),
          dispatches: finite(env.exposure.cost.dispatches),
        } : null,
      },
    } : {}),
  };
}

function stateResult(app: ExposedAgentApp): unknown {
  const { runtime, settings } = app;
  const status = runtime.status;
  const view = runtime.getViewState();
  const tiles = runtime.getTileMetrics?.() ?? null;
  const oceanTiles = runtime.getOceanTiles?.() ?? null;
  const imagery = runtime.getMapImagery?.() ?? null;
  const sky = skySummary(runtime);
  const fps = runtime.engine.getFps?.();
  return {
    mode: status.mode,
    message: typeof status.message === "string" ? status.message : null,
    basemap: {
      active: sourceSummary(status.rasterBaseMap),
      displayed: sourceSummary(status.displayedRasterBaseMap) ?? sourceSummary(status.rasterBaseMap),
    },
    elevation: sourceSummary(status.terrainSource),
    ocean: {
      setting: settings.has("map.ocean") ? settings.get("map.ocean") : null,
      sea: oceanTiles && typeof oceanTiles.sea === "number" ? oceanTiles.sea : null,
      land: oceanTiles && typeof oceanTiles.land === "number" ? oceanTiles.land : null,
    },
    camera: view ? {
      latDeg: view.latDeg,
      lonDeg: view.lonDeg,
      zoomMeters: view.zoomMeters,
      headingDeg: view.headingDeg,
      pitchDeg: view.pitchDeg,
    } : null,
    ...(sky ? { sky } : {}),
    tiles: tiles && finite(tiles.visibleTiles) !== null && finite(tiles.activeTiles) !== null
      ? { visibleTiles: tiles.visibleTiles, activeTiles: tiles.activeTiles }
      : null,
    imagery: imagery ? {
      path: imagery.path,
      requestedSource: imagery.requestedSource,
      displayedSource: imagery.displayedSource,
      atlas: imagery.atlas ? {
        capacity: imagery.atlas.capacity,
        freeSlots: imagery.atlas.freeSlots,
        estimatedGpuBytes: imagery.atlas.estimatedGpuBytes,
      } : null,
    } : null,
    renderer: {
      backend: runtime.renderer.mode,
      requested: runtime.renderer.requested ?? null,
      fallbackReason: runtime.renderer.fallbackReason ?? null,
      fps: finite(fps),
      rendering: runtime.isRendering?.() ?? null,
      streaming: runtime.isStreamingTiles?.() ?? null,
    },
    lastError: typeof status.lastError === "string" ? status.lastError : null,
  };
}

function clampEdge(value: unknown): number {
  const edge = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 960;
  return Math.min(1280, Math.max(64, edge));
}

async function shootWithBabylon(runtime: AgentRuntime, maxEdge: number): Promise<MapFrame> {
  const canvas = runtime.engine.getRenderingCanvas?.() ?? null;
  const camera = (runtime.scene?.activeCamera ?? runtime.geospatialCamera) as Camera | null | undefined;
  if (!canvas || !camera || canvas.width < 1 || canvas.height < 1) throw new Error("The map canvas is not available.");
  const scale = Math.min(1, maxEdge / Math.max(canvas.width, canvas.height));
  const width = Math.max(1, Math.round(canvas.width * scale));
  const height = Math.max(1, Math.round(canvas.height * scale));
  // Import screenshotTools directly so Vite tree-shaking keeps the implementation instead of Tools' throw stub.
  const { CreateScreenshotUsingRenderTargetAsync } = await import("@babylonjs/core/Misc/screenshotTools.js");
  // Wake the demand-driven render loop once so onEndFrameObservable fires when the tab is idle.
  const wakeTimer = setTimeout(() => { runtime.requestRender?.(); }, 50);
  try {
    const pending = CreateScreenshotUsingRenderTargetAsync(
      runtime.engine as AbstractEngine, camera, { width, height }, "image/jpeg", 1, false, undefined, false, false, false, 0.7,
    );
    runtime.requestRender?.();
    const dataUrl = await pending;
    return { mime: "image/jpeg", width, height, dataUrl };
  } finally {
    clearTimeout(wakeTimer);
  }
}

function captureDisplayedFrame(app: ExposedAgentApp, maxEdge: number): MapFrame {
  const cached = app.lastFrame?.capture(maxEdge)
    ?? readDisplayedCanvasFrame(app.runtime.engine.getRenderingCanvas?.() ?? null, maxEdge);
  if (!cached) {
    throw new Error("No displayed frame is available without re-rendering. Move the view or pass --rerender (rerender: true) to render one.");
  }
  return cached;
}

function viewNumber(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number from ${min} to ${max}.`);
  }
  return value;
}

function requireRecorder(app: ExposedAgentApp): AgentRecorderPort {
  if (!app.recorder) {
    throw new Error("Camera recorder is not available in this tab.");
  }
  return app.recorder;
}

async function dispatch(app: ExposedAgentApp, method: string, params: Record<string, unknown>): Promise<unknown> {
  const { settings, runtime, diagnostics } = app;
  const secretList = secretsOf(settings);
  if (method === "settings") return redactBridgeData(settingsResult(settings, params), secretList);
  if (method === "state") return redactBridgeData(stateResult(app), secretList);
  if (method === "diagnostics") {
    const text = await diagnostics.report({ allSettings: params.allSettings === true });
    return { text: redactIssueReport(text, secretList) };
  }
  if (method === "logs") {
    const level = params.level === "warning" || params.level === "error" ? params.level : "all";
    const limit = typeof params.limit === "number" && Number.isFinite(params.limit) ? Math.min(200, Math.max(1, Math.round(params.limit))) : 80;
    const trail = level === "all" ? diagnostics.trail.steps().slice(-limit).map(step => ({
      ms: step.ms, text: redactIssueReport(step.text, secretList), ...(step.count ? { count: step.count } : {}),
    })) : [];
    const consoleEvents = consoleLines.filter(line => level === "all" || line.level === level || (level === "warning" && line.level === "error")).slice(-limit)
      .map(line => ({ ...line, text: redactIssueReport(line.text, secretList) }));
    return { trail, console: consoleEvents };
  }
  if (method === "set-setting") {
    const id = settingId(params.id);
    if (!settings.has(id)) throw new Error(`No setting ${id}.`);
    if (settings.spec(id)?.sensitive || isSensitiveSettingId(id)) throw new Error("That setting is sensitive and cannot be read or changed through the agent bridge.");
    const value = parameterValue(params.value);
    if (value === null) throw new Error("The value must be a string, number, boolean, or range.");
    const set = settings.set(id, value);
    if (!set.ok) throw new Error(redactIssueReport(set.reason, secretList));
    return { id, provenance: settings.inspect(id).provenance };
  }
  if (method === "set-view") {
    const partial: Partial<{ latDeg: number; lonDeg: number; zoomMeters: number; headingDeg: number; pitchDeg: number }> = {};
    if ("latDeg" in params) partial.latDeg = viewNumber(params.latDeg, "latDeg", -90, 90);
    if ("lonDeg" in params) partial.lonDeg = viewNumber(params.lonDeg, "lonDeg", -180, 180);
    if ("zoomMeters" in params) partial.zoomMeters = viewNumber(params.zoomMeters, "zoomMeters", 0, 80_000_000);
    if ("headingDeg" in params) partial.headingDeg = viewNumber(params.headingDeg, "headingDeg", -360, 360);
    if ("pitchDeg" in params) partial.pitchDeg = viewNumber(params.pitchDeg, "pitchDeg", -90, 90);
    if (partial.zoomMeters !== undefined && partial.zoomMeters <= 0) throw new Error("zoomMeters must be greater than 0.");
    if (Object.keys(partial).length === 0) throw new Error("Name a camera field to move.");
    runtime.setViewState(partial);
    runtime.requestRender?.();
    return redactBridgeData({ camera: runtime.getViewState() }, secretList);
  }
  if (method === "screenshot") {
    const maxEdge = clampEdge(params.maxEdge);
    const rerender = params.rerender === true;
    const frame = typeof runtime.captureFrame === "function"
      ? await runtime.captureFrame(maxEdge, { rerender })
      : rerender
        ? await shootWithBabylon(runtime, maxEdge)
        : captureDisplayedFrame(app, maxEdge);
    if (!frame.dataUrl.startsWith("data:image/jpeg")) throw new Error("The map frame was not a JPEG.");
    return { mime: "image/jpeg" as const, width: frame.width, height: frame.height, dataUrl: frame.dataUrl };
  }
  if (method === "record-status") {
    return redactBridgeData(await requireRecorder(app).status(), secretList);
  }
  if (method === "record-load") {
    if (params.track === undefined) throw new Error("record-load requires a track payload.");
    const result = await requireRecorder(app).load(params.track, {
      ...(typeof params.restoreSkyTime === "boolean" ? { restoreSkyTime: params.restoreSkyTime } : {}),
      ...(typeof params.applySettingsSnapshot === "boolean" ? { applySettingsSnapshot: params.applySettingsSnapshot } : {}),
    });
    return redactBridgeData(result, secretList);
  }
  if (method === "record-play") {
    const opts: Record<string, unknown> = {};
    if (params.mode === "realtime" || params.mode === "fixed-dt") opts.mode = params.mode;
    if (typeof params.speed === "number" && Number.isFinite(params.speed)) opts.speed = params.speed;
    if (typeof params.loop === "boolean") opts.loop = params.loop;
    if (typeof params.fixedDtMs === "number" && Number.isFinite(params.fixedDtMs)) opts.fixedDtMs = params.fixedDtMs;
    if (typeof params.waitForTiles === "boolean") opts.waitForTiles = params.waitForTiles;
    if (typeof params.restoreSkyTime === "boolean") opts.restoreSkyTime = params.restoreSkyTime;
    if (typeof params.applySettingsSnapshot === "boolean") opts.applySettingsSnapshot = params.applySettingsSnapshot;
    if (typeof params.captureDuringPlayback === "boolean") opts.captureDuringPlayback = params.captureDuringPlayback;
    if (typeof params.startTimeMs === "number" && Number.isFinite(params.startTimeMs)) opts.startTimeMs = params.startTimeMs;
    const result = await requireRecorder(app).play(opts);
    return redactBridgeData(result, secretList);
  }
  if (method === "record-step") {
    const opts: { sampleIndex?: number; timeMs?: number; delta?: number } = {};
    if (typeof params.sampleIndex === "number" && Number.isFinite(params.sampleIndex)) opts.sampleIndex = params.sampleIndex;
    if (typeof params.timeMs === "number" && Number.isFinite(params.timeMs)) opts.timeMs = params.timeMs;
    if (typeof params.delta === "number" && Number.isFinite(params.delta)) opts.delta = params.delta;
    const result = await requireRecorder(app).step(opts);
    return redactBridgeData(result, secretList);
  }
  if (method === "record-stop") {
    return redactBridgeData(await requireRecorder(app).stop(), secretList);
  }
  throw new Error(`Unknown agent method ${method}.`);
}

/** One RPC from a dev bridge or an approved remote agent. Throws a redacted error message. */
export async function handleAgentCall(method: string, params: unknown, explicitApp?: ExposedAgentApp | null): Promise<unknown> {
  ensureConsoleTap();
  const app = explicitApp ?? exposedAgentApp();
  if (!app) throw new Error("The globe is still starting in this tab.");
  try {
    return await dispatch(app, method, objectOf(params));
  } catch (error) {
    const message = error instanceof Error
      ? (error.message || "The tab could not answer.")
      : typeof error === "string" && error.trim()
        ? error
        : "The tab could not answer.";
    throw new Error(redactIssueReport(message, secretsOf(app.settings)).slice(0, 400));
  }
}
