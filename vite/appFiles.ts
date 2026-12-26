/**
 * Keeps an app's own files on the visitor's device (docs/app-files.md): a
 * Vite plugin that writes FOSS Earth's service worker (appFilesWorker.js)
 * into a build, with the build's file list, and tells the app where it is.
 * An app built on FOSS Earth adds it to its vite.config.ts:
 *
 *   import { appFiles } from "foss-earth/vite";
 *   export default defineConfig({ plugins: [appFiles()] });
 *
 * The app registers the worker itself (src/app/appFiles.ts), as Settings →
 * App files asks. Without the plugin, nothing is kept and the browser's own
 * cache applies. The worker also isolates the pages that ask, so a threaded
 * WebAssembly core can share memory on a host that sends no such headers, and
 * each page starts with the script that asks it to (`isolation`, by default
 * `deployedIsolation()`: crossOriginIsolation.ts).
 *
 * It also stamps each page of a build with the time it was built, which is
 * how the app tells a browser's own copy of an older page from the page the
 * site publishes (src/app/publishedVersion.ts), and with the commits it was
 * built from: the app's own, and FOSS Earth's in an app of another
 * repository, which the app shows too (src/app/appIdentity.ts). The page's
 * source then says which version a site publishes, and the app which one a
 * device runs.
 */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { appFiles as sharedAppFiles, appFilesWorker as sharedAppFilesWorker } from "@g-ai/tabs-ui/vite";
import { definedString, buildStamp } from "@foss-earth/about/vite";
export { definedString, buildStamp } from "@foss-earth/about/vite";
import { BUILD_STAMP_META } from "../src/app/buildStamp.ts";
import { deployedIsolation, type IsolationMode } from "./crossOriginIsolation.ts";

/** The worker's file, at the build's root beside its pages. */
export const APP_FILES_WORKER = "foss-earth-sw.js";

/**
 * The hosts of the maps' tiles: elevation, base maps, raster overlays, vector
 * tiles, the overview's chart, Google's 3D tiles and the sky's night lights.
 * The worker answers no request to another host, so where the browser has
 * static routing it sends these straight to the network without waking the
 * worker for each tile (docs/proposals/performance-limits.md, L26).
 * appFiles.test.ts checks them against the engine's sources.
 */
export const MAP_TILE_HOSTS: readonly string[] = [
  "tiles.mapterhorn.com", "s3.amazonaws.com",
  "basemap.nationalmap.gov", "tiles.maps.eox.at", "gibs.earthdata.nasa.gov",
  "tile.openstreetmap.org", "tile.opentopomap.org",
  "a.tile-cyclosm.openstreetmap.fr", "a.tile.openstreetmap.fr",
  "tile.openstreetmap.de", "tile.openmaps.fr", "basemaps.cartocdn.com",
  "tiles.openfreemap.org", "tiles.versatiles.org", "tiles.openstreetmap.us",
  "wmts.geo.admin.ch", "data.geopf.fr", "www.ign.es", "mapsneu.wien.gv.at",
  "service.pdok.nl", "cache.kartverket.no", "cyberjapandata.gsi.go.jp",
  "services.ga.gov.au", "mapy.geoportal.gov.pl",
  "tile.waymarkedtrails.org", "tiles.openrailwaymap.org", "tiles.openseamap.org",
  "tiles.opensnowmap.org", "tiles.arcgis.com", "mesonet.agron.iastate.edu",
  "tile.googleapis.com",
];

/** Earth explicitly retains its original current-only activation policy. */
export function appFilesWorker(fileNames: readonly string[]) {
  return sharedAppFilesWorker(fileNames, { retention: "current-only", cacheNamespace: "foss-earth-app-files", networkHosts: MAP_TILE_HOSTS });
}

/** The names of the page's other two stamps: the app's own commit, and FOSS Earth's. */
export const APP_SOURCE_META = "foss-earth-app-source";
export const FOSS_EARTH_SOURCE_META = "foss-earth-source";
/** FOSS Earth's checkout: the folder above this one. */
const FOSS_EARTH_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** What of FOSS Earth an app is built from: a change to anything else, as its docs, does not change the app. */
const BUILT_FROM = ["src", "vite", "package.json", "package-lock.json"];

/** A folder's own path, whatever link it was reached through; as given where it does not exist. */
function real(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return path.resolve(folder);
  }
}

/**
 * The commit of the FOSS Earth checkout at `root`, as "35ad0e3f1c2a", with
 * "-dirty" where what an app is built from has changes not committed; "" where
 * `root` is not a git checkout, as a copy installed from a package.
 */
export function fossEarthSource(root: string = FOSS_EARTH_ROOT): string {
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    // Only where `root` is the checkout itself: inside another repository's folder, git would answer with that one's commit.
    if (real(git("rev-parse", "--show-toplevel")) !== real(root)) return "";
    const commit = git("rev-parse", "--short=12", "HEAD");
    return commit ? `${commit}${git("status", "--short", "--", ...BUILT_FROM) ? "-dirty" : ""}` : "";
  } catch {
    return "";
  }
}

export interface AppFilesOptions {
  /** What the build's worker may do for its pages. Default: `deployedIsolation()`, which enforces unless FOSS_EARTH_ISOLATION says otherwise. */
  isolation?: IsolationMode;
}

export function appFiles(options: AppFilesOptions = {}): Plugin {
  let fossEarth = "";
  const producer = sharedAppFiles({ retention: "current-only", cacheNamespace: "foss-earth-app-files", networkHosts: MAP_TILE_HOSTS,
    isolation: options.isolation ?? deployedIsolation(),
    stamps(config, env) {
      const stamp = env.command === "build" ? buildStamp(config.define) : "";
      const own = real(typeof config.root === "string" ? config.root : process.cwd()) === real(FOSS_EARTH_ROOT);
      fossEarth = own ? "" : fossEarthSource();
      return { [BUILD_STAMP_META]: stamp, [APP_SOURCE_META]: definedString(config.define, "__SOURCE_VERSION__"), [FOSS_EARTH_SOURCE_META]: fossEarth };
    },
  });
  return { ...producer,
    config(config, env) {
      const result = producer.config({ base: config.base, define: config.define, root: config.root }, env);
      return { define: { ...result.define, __FOSS_EARTH_SOURCE__: JSON.stringify(fossEarth) } };
    },
  } as Plugin;
}
