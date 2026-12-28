import { FOSS_EARTH_MIGRATIONS, FOSS_EARTH_PARAMETERS, FOSS_EARTH_SECTION_TITLES, FOSS_EARTH_URL_NAMES, fossEarthUrlAliases, RENDERER_EXPERIMENT_IDS } from "./catalogue";
import { BUILT_IN_PRESETS } from "./presets";
import { DEV_CONTROLS_PARAMETERS, NAVIGATION_ANCHOR_PRESETS } from "@foss-earth/engine/settings";
import { wantsDev } from "@foss-earth/dev";
import { createBrowserSettingsRegistry, readDeviceContext } from "@g-ai/tabs-ui/browser";
import { linkParameterGroup, SETTINGS_STORAGE_KEY, URL_PARAMETER_PREFIX, type SettingsRegistry } from "@g-ai/tabs-ui/settings";
import { bindEarthSettingsUrl } from "../app/settingsUrlBinding";
import { noteVisitGoogleKey } from "../app/visitGoogleKey";

/** Where FOSS Earth's sources are browsable; hosts add their own prefix with `setSourceBase`. */
export const FOSS_EARTH_SOURCE_BASE = "https://github.com/foss-earth/app/blob/main/";

/** Parameters the address bar shows once chosen, so a link or a reload opens the same map. */
const LINKED_PARAMETER_IDS = ["map.source.basemap", "map.source.elevation"];

export interface AppSettingsConfig {
  /** Embedded host mode: do not read query parameters or write to browser history/URL. */
  embedded?: boolean;
  /** Whether to bind linked settings to `window.history.replaceState`. Defaults to `!embedded`. */
  bindUrl?: boolean;
  /** Whether to read settings/keys from `window.location.search`. Defaults to `!embedded`. */
  readUrl?: boolean;
}

let app: SettingsRegistry | null = null;
let stops: (() => void)[] = [];
let urlBindingStop: (() => void) | null = null;
let config: { bindUrl: boolean; readUrl: boolean } = { bindUrl: true, readUrl: true };

/**
 * Configures URL reading and history binding for the shared settings registry.
 * Calling with `{ embedded: true }` before `getAppSettings()` prevents URL key/parameter
 * parsing and `history.replaceState`; calling after initialization immediately detaches
 * the URL/history binding while preserving the existing registry instance.
 */
export function configureAppSettings(options: AppSettingsConfig): void {
  const bindUrl = options.bindUrl ?? (options.embedded ? false : config.bindUrl);
  const readUrl = options.readUrl ?? (options.embedded ? false : config.readUrl);
  config = { bindUrl, readUrl };
  if (!bindUrl && urlBindingStop) {
    const stop = urlBindingStop;
    urlBindingStop = null;
    stops = stops.filter(item => item !== stop);
    stop();
  }
}

/**
 * The registry for this page's origin, with FOSS Earth's catalogue registered.
 * Hosts register their own parameters into the same registry, so the whole
 * application has one record and one place to look. It owns the page's query
 * for its parameters: secrets move from it to this device, and the basemap and
 * elevation provider in use are written back to it.
 */
export function getAppSettings(): SettingsRegistry {
  if (app) return app;
  if (typeof window !== "undefined" && config.readUrl) noteVisitGoogleKey(window.location.search);
  const registry = createBrowserSettingsRegistry({
    searchParams: typeof window === "undefined" || !config.readUrl ? null : new URLSearchParams(window.location.search),
    urlAliases: fossEarthUrlAliases,
    // Hosts register their own namespaces after this shared registry exists.
    // Prune only Earth's namespaces, including on later storage refreshes.
    ownedPrefixes: [...new Set(FOSS_EARTH_PARAMETERS.map(spec => spec.id.split(".")[0]))],
    deviceContext: readDeviceContext({
      navigator: typeof navigator === "undefined" ? null : navigator,
      window: typeof window === "undefined" ? null : window,
    }),
    sourceBase: FOSS_EARTH_SOURCE_BASE,
  });
  registry.register(FOSS_EARTH_PARAMETERS);
  // Developer tools are listed only on a page opened with ?dev=1, before stale values are dropped.
  if (typeof window !== "undefined" && config.readUrl && wantsDev(window.location.search)) registry.register(DEV_CONTROLS_PARAMETERS);
  for (const [tab, section, title] of FOSS_EARTH_SECTION_TITLES) registry.setSectionTitle(tab, section, title);
  registry.migrateLegacy(FOSS_EARTH_MIGRATIONS);
  // Retired Earth ids are removed; another host's unregistered ids stay saved.
  registry.dropStale();
  registry.registerPresets(BUILT_IN_PRESETS);
  // The engine owns the zoom point presets; they set those four choices only.
  registry.registerPresets(NAVIGATION_ANCHOR_PRESETS);
  const { all: allExperiments, ...experiments } = RENDERER_EXPERIMENT_IDS;
  const nextStops: (() => void)[] = [];
  let nextUrlStop: (() => void) | null = null;
  try {
    nextStops.push(linkParameterGroup(registry, allExperiments, Object.values(experiments)));
    if (typeof window !== "undefined") {
      if (config.bindUrl) {
        nextUrlStop = bindEarthSettingsUrl({
          registry,
          names: FOSS_EARTH_URL_NAMES,
          prefix: URL_PARAMETER_PREFIX,
          storageKey: SETTINGS_STORAGE_KEY,
          linkedIds: LINKED_PARAMETER_IDS,
          host: {
            readUrl: () => new URL(window.location.href),
            replaceUrl: url => window.history.replaceState(window.history.state, "", url),
            onPopState(listener) {
              window.addEventListener("popstate", listener);
              return () => window.removeEventListener("popstate", listener);
            },
            onStorage(listener) {
              const onStorage = (event: StorageEvent): void => listener(event.key);
              window.addEventListener("storage", onStorage);
              return () => window.removeEventListener("storage", onStorage);
            },
          },
        });
        nextStops.push(nextUrlStop);
      } else {
        const onStorage = (event: StorageEvent): void => {
          if (event.key === SETTINGS_STORAGE_KEY) registry.reload();
        };
        window.addEventListener("storage", onStorage);
        nextStops.push(() => window.removeEventListener("storage", onStorage));
      }
    }
  } catch (error) {
    const failures: unknown[] = [error];
    for (const stop of nextStops) { try { stop(); } catch (cleanup) { failures.push(cleanup); } }
    if (failures.length > 1) throw new AggregateError(failures, "Earth settings setup and cleanup failed.");
    throw error;
  }
  stops = nextStops;
  urlBindingStop = nextUrlStop;
  app = registry;
  return registry;
}

/** Forgets the app registry, so the next `getAppSettings` reads storage again. For tests. */
export function resetAppSettings(): void {
  const cleanup = stops;
  stops = [];
  urlBindingStop = null;
  config = { bindUrl: true, readUrl: true };
  app = null;
  const failures: unknown[] = [];
  for (const stop of cleanup) { try { stop(); } catch (error) { failures.push(error); } }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "Earth settings cleanup failed.");
}
