/** Earth projects saved host policies into borrowed owner services. */
import { MIB } from "@foss-earth/images";
import type { TerrainPreparationPolicy } from "@foss-earth/engine";
import { createGlobeRuntimeBudgets, wasmCorePlan, terrainDecoderTier } from "@foss-earth/engine/settings";
import { createSkyWorkerEvaluator } from "@foss-earth/sky";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { EarthBrowserRuntimeOptions } from "./browserRuntime";
import { startSkySharedHelpers } from "./skySharedHelpers";
import { skyWorkerName } from "./skyWorkerConfig";
import { terrainMeshWorkerName } from "./terrainMeshWorkerConfig";
import { TERRAIN_SHARED_HEIGHTS_PARAMETER } from "./terrainWasmWorkerConfig";
import { createComputeAdmission } from "@foss-earth/engine/browser";
import { workerComputePort } from "./computeWorker";
export {
  EARTH_BROWSER_POLICY_PARAMETERS,
  TERRAIN_DECODE_WORKERS_PARAMETER,
  TERRAIN_LOADER_MEMORY_PARAMETERS,
  TERRAIN_SHARED_HEIGHTS_PARAMETER,
  terrainDecodeWorkersDefault,
} from "../settings/browserPolicyParameters";

export function createEarthBrowserPolicy(settings: SettingsRegistry): Pick<EarthBrowserRuntimeOptions,
  "imageSessionLimits" | "imageTransferLimits" | "imageUploadLimits" | "resourceParameterIds" |
  "terrainLoaderLimits" | "terrainPreparation" | "readinessPolicy" | "describeMapTransfer" |
  "mapPriority" | "createWorker" | "createTerrainWorker" | "terrainDecodeWorkers" | "createTerrainMeshWorker" | "terrainMeshWorkers" | "createTerrainHeightWorker" | "createGoogleWorker" | "createGroundWorker" | "createVectorDecodeWorker" | "vectorDecodeWorkers" | "createCoastlineWorker" | "createSkyEvaluator" | "wasmPlans" | "computeScheduling" | "onFrameError"> {
  const n = (id: string) => settings.get<number>(id);
  const p = (suffix: string) => n(`scene.panorama.${suffix}`);
  const count = (suffix: string) => Math.max(1, Math.round(p(suffix)));
  const budgets = createGlobeRuntimeBudgets(settings);
  // Read once: WASM execution applies from the next reload.
  const wasmPlans = { raster: wasmCorePlan(settings, "raster"), sky: wasmCorePlan(settings, "sky"), terrain: wasmCorePlan(settings, "terrain"),
    imagery: wasmCorePlan(settings, "imagery"), google: wasmCorePlan(settings, "google"), ground: wasmCorePlan(settings, "ground") };
  const wasmTier = terrainDecoderTier(wasmPlans.raster);
  // Read once: decode workers are told at startup. Each still checks its realm can share.
  // Only mesh workers read whole grids; for targets on the page a transfer already costs nothing.
  const sharedHeights = settings.get<boolean>(TERRAIN_SHARED_HEIGHTS_PARAMETER.id) === true && wasmPlans.terrain.placement === "worker";
  let nextTerrainWorker = 0;
  let nextTerrainMeshWorker = 0;
  const workerLimit = Math.max(1, Math.round(n("wasm.workers")));
  const fixed = settings.get("wasm.compute") === "fixed";
  const requestedComputeLanes = n("wasm.computeLanes");
  const compute = fixed ? createComputeAdmission({ limit: Math.min(workerLimit, requestedComputeLanes), now: () => performance.now(), agingMs: n("wasm.computeAging"), observe: settings.get("wasm.computeObserve") === true }) : null;
  const initialization = fixed ? createComputeAdmission({ limit: Math.min(workerLimit, n("wasm.computeInitialization")), now: () => performance.now() }) : null;
  const activeWorkers = new Set<Worker>();
  const activeDecoders = new Set<Worker>();
  const reserved = 1 + Number(wasmPlans.sky.placement === "worker") + Number(wasmPlans.imagery.placement === "worker")
    + Number(wasmPlans.google.placement === "worker") + Number(wasmPlans.ground.placement === "worker")
    + (wasmPlans.terrain.placement === "worker" ? wasmPlans.terrain.parallelism === "serial" ? 1 : 2 : 0)
    // A threaded sky's helpers are workers from the same budget; a page that
    // cannot share memory starts none, so it keeps their slots for decoding.
    + (wasmPlans.sky.sharedMemory && globalThis.crossOriginIsolated === true ? wasmPlans.sky.threads - 1 : 0);
  // A pool that is refused a worker decodes every later tile on the page, so
  // the decode pool never asks for more workers than the budget leaves it.
  const decoderSlots = Math.max(0, workerLimit - reserved);
  const budgeted = (factory: () => Worker, decoder = false, component = "atlas"): Worker | null => {
    if (typeof Worker === "undefined" || activeWorkers.size >= workerLimit) return null;
    // Reserve dedicated-core slots before the decode pool fills, so a forced
    // WASM core can start when its first batch arrives later in startup.
    if (decoder && activeDecoders.size >= decoderSlots) return null;
    const worker = factory(), terminate = worker.terminate.bind(worker);
    const admission = compute && initialization ? workerComputePort(worker, compute.port(component, component === "height-cache" ? -1 : 0), initialization.port("initialization")) : null;
    if (admission) Object.defineProperty(worker, "compute", { value: admission.port });
    activeWorkers.add(worker);
    if (decoder) activeDecoders.add(worker);
    worker.terminate = () => { activeWorkers.delete(worker); activeDecoders.delete(worker); try { terminate(); } finally { admission?.retire(); } };
    return worker;
  };
  const altitude: TerrainPreparationPolicy["fallback"] = (request, groundHeightMeters) => ({
    groundHeightMeters,
    altitudeMeters: Math.max(request.altitudeMeters ?? -Infinity,
      groundHeightMeters + (request.altitudeAboveGroundMeters ?? (request.altitudeMeters === undefined ? n("map.preparation.defaultHeight") : 0)),
      groundHeightMeters + (request.clearanceMeters ?? n("map.preparation.defaultClearance"))),
  });
  // Coarser elevation keeps every terrain tile that many levels from its own
  // elevation, so a destination asks for that many levels less.
  const requiredQuality = () => n("map.preparation.minimumQuality") - Math.max(0, Math.round(n("map.terrain.coarserElevation")) || 0);
  const terrainPreparation: TerrainPreparationPolicy = {
    ...budgets,
    fallback: altitude,
    requiredRasterQuality: requiredQuality,
    evaluate(request, samples, google, settled) {
      const isReady = (hit: typeof samples[number]) => !!hit && Number.isFinite(hit.heightMeters) && (google ? settled : hit.quality >= requiredQuality());
      const center = samples[0] ?? null;
      const centerReady = isReady(center);
      const centerHeight = centerReady ? altitude(request, center!.heightMeters).altitudeMeters : null;
      const local = !centerReady || centerHeight === null || centerHeight - center!.heightMeters < n("map.preparation.localCoverageBelow");
      const required = local ? samples : samples.slice(0, 1);
      const readySamples = required.filter(isReady).length;
      const present = required.filter(Boolean).length;
      const ready = required.length > 0 && readySamples === required.length;
      const progress = { phase: ready ? "checking" as const : present ? "refining" as const : "loading" as const,
        readySamples, totalSamples: required.length,
        progress: required.length ? (present * 0.2 + readySamples * 0.75) / required.length : 0,
        message: ready ? "Checking terrain clearance…" : present ? "Waiting for displayed destination terrain." : "Waiting for terrain coverage.",
      };
      if (!ready) return { progress, result: null };
      const result = altitude(request, center!.heightMeters);
      if (request.clearanceMeters !== 0) result.altitudeMeters = Math.max(result.altitudeMeters,
        Math.max(...required.map(hit => hit!.heightMeters)) + (request.clearanceMeters ?? n("map.preparation.defaultClearance")));
      return { progress, result };
    },
  };
  return {
    imageSessionLimits: () => ({ pools: { sourceGpu: p("sourceGpuMiB") * MIB,
      overlap: p("overlapMiB") * MIB, decoded: p("decodedMiB") * MIB,
      encoded: p("encodedMiB") * MIB, uploadOutstanding: p("uploadOutstandingMiB") * MIB },
      requests: count("requests"), decodes: count("decodes") }),
    imageTransferLimits: () => ({ responseBytes: p("responseMiB") * MIB, timeoutMs: p("requestTimeout") * 1000 }),
    imageUploadLimits: () => ({ bytesPerFrame: p("uploadMiBPerFrame") * MIB, outstandingBytes: p("uploadOutstandingMiB") * MIB }),
    resourceParameterIds: ["sourceGpuMiB", "overlapMiB", "decodedMiB", "encodedMiB", "uploadOutstandingMiB", "requests", "decodes", "responseMiB", "requestTimeout", "uploadMiBPerFrame"].map(s => `scene.panorama.${s}`),
    terrainLoaderLimits: () => ({ maxConcurrent: n("map.loader.requests"), cacheEntries: n("map.loader.cacheEntries"), timeoutMs: n("map.loader.timeout"),
      neighborBandLevels: n("map.loader.neighborBandLevels"), cacheBytes: n("map.loader.cacheMiB") * MIB, encodedBytes: n("map.loader.encodedMiB") * MIB,
      reuseEntries: n("map.loader.reuseEntries") }),
    terrainPreparation,
    readinessPolicy: { get firstCheckIntervalMs() { return n("renderer.readiness.firstCheck"); },
      get maxCheckIntervalMs() { return Math.max(n("renderer.readiness.firstCheck"), n("renderer.readiness.maximumCheck")); },
      get backoffFactor() { return n("renderer.readiness.backoff"); } },
    // Compressed response size is unknown. Common transport reserves each chunk before allocation.
    describeMapTransfer: () => ({ declaredBytes: 0 }), mapPriority: () => 0,
    createWorker: () => budgeted(() => new Worker(new URL("./atlasImagery.worker.ts", import.meta.url), { type: "module" })),
    createTerrainWorker: () => budgeted(() => new Worker(new URL("./terrainDecode.worker.ts", import.meta.url), {
      type: "module", name: JSON.stringify({ kind: "earth-terrain", id: `terrain-${++nextTerrainWorker}`, wasmTier, sharedHeights }),
    }), true, "raster"),
    terrainDecodeWorkers: () => Math.min(decoderSlots, wasmPlans.raster.parallelism === "serial" ? Math.min(1, n("map.loader.decodeWorkers")) : n("map.loader.decodeWorkers")),
    createTerrainMeshWorker: () => wasmPlans.terrain.placement === "original" ? null : budgeted(() => new Worker(new URL("./terrainMesh.worker.ts", import.meta.url), {
      type: "module", name: terrainMeshWorkerName(wasmPlans.terrain.kernel, `terrain-mesh-${++nextTerrainMeshWorker}`),
    }), false, "terrain"),
    terrainMeshWorkers: () => Math.min(wasmPlans.terrain.parallelism === "serial" ? 1 : 2, n("map.loader.decodeWorkers")),
    createTerrainHeightWorker: () => wasmPlans.imagery.placement === "original" ? null
      : budgeted(() => new Worker(new URL("./terrainHeights.worker.ts", import.meta.url), { type: "module", name: wasmPlans.imagery.kernel }), false, "height-cache"),
    createGoogleWorker: () => wasmPlans.google.placement === "original" ? null
      : budgeted(() => new Worker(new URL("./googlePreparation.worker.ts", import.meta.url), { type: "module", name: wasmPlans.google.kernel }), false, "google"),
    createGroundWorker: () => wasmPlans.ground.placement === "original" ? null
      : budgeted(() => new Worker(new URL("./groundBvh.worker.ts", import.meta.url), { type: "module", name: wasmPlans.ground.kernel }), false, "ground"),
    createVectorDecodeWorker: () => budgeted(() => new Worker(new URL("./vectorDecode.worker.ts", import.meta.url), { type: "module", name: "earth-vector-decode" }), true, "vector"),
    vectorDecodeWorkers: () => Math.min(2, decoderSlots, Math.max(0, Math.floor(n("map.loader.decodeWorkers")))),
    // Created on the first coastline rebuild, so inland and orbital sessions never start it.
    createCoastlineWorker: () => budgeted(() => new Worker(new URL("./coastlineSdf.worker.ts", import.meta.url), { type: "module", name: "earth-coastline-sdf" }), false, "coastline"),
    // The original sky evaluates on the page; the A/B arms both evaluate in one sky worker.
    createSkyEvaluator: () => wasmPlans.sky.placement === "original" ? null : createSkyWorkerEvaluator({
      kernel: wasmPlans.sky.kernel,
      createWorker: () => budgeted(() => new Worker(new URL("./skyEvaluation.worker.ts", import.meta.url), {
        type: "module", name: skyWorkerName(wasmPlans.sky.kernel, wasmPlans.sky.threads),
      }), false, "sky"),
      createHelpers: wasmPlans.sky.sharedMemory ? () => startSkySharedHelpers(wasmPlans.sky.threads - 1,
        index => budgeted(() => new Worker(new URL("./skySharedHelper.worker.ts", import.meta.url), { type: "module", name: `earth-sky-helper-${index + 1}` }))) : undefined,
      now: () => performance.now(),
      timers: { set: (callback, delayMs) => setTimeout(callback, delayMs), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) },
    }),
    wasmPlans,
    computeScheduling: { snapshot: () => ({ requested: fixed ? "fixed" as const : "legacy" as const, requestedLanes: requestedComputeLanes,
      liveWorkers: activeWorkers.size, topology: { logicalConcurrency: settings.getDeviceContext().hardwareConcurrency, efficiencyCores: null, source: "browser-logical-only" as const },
      admission: compute?.snapshot() ?? null }), dispose() { compute?.dispose(); initialization?.dispose(); } },
    onFrameError: error => console.error("Earth frame failed", error),
  };
}
