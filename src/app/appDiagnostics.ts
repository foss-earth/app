/** Earth identity and feature observations supplied to the public UI diagnostics owner. */
import { effectiveReportSettings, createDiagnostics, redactIssueReport, reportPage, reportSecrets, type PreviousVisit, type SessionTrail, type TrailEnvironment } from "@g-ai/tabs-ui/diagnostics";
import { startBrowserStartupCheckpoint, browserTrailEnvironment, readBrowserReportDetails, type GameLog } from "@g-ai/tabs-ui/browser";
import type { RendererSelection } from "@foss-earth/renderer";
import { observeRendererHealth, type RendererHealthSource } from "@foss-earth/renderer/browser";
import type { SceneControllerState } from "@foss-earth/scenes/browser";
import type { RetiredMapSource } from "@foss-earth/engine";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { readBuiltFrom, type BuiltFromPart } from "./builtFrom";
import { describeAppIdentity, describeAppIdentityBriefly, type AppIdentity } from "./appIdentity";
import { startupFailure } from "./startupFailure";
export { TRAIL_KEPT, TRAIL_STEPS, effectiveReportSettings, settingsNotAtDefaults } from "@g-ai/tabs-ui/diagnostics";

export { reportSecrets } from "@g-ai/tabs-ui/diagnostics";

function buildParts(): string[] {
  let built = typeof document === "undefined" ? null : readBuiltFrom(document);
  // A report may recover plain text credit from a partially damaged page.
  // About presentation and artifact admission retain their strict validator.
  if (!built && typeof document !== "undefined") {
    try {
      const value = JSON.parse(document.getElementById("foss-earth-built-from")?.textContent ?? "null");
      if (value && typeof value.built === "string" && value.app && typeof value.app.name === "string") built = value;
    } catch { /* Missing or incomplete page metadata adds no report lines. */ }
  }
  if (!built) return [];
  const lines: string[] = [];
  const visit = (part: BuiltFromPart, indent = "", depth = 0): void => {
    if (!part || typeof part !== "object" || typeof part.name !== "string" || depth > 30) return;
    lines.push(`${indent}${part.name} ${part.version ?? "version unknown"}${part.commit ? `; commit ${part.commit}` : ""}${part.dirty ? "; uncommitted changes" : ""}${part.unpushed ? "; unpushed" : ""}${part.repository ? `; ${part.repository}` : ""}`);
    for (const child of Array.isArray(part.parts) ? part.parts : []) visit(child, `${indent}  `, depth + 1);
  };
  visit(built.app);
  return ["Build components:", ...lines];
}

export interface AppDiagnosticsOptions {
  /** The app's log. The diagnostics' own `log` prints to it and records each line. */
  log: GameLog;
  settings: SettingsRegistry;
  identity: AppIdentity;
  /** For tests: the browser as the trail uses it. */
  trailEnvironment?: TrailEnvironment;
  /** For tests: where errors, the console, visibility and leaving are heard. */
  page?: Pick<Window, "addEventListener" | "removeEventListener">;
  console?: Pick<Console, "warn" | "error">;
}

/** What of the renderer the diagnostics read; BabylonRuntime gives it. */
export interface DiagnosedRuntime {
  renderer: Pick<RendererSelection, "requested" | "mode" | "fallbackReason"> & { engine: RendererHealthSource["engine"] & {
    getInfo?(): { vendor: string; renderer: string; version: string };
    getCaps?(): {
      maxTextureSize?: number; maxRenderTextureSize?: number; maxTexturesImageUnits?: number;
      maxMSAASamples?: number; uintIndices?: boolean; textureFloatRender?: boolean;
      textureHalfFloatRender?: boolean; highPrecisionShaderSupported?: boolean;
    };
  } };
  onDeviceLost(listener: () => void): () => void;
  onDeviceRestored(listener: () => void): () => void;
  scene?: RendererHealthSource["scene"];
  isRendering?(): boolean;
  status?: { retiredSource?: RetiredMapSource | null };
  subscribeStatus?(listener: (status: { retiredSource?: RetiredMapSource | null }) => void): () => void;
}

export interface AppDiagnostics {
  /** Prints to the app's log, and adds each line to the trail. */
  log: GameLog;
  trail: SessionTrail;
  /** Rendering failures caught by the scheduler never reach window.onerror. */
  frameFailed(error: unknown): void;
  attachRuntime(runtime: DiagnosedRuntime): void;
  /** Call with each state of the scene controller. */
  sceneChanged(state: SceneControllerState): void;
  /** More lines for the report, such as what of the app is kept on the device. */
  addState(read: () => Promise<string | null> | string | null): void;
  checkpoint(name: string, text: string, urgent?: boolean, outcome?: "loading" | "ready" | "failed"): void;
  report(options?: { allSettings?: boolean }): Promise<string>;
  previous(): Promise<PreviousVisit | null>;
  destroy(): void;
}

export function startAppDiagnostics(options: AppDiagnosticsOptions): AppDiagnostics {
  const { settings, identity } = options;
  const page = options.page ?? window;
  let runtime: DiagnosedRuntime | null = null, lost = 0;
  let scene: SceneControllerState | null = null, sceneKey = "", inside: string | null = null;
  let disposed = false;
  let lastFrameError: string | undefined;
  let health: ReturnType<typeof observeRendererHealth> | undefined;
  let unsubscribeStatus: (() => void) | undefined;
  const retiredSources = new Map<string, RetiredMapSource>();
  const driverOf = (): string | null => {
    try { const info = runtime?.renderer.engine.getInfo?.(); return info ? [info.vendor, info.renderer, info.version].filter(Boolean).join(", ") || null : null; }
    catch { return null; }
  };
  const capture = startBrowserStartupCheckpoint(settings);
  capture.section("environment.txt", JSON.stringify({ identity, browser: navigator.userAgent,
    viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
    environment: readBrowserReportDetails(), components: buildParts() }, null, 2), true);
  capture.section("settings.txt", JSON.stringify(effectiveReportSettings(settings), null, 2), true);
  const diagnostics = createDiagnostics({ settings, log: options.log, checkpoint: capture.section,
    trailIdentity: () => `${describeAppIdentity(identity)}, renderer ${runtime?.renderer.mode ?? "not started"}.`,
    trailEnvironment: options.trailEnvironment ?? browserTrailEnvironment(), page, console: options.console ?? console,
    parts() {
      const context = settings.getDeviceContext(), status = scene?.status ?? null;
      const state = [status
        ? `Scene: ${status.sceneId}, revision ${status.revision}, ${status.entries.length} 360 images, ${status.phase}${status.active ? `, inside ${status.active}` : ""}; ${status.warnings.length} warnings${status.lastError ? `; last error: ${status.lastError}` : ""}`
        : scene?.loading ? `Scene: loading ${reportPage(scene.loading)}`
          : scene?.errors.length ? `Scene: not loaded, ${scene.errors.length} problems; the first: ${scene.errors[0].path}: ${scene.errors[0].message}` : "Scene: none"];
      let capabilities: string[] = [];
      try { const caps = runtime?.renderer.engine.getCaps?.();
        if (caps) capabilities = Object.entries(caps)
          .filter(([key, value]) => ["maxTextureSize", "maxRenderTextureSize", "maxTexturesImageUnits", "maxMSAASamples", "uintIndices", "textureFloatRender", "textureHalfFloatRender", "highPrecisionShaderSupported"].includes(key) && (typeof value === "number" || typeof value === "boolean"))
          .map(([key, value]) => `Graphics capability ${key}: ${value}`);
      } catch { /* A lost device must still be reportable. */ }
      return { at: new Date(), appName: document.title || "FOSS Earth", page: reportPage(location.href),
        build: identity.build, source: identity.source, fossEarth: identity.fossEarth, bundle: identity.bundle,
        userAgent: navigator.userAgent,
        screen: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio, touch: context.touch },
        device: { cores: context.hardwareConcurrency, memoryGiB: context.deviceMemoryGiB }, environment: readBrowserReportDetails(),
        renderer: { asked: runtime?.renderer.requested ?? "not started", mode: runtime?.renderer.mode ?? "not started", driver: driverOf(),
          maxTextureSize: context.maxTextureSize, fallbackReason: runtime?.renderer.fallbackReason ?? null, lost, capabilities },
        state: [...state, ...buildParts()],
      };
    },
  });
  const { trail, log } = diagnostics;
  diagnostics.addState(() => `Startup checkpoint storage: ${capture.status()}`);
  diagnostics.addState(() => health ? `Render health: ${JSON.stringify(health.snapshot())}` : null);
  // Its own report file: counts, then each failed shader's compiler messages, users and source.
  diagnostics.addState(() => health ? health.shaderReport() : null);
  diagnostics.addState(() => {
    if (retiredSources.size === 0) return null;
    const secrets = reportSecrets(settings);
    const items = [...retiredSources.values()].map(entry => (
      `${entry.kind} ${entry.sourceLabel} (${entry.sourceId} v${entry.sourceVersion}) on ${entry.host}: ${entry.observedReason} at ${entry.detectedAt} (sentinel: ${redactIssueReport(entry.sentinelUrl, secrets)}; replacement: ${entry.replacementId ?? "none"})`
    ));
    return `Retired map sources: ${items.join(" | ")}`;
  });
  trail.step(`Opened ${reportPage(typeof location === "undefined" ? "" : location.href)}`);
  log.print({ text: `${describeAppIdentityBriefly(identity)}.` });
  const onVisibility = () => { const hidden = document.hidden;
    trail.step(hidden ? "The page was hidden" : "The page was shown again"); trail.setHidden(hidden); };
  const onPageHide = () => trail.setClosed(true);
  const onPageShow = (event: Event) => { if ((event as PageTransitionEvent).persisted) trail.setClosed(false); };
  document.addEventListener("visibilitychange", onVisibility);
  page.addEventListener("pagehide", onPageHide); page.addEventListener("pageshow", onPageShow);
  return {
    log, trail,
    frameFailed(error) {
      (options.console ?? console).error("Earth frame failed", error);
      if (disposed) return;
      const detail = redactIssueReport(startupFailure(error), reportSecrets(settings));
      if (detail === lastFrameError) return;
      lastFrameError = detail;
      log.print({ tone: "error", text: `Earth could not draw a frame. ${detail}` });
    },
    checkpoint(name, text, urgent, outcome) { capture.section(name, text, urgent); if (outcome) capture.flush(outcome); },
    attachRuntime(next) {
      if (disposed) throw new Error("Diagnostics is disposed.");
      health?.dispose();
      unsubscribeStatus?.();
      unsubscribeStatus = undefined;
      runtime = next;
      const observeRetired = (retired: RetiredMapSource | null | undefined): void => {
        if (!retired) return;
        const key = `${retired.kind}:${retired.sourceId}@${retired.sourceVersion}`;
        const existing = retiredSources.get(key);
        if (existing && existing.detectedAt === retired.detectedAt && existing.observedReason === retired.observedReason) return;
        retiredSources.set(key, retired);
        const secrets = reportSecrets(settings);
        const summary = redactIssueReport(
          `Retired ${retired.kind} source ${retired.sourceLabel} (${retired.sourceId} v${retired.sourceVersion}): ${retired.observedReason} on ${retired.host} at ${retired.detectedAt}`,
          secrets,
        );
        trail.step(summary);
        capture.section("retired-map-source.txt", redactIssueReport(JSON.stringify([...retiredSources.values()], null, 2), secrets), true);
      };
      observeRetired(next.status?.retiredSource);
      if (typeof next.subscribeStatus === "function") {
        unsubscribeStatus = next.subscribeStatus(status => observeRetired(status.retiredSource));
      }
      health = observeRendererHealth({ engine: next.renderer.engine, scene: next.scene,
        isRendering: next.isRendering ? () => next.isRendering!() : undefined }, {
        now: () => performance.now(),
        onError: message => {
          // Keep the complete native cause in the persistent trail too. Each
          // chunk fits its 300-character line limit; bound this to 8,192 characters.
          capture.section("gpu-error.txt", message, true);
          const redacted = redactIssueReport(message, reportSecrets(settings));
          log.print({ tone: "error", text: `GPU error. ${redacted.slice(0, 300)}` });
          const text = redacted.slice(0, 8192);
          const chunks = text.match(/[\s\S]{1,240}/g) ?? [];
          chunks.forEach((chunk, index) => trail.step(`GPU error ${index + 1}/${chunks.length}: ${chunk}`));
          if (redacted.length > text.length) trail.step("GPU error shortened in activity; full message is in Render health.");
        },
        // The compiler's own message for a shader that failed, kept like a GPU error so it survives a reload.
        onShaderFailure: summary => {
          const redacted = redactIssueReport(summary, reportSecrets(settings));
          log.print({ tone: "error", text: redacted.slice(0, 300) });
          capture.section("gpu-shader.txt", redacted, true);
          const chunks = redacted.slice(0, 4096).match(/[\s\S]{1,240}/g) ?? [];
          chunks.forEach((chunk, index) => trail.step(`Shader failure ${index + 1}/${chunks.length}: ${chunk}`));
          if (redacted.length > 4096) trail.step("Shader failure shortened in activity; the full text is in Shader compilation.");
        },
      });
      capture.section("renderer.txt", JSON.stringify({ requested: next.renderer.requested, active: next.renderer.mode, driver: driverOf() }), true);
      diagnostics.attachRuntime({
        describe: () => `Renderer ${next.renderer.mode} (asked for ${next.renderer.requested})${next.renderer.fallbackReason ? `; fell back: ${next.renderer.fallbackReason}` : ""}; ${driverOf() ?? "GPU not named"}`,
        onDeviceLost: listener => next.onDeviceLost(() => { lost++; listener(); }), onDeviceRestored: listener => next.onDeviceRestored(listener),
      });
    },
    sceneChanged(state) {
      scene = state;
      const status = state.status, key = status ? `${status.sceneId} ${status.revision}` : "", steps: string[] = [];
      if (key !== sceneKey) { sceneKey = key; inside = null;
        if (status) steps.push(`Scene ${status.sceneId}, revision ${status.revision}: ${status.entries.length} 360 images`); }
      const active = status?.active ?? null;
      if (active !== inside) { inside = active; steps.push(active ? `Inside the 360 image ${active}` : "Back on the map"); }
      diagnostics.observeState(status ? `scene ${status.sceneId}, revision ${status.revision}, ${active ? `inside the 360 image ${active}` : "on the map"}` : "", steps);
    },
    addState: diagnostics.addState, report: diagnostics.report, previous: diagnostics.previous,
    destroy() {
      if (disposed) return; disposed = true;
      const failures: unknown[] = [];
      for (const stop of [() => capture.destroy(), () => document.removeEventListener("visibilitychange", onVisibility),
        () => health?.dispose(),
        () => { unsubscribeStatus?.(); unsubscribeStatus = undefined; },
        () => page.removeEventListener("pagehide", onPageHide), () => page.removeEventListener("pageshow", onPageShow), () => diagnostics.destroy()]) {
        try { stop(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "Earth diagnostics cleanup failed.");
    },
  };
}
