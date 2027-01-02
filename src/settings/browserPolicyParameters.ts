/** Pure settings specs for Earth browser policies — zero engine/sky/worker runtime imports so pre-3D workspace stays lean. */
import { DEFAULT_TERRAIN_LOADER_LIMITS } from "@foss-earth/engine/settings";
import { defaultReadinessPolicy } from "@foss-earth/renderer/settings";
import type { DerivedDefault, DeviceContext, ParameterSpec } from "@g-ai/tabs-ui/settings";
import { TERRAIN_SHARED_HEIGHTS_PARAMETER } from "../app/terrainWasmWorkerConfig";

export { TERRAIN_SHARED_HEIGHTS_PARAMETER };

/**
 * One terrain decode worker per hardware thread but the page's own, 1–16, and
 * at most 2 where the browser reports 1 GiB of memory or less.
 */
export function terrainDecodeWorkersDefault(context: Pick<DeviceContext, "hardwareConcurrency" | "deviceMemoryGiB">): DerivedDefault<number> {
  const threads = context.hardwareConcurrency;
  if (!threads) return { value: 3, derivedFrom: "3, because this browser does not say how many hardware threads the device has" };
  const value = Math.max(1, Math.min(16, threads - 1));
  if (context.deviceMemoryGiB !== null && context.deviceMemoryGiB <= 1 && value > 2) {
    return { value: 2, derivedFrom: `2, because the browser reports ${context.deviceMemoryGiB} GiB of memory` };
  }
  return { value, derivedFrom: `one for each of the ${threads} hardware threads the browser reports but the page's own${threads - 1 > 16 ? ", limited to 16" : ""}` };
}

export const TERRAIN_DECODE_WORKERS_PARAMETER: ParameterSpec = {
  id: "map.loader.decodeWorkers", label: "Elevation decode workers",
  description: "How many background threads decode elevation tiles at once; 0 decodes them on the page's own thread. The heights are the same either way.",
  kind: "number", unit: "count", default: terrainDecodeWorkersDefault, bounds: () => ({ min: 0, max: 16 }), step: 1,
  defaultReason: "Each worker takes the next tile when it finishes the last, so faster and slower cores each do what they can, and the page keeps a thread for drawing and input.",
  home: { tab: "basemap", section: "loading", level: "all" }, appliesLive: true,
  source: "src/app/browserPolicy.ts",
};

/**
 * The elevation loader's memory (performance limits audit L6): a patch keeps
 * only the bands of its neighbours that it reads, the decoded cache is bounded
 * by bytes as well as tiles, and downloads are kept to be decoded again.
 */
export const TERRAIN_LOADER_MEMORY_PARAMETERS: readonly ParameterSpec[] = [
  {
    id: "map.loader.neighborBandLevels", label: "Elevation neighbour band levels",
    description: "Each elevation tile keeps, of each neighbour it reads at its edges, only a band along the shared edge, 1/2^n of a tile wide, and 2 × 2 pixels of each corner neighbour, instead of whole neighbours. 0 keeps whole neighbours. The heights and meshes are the same either way.",
    kind: "number", unit: "none", default: 4, bounds: () => ({ min: 0, max: 4 }), step: 1,
    defaultReason: "Bands 1/16 of a tile wide. On the default map's 40 s Minneapolis tour (WebGPU), the shown tiles and their neighbours held 98–109 MiB of heights instead of 233–251 MiB, a mesh job's patch shrank from 9.4 to 1.3 MB, and heights and meshes stayed bit for bit the same (audit L6, P-114).",
    home: { tab: "basemap", section: "loading", level: "all" }, appliesLive: true,
    source: "src/app/browserPolicy.ts",
  },
  {
    id: "map.loader.cacheMiB", label: "Elevation loader cache size",
    description: "The most memory the elevation loader's decoded tiles may use, as well as the count of tiles; the tiles used longest ago go first. Heights do not change; a tile that went is decoded again when asked for.",
    kind: "number", unit: "MiB", default: 64, bounds: () => ({ min: 1, max: 100000 }), step: 1,
    defaultReason: "With neighbour bands, the loader's own whole grids are most of the elevation memory left. On the same tour, 64 MiB with kept downloads held 154–212 MiB of heights instead of 255–308 MiB under the tile count alone, with no more downloads read (261 and 313 against 271 and 343) and 4–24% more decodes (audit L6, P-114).",
    home: { tab: "basemap", section: "loading", level: "all" }, appliesLive: true,
    source: "src/app/browserPolicy.ts",
  },
  {
    id: "map.loader.encodedMiB", label: "Kept elevation downloads",
    description: "The most memory kept of elevation tiles as they were downloaded, so a tile the cache let go is decoded again without being read from the map cache or the network; 0 keeps none.",
    kind: "number", unit: "MiB", default: 32, bounds: () => ({ min: 0, max: 100000 }), step: 1,
    defaultReason: "Keeps the downloads of tiles a 64 MiB cache lets go: on the same tour 22–111 decodes used a kept download instead of the map cache, and a 96 MiB cache without any read downloads 451 times instead of 336 (audit L6, P-114).",
    home: { tab: "basemap", section: "loading", level: "all" }, appliesLive: true,
    source: "src/app/browserPolicy.ts",
  },
  {
    id: "map.loader.reuseEntries", label: "Recently used elevation grids",
    description: "Check this many recent tiles for heights still held by the terrain before decoding them again. Only the tile IDs and weak references are kept. Zero disables the lookup.",
    kind: "number", unit: "count", default: 0, bounds: () => ({ min: 0, max: 100000 }), step: 1,
    defaultReason: "Opt in to compare decode savings against the cost of tracking recent grids on your device.",
    home: { tab: "basemap", section: "loading", level: "all" }, appliesLive: true,
    source: "src/app/browserPolicy.ts",
  },
];

/** Existing inherited defaults are explicit host policy, available in their existing tabs. The decode worker count follows the other elevation loader controls; shared heights belong to Component execution. */
export const EARTH_BROWSER_POLICY_PARAMETERS: readonly ParameterSpec[] = [
  ["scene.overview.minimumPreparationRadius", "Overview preparation minimum radius", 200, 1, 1000000, "m", "scenes", "motion"],
  ["scene.panorama.savedGroupsShown", "Saved image groups shown", 60, 0, 100000, "count", "scenes", "saved"],
  ["map.loader.requests", "Elevation loader requests", DEFAULT_TERRAIN_LOADER_LIMITS.maxConcurrent, 1, 64, "count", "basemap", "loading"],
  ["map.loader.cacheEntries", "Elevation loader cache entries", DEFAULT_TERRAIN_LOADER_LIMITS.cacheEntries, 1, 100000, "count", "basemap", "loading"],
  ["map.loader.timeout", "Elevation request timeout", DEFAULT_TERRAIN_LOADER_LIMITS.timeoutMs, 1, 600000, "ms", "basemap", "loading"],
  ["renderer.readiness.firstCheck", "First readiness check", defaultReadinessPolicy.firstCheckIntervalMs, 1, 60000, "ms", "renderer", "performance"],
  ["renderer.readiness.maximumCheck", "Maximum readiness check", defaultReadinessPolicy.maxCheckIntervalMs, 1, 60000, "ms", "renderer", "performance"],
  ["renderer.readiness.backoff", "Readiness backoff factor", defaultReadinessPolicy.backoffFactor, 1, 16, "none", "renderer", "performance"],
  ["map.preparation.minimumQuality", "Destination elevation quality", 10, 0, 30, "none", "basemap", "loading"],
  ["map.preparation.localCoverageBelow", "Local destination coverage below", 100, 0, 100000, "m", "basemap", "loading"],
  ["map.preparation.defaultHeight", "Default destination height", 1524, 0, 100000, "m", "basemap", "loading"],
  ["map.preparation.defaultClearance", "Default destination clearance", 1000, 0, 100000, "m", "basemap", "loading"],
].map(([id, label, value, min, max, unit, tab, section]): ParameterSpec => ({
  id: String(id), label: String(label), description: "Earth's explicit host policy for the supplied owner service.",
  kind: "number", unit: unit as "count" | "ms" | "none" | "m", default: Number(value),
  bounds: () => ({ min: Number(min), max: Number(max) }), ...(unit === "count" ? { step: 1 } : {}),
  defaultReason: "Retains the existing browser runtime's initial policy; no device recommendation is implied.",
  home: { tab: String(tab), section: String(section), level: "all" }, appliesLive: true,
  source: "src/app/browserPolicy.ts",
})).flatMap(spec => spec.id === "map.loader.timeout" ? [spec, TERRAIN_DECODE_WORKERS_PARAMETER]
  : spec.id === "map.loader.cacheEntries" ? [spec, ...TERRAIN_LOADER_MEMORY_PARAMETERS] : [spec]).concat(TERRAIN_SHARED_HEIGHTS_PARAMETER as ParameterSpec);
