import { describe, expect, it, vi } from "vitest";
import { BUILD_STAMP_META, buildStampOf } from "../src/app/buildStamp";
import { APP_FILES_WORKER, APP_SOURCE_META, appFiles, appFilesWorker, buildStamp, FOSS_EARTH_SOURCE_META, fossEarthSource, MAP_TILE_HOSTS } from "./appFiles";
import type { IsolationMode } from "./crossOriginIsolation";
import { APP_ISOLATION_PREPARE } from "@g-ai/tabs-ui/vite";
import { RASTER_BASE_MAP_SOURCES, RASTER_OVERLAY_SOURCES, TERRAIN_SOURCES } from "@foss-earth/engine";

const ORIGIN = "https://tour.test";
const SCRIPT = "assets/twinCities-SkvAwjjw.js";
const STYLE = "assets/twinCities-_gKKIrgC.css";
const LAZY = "assets/shadowsFragmentFunctions-BOeOG7TJ.js";
const BUNDLE = [SCRIPT, STYLE, LAZY, "tour/twin-cities/index.html", `${SCRIPT}.map`, "assets/logo.svg"];

/** A response as a browser gives a same-origin request: of type "basic". */
function basic(body: string, status = 200): Response {
  const response = new Response(body, { status });
  Object.defineProperty(response, "type", { value: "basic" });
  return response;
}

/** Cache Storage's cache as far as the worker uses it, keyed by URL without its query. */
class MemoryCache {
  readonly entries = new Map<string, Response>();
  private readonly base: string;
  constructor(base: string) { this.base = base; }
  private key(request: string | Request): string {
    const url = new URL(typeof request === "string" ? request : request.url, this.base);
    return `${url.origin}${url.pathname}`;
  }
  async match(request: string | Request): Promise<Response | undefined> { return this.entries.get(this.key(request))?.clone(); }
  async put(request: string | Request, response: Response): Promise<void> { this.entries.set(this.key(request), response); }
  async keys(): Promise<Request[]> { return [...this.entries.keys()].map(url => new Request(url)); }
  async delete(request: string | Request): Promise<boolean> { return this.entries.delete(this.key(request)); }
}

type Listener = (event: Record<string, unknown>) => void;

/** The worker the plugin writes, run against a stand-in for a browser's service worker global. */
function worker(network: (url: string, init?: RequestInit) => Response = url => basic(`body of ${url}`)) {
  const location = new URL(`${ORIGIN}/${APP_FILES_WORKER}`);
  const listeners = new Map<string, Listener[]>();
  const stores = new Map<string, MemoryCache>();
  const fetched: { url: string; init?: RequestInit }[] = [];
  const calls = { skipWaiting: 0, claim: 0, preload: 0 };
  const self = {
    location,
    addEventListener: (type: string, listener: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    skipWaiting: async () => { calls.skipWaiting += 1; },
    clients: { claim: async () => { calls.claim += 1; } },
    registration: { navigationPreload: { enable: async () => { calls.preload += 1; } } },
    URLPattern: class { readonly init: Record<string, string>; constructor(init: Record<string, string>) { this.init = init; } },
    caches: {
      open: async (name: string) => {
        if (!stores.has(name)) stores.set(name, new MemoryCache(location.href));
        return stores.get(name)!;
      },
    },
    fetch: async (input: string | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.url, location.href).href;
      fetched.push({ url, ...(init ? { init } : {}) });
      return network(url, init);
    },
  };
  new Function("self", appFilesWorker(BUNDLE).source)(self);

  /** Dispatches one event; resolves with what it answered, null if it let the request by, once every waitUntil settles. */
  async function dispatch(type: string, fields: Record<string, unknown> = {}): Promise<Response | null> {
    const waits: Promise<unknown>[] = [];
    let answered: Promise<Response> | null = null;
    const event = { ...fields, waitUntil: (promise: Promise<unknown>) => { waits.push(promise); }, respondWith: (response: Promise<Response>) => { answered = response; } };
    for (const listener of listeners.get(type) ?? []) listener(event);
    const response = answered ? await answered : null;
    // waitUntil may be called while the answer is being made.
    for (let index = 0; index < waits.length; index++) await waits[index];
    return response;
  }
  const request = (path: string, init: { method?: "GET" | "POST"; mode?: "cors" | "navigate" } = {}) => {
    const value = new Request(new URL(path, location.href), init.method === "POST" ? { method: "POST", body: "x" } : {});
    // A Request made here cannot say "navigate"; the worker reads only these fields.
    return { url: value.url, method: value.method, mode: init.mode ?? "cors" } as Request;
  };
  const store = () => stores.get(`foss-earth-app-files /${APP_FILES_WORKER}`);
  return { dispatch, request, fetched, calls, store };
}

describe("the app files worker", () => {
  it("lists only the build's files whose names carry their content hash", () => {
    const { kept, unhashed, source } = appFilesWorker(BUNDLE);
    expect(kept).toEqual([LAZY, STYLE, SCRIPT].sort());
    expect(unhashed).toEqual(["assets/logo.svg"]);
    expect(source).toContain('"retention":"current-only"');
    expect(source).toContain(`"url":"/${SCRIPT}"`);
  });

  it("keeps a listed file the first time the app asks for it, and answers it from the device after that", async () => {
    const w = worker();
    await w.dispatch("install");
    await w.dispatch("activate");
    expect(w.calls).toEqual({ skipWaiting: 1, claim: 1, preload: 1 });
    const first = await w.dispatch("fetch", { request: w.request(`/${SCRIPT}`) });
    expect(await first!.text()).toBe(`body of ${ORIGIN}/${SCRIPT}`);
    expect(w.fetched).toHaveLength(1);
    const again = await w.dispatch("fetch", { request: w.request(`/${SCRIPT}?v=2`) });
    expect(await again!.text()).toBe(`body of ${ORIGIN}/${SCRIPT}`);
    expect(w.fetched).toHaveLength(1);
  });

  it("lets by what the build does not list: scene images, other hosts, unhashed files and anything but GET", async () => {
    const w = worker();
    for (const request of [
      w.request("/tour/twin-cities/scene.json"),
      w.request("/tour/twin-cities/media/northrop-mall/eac-tiles/px/0/0/0.jpg"),
      { url: `https://tile.openstreetmap.org/${SCRIPT}`, method: "GET", mode: "cors" } as Request,
      w.request("/assets/logo.svg"),
      w.request(`/${SCRIPT}`, { method: "POST" }),
    ]) expect(await w.dispatch("fetch", { request }), request.url).toBeNull();
    expect(w.fetched).toHaveLength(0);
  });

  it("sends the maps' tile hosts straight to the network where the browser can, and installs as before where it cannot", async () => {
    const { dispatch, calls } = worker();
    const addRoutes = vi.fn<(rules: unknown) => Promise<void>>(async () => {});
    await dispatch("install", { addRoutes });
    const rules = addRoutes.mock.calls[0]![0] as { condition: { urlPattern: { init: { hostname: string } } }; source: string }[];
    expect(rules.map(rule => rule.condition.urlPattern.init.hostname)).toEqual(MAP_TILE_HOSTS);
    expect(new Set(rules.map(rule => rule.source))).toEqual(new Set(["network"]));
    expect(calls.skipWaiting).toBe(1);
    // No addRoutes: a browser without static routing.
    const bare = worker();
    await bare.dispatch("install");
    expect(bare.calls.skipWaiting).toBe(1);
  });

  it("does not keep a failed answer", async () => {
    let status = 404;
    const w = worker(url => basic(`body of ${url}`, status));
    expect((await w.dispatch("fetch", { request: w.request(`/${STYLE}`) }))!.status).toBe(404);
    status = 200;
    expect((await w.dispatch("fetch", { request: w.request(`/${STYLE}`) }))!.status).toBe(200);
    expect(w.fetched).toHaveLength(2);
    expect(w.store()!.entries.size).toBe(1);
  });

  it("answers the page itself from the network, with the request made while it started", async () => {
    const w = worker();
    const page = await w.dispatch("fetch", { request: w.request("/tour/twin-cities/", { mode: "navigate" }), preloadResponse: Promise.resolve(basic("the page")) });
    expect(await page!.text()).toBe("the page");
    expect(w.fetched).toHaveLength(0);
    // Without navigation preload it asks the network itself, and keeps nothing.
    const fetchedPage = await w.dispatch("fetch", { request: w.request("/tour/twin-cities/", { mode: "navigate" }), preloadResponse: Promise.resolve(undefined) });
    expect(await fetchedPage!.text()).toBe(`body of ${ORIGIN}/tour/twin-cities/`);
    // A browser without it gives no promise at all; a preload that failed is asked again.
    for (const preloadResponse of [undefined, Promise.reject(new TypeError("The service worker navigation preload request failed"))]) {
      const page = await w.dispatch("fetch", { request: w.request("/tour/twin-cities/", { mode: "navigate" }), preloadResponse });
      expect(page!.status).toBe(200);
    }
    expect(w.fetched).toHaveLength(3);
    expect(w.store()?.entries.size ?? 0).toBe(0);
  });

  it("gives up an older version's files when it takes over", async () => {
    const w = worker();
    await w.dispatch("fetch", { request: w.request(`/${SCRIPT}`) });
    await w.store()!.put(`${ORIGIN}/assets/twinCities-OLDHASH0.js`, basic("old"));
    await w.dispatch("activate");
    expect([...w.store()!.entries.keys()]).toEqual([`${ORIGIN}/${SCRIPT}`]);
  });

  it("keeps what the page loaded before it took over, from the browser's cache, and only the build's files", async () => {
    const w = worker();
    await w.dispatch("message", { data: { type: "foss-earth-keep", urls: [`${ORIGIN}/${SCRIPT}`, `${ORIGIN}/${LAZY}`, `${ORIGIN}/tour/twin-cities/scene.json`, `https://elsewhere.test/${STYLE}`, 42, "::"] } });
    expect(w.fetched.map(each => each.url)).toEqual([`${ORIGIN}/${SCRIPT}`, `${ORIGIN}/${LAZY}`]);
    expect(w.fetched.every(each => each.init?.cache === "force-cache")).toBe(true);
    expect(w.store()!.entries.size).toBe(2);
    // Already kept: not asked for again.
    await w.dispatch("message", { data: { type: "foss-earth-keep", urls: [`${ORIGIN}/${SCRIPT}`] } });
    expect(w.fetched).toHaveLength(2);
  });

  it("lets everything by once the page turns keeping off, until it is turned on again", async () => {
    const w = worker();
    await w.dispatch("message", { data: { type: "foss-earth-forget" } });
    expect(await w.dispatch("fetch", { request: w.request(`/${SCRIPT}`) })).toBeNull();
    await w.dispatch("message", { data: { type: "foss-earth-keep", urls: [] } });
    expect(await w.dispatch("fetch", { request: w.request(`/${SCRIPT}`) })).not.toBeNull();
  });
});

describe("the appFiles Vite plugin", () => {
  type ConfigHook = (config: object, env: { command: "build" | "serve"; mode: string }) => { define: Record<string, string> };
  type BundleHook = (this: { warn(message: string): void; emitFile(file: { type: string; fileName: string; source: string }): void }, options: object, bundle: Record<string, unknown>) => void;

  it("tells the app where the worker is in a build, and that there is none while developing", () => {
    const config = appFiles().config as unknown as ConfigHook;
    expect(config({}, { command: "build", mode: "production" }).define.__FOSS_EARTH_APP_FILES__).toBe(JSON.stringify(APP_FILES_WORKER));
    expect(config({}, { command: "serve", mode: "development" }).define.__FOSS_EARTH_APP_FILES__).toBe('""');
  });

  it("stamps each page of a build with the time and the commit the app's About shows, and no page while developing", () => {
    type HtmlHook = () => { tag: string; attrs: Record<string, string>; injectTo: string }[];
    const define = { __BUILD_TIME__: JSON.stringify("2026-10-04T17:33:49.408Z"), __SOURCE_VERSION__: JSON.stringify("a2c6c2894e12") };
    const built = appFiles();
    // An app of another repository, built in a folder of its own.
    const defined = (built.config as unknown as ConfigHook)({ define, root: "/somewhere/else" }, { command: "build", mode: "production" }).define;
    const tags = (built.transformIndexHtml as unknown as HtmlHook)().filter(tag => tag.tag === "meta");
    expect(tags.slice(0, 2)).toEqual([
      { tag: "meta", attrs: { name: BUILD_STAMP_META, content: "2026-10-04T17:33:49.408Z" }, injectTo: "head" },
      { tag: "meta", attrs: { name: APP_SOURCE_META, content: "a2c6c2894e12" }, injectTo: "head" },
    ]);
    // FOSS Earth's own commit, where this checkout is one: the app is told it, and the page carries it.
    const fossEarth = fossEarthSource();
    expect(JSON.parse(defined.__FOSS_EARTH_SOURCE__)).toBe(fossEarth);
    expect(tags.slice(2)).toEqual(fossEarth ? [{ tag: "meta", attrs: { name: FOSS_EARTH_SOURCE_META, content: fossEarth }, injectTo: "head" }] : []);
    // As Vite writes such tags, the app reads the build's time back and no other.
    expect(buildStampOf(`<head>${[...tags].reverse().map(tag => `<meta name="${tag.attrs.name}" content="${tag.attrs.content}">`).join("")}</head>`)).toBe("2026-10-04T17:33:49.408Z");

    const served = appFiles();
    (served.config as unknown as ConfigHook)({ define }, { command: "serve", mode: "development" });
    expect((served.transformIndexHtml as unknown as HtmlHook)()).toEqual([]);
  });

  it("starts each built page with the script that asks the worker to isolate it, unless the build may not", () => {
    type HtmlHook = () => { tag: string; attrs: Record<string, string>; children?: string; injectTo: string }[];
    const page = (isolation: IsolationMode | undefined, command: "build" | "serve", base = "/app/") => {
      const plugin = appFiles(isolation ? { isolation } : {});
      const define = (plugin.config as unknown as ConfigHook)({ base }, { command, mode: command === "build" ? "production" : "development" }).define;
      return { define, tags: (plugin.transformIndexHtml as unknown as HtmlHook)() };
    };
    const built = page(undefined, "build");
    expect(JSON.parse(built.define.__FOSS_EARTH_ISOLATION__)).toBe(process.env.FOSS_EARTH_ISOLATION?.trim() || "enforce");
    const script = page("enforce", "build").tags[0];
    expect(script).toMatchObject({ tag: "script", attrs: { "data-foss-earth-isolation": "enforce" }, injectTo: "head-prepend" });
    // It runs as written in the page: the address and scope of this build's worker, and nothing that ends the script early.
    const source = JSON.parse(JSON.parse(script.children!.match(/^eval\(JSON\.parse\((.*)\)\)\n$/)![1]));
    expect(source).toContain(`installIsolation(document, ${JSON.stringify({ worker: `/app/${APP_FILES_WORKER}`, scope: "/app/", mode: "enforce" })});`);
    expect(script.children).not.toMatch(/<\/script|<!--/i);
    expect(page("report-only", "build").tags[0].attrs["data-foss-earth-isolation"]).toBe("report-only");
    // A build that may not isolate, and every dev server, carries no script; the app is told so.
    for (const [isolation, command] of [["off", "build"], ["enforce", "serve"]] as const) {
      const { define, tags } = page(isolation, command);
      expect(tags.filter(tag => tag.tag === "script"), `${isolation} ${command}`).toEqual([]);
      expect(JSON.parse(define.__FOSS_EARTH_ISOLATION__)).toBe("off");
    }
  });

  it("names FOSS Earth's commit only in an app of another repository: in its own app, the app's source is it", () => {
    const own = (appFiles().config as unknown as ConfigHook)({}, { command: "build", mode: "production" }).define;
    expect(JSON.parse(own.__FOSS_EARTH_SOURCE__)).toBe("");
    expect(fossEarthSource()).toMatch(/^([0-9a-f]{12}(-dirty)?)?$/);
    // A folder that is not a checkout of its own, as a copy installed from a package inside an app's repository.
    expect(fossEarthSource(new URL("../src/app", import.meta.url).pathname)).toBe("");
    expect(fossEarthSource("/")).toBe("");
  });

  it("stamps a build whose config names no build time with its own", () => {
    const before = Date.now();
    for (const define of [undefined, {}, { __BUILD_TIME__: "not JSON" }, { __BUILD_TIME__: "42" }, { __BUILD_TIME__: '""' }]) {
      const stamp = Date.parse(buildStamp(define));
      expect(stamp).toBeGreaterThanOrEqual(before);
      expect(stamp).toBeLessThanOrEqual(Date.now());
    }
  });

  it("names every host the engine's maps fetch tiles from, and only map hosts", () => {
    const templates = [
      ...TERRAIN_SOURCES.map(source => source.urlTemplate),
      ...RASTER_BASE_MAP_SOURCES.flatMap(source => [source.urlTemplate, ...(source.variants ?? []).map(variant => variant.urlTemplate)]),
      ...RASTER_OVERLAY_SOURCES.map(source => source.urlTemplate),
    ];
    const engineHosts = new Set(templates.map(template => new URL(template).hostname));
    // Google's 3D tiles, vector tile hosts not in raster lists, the overview's chart and the sky's night lights.
    const others = [
      "tile.googleapis.com",
      "tiles.arcgis.com",
      "gibs.earthdata.nasa.gov",
      "tiles.versatiles.org",
      "tiles.openstreetmap.us",
    ];
    expect(new Set(MAP_TILE_HOSTS)).toEqual(new Set([...engineHosts, ...others]));
    expect(new Set(MAP_TILE_HOSTS).size).toBe(MAP_TILE_HOSTS.length);
    expect(appFilesWorker(BUNDLE).manifest.networkHosts).toEqual(MAP_TILE_HOSTS);
  });

  it("writes the worker beside the build's pages, and warns of files it cannot keep", () => {
    const emitted: { type: string; fileName: string; source: string }[] = [];
    const warn = vi.fn();
    (appFiles({ isolation: "enforce" }).generateBundle as unknown as BundleHook).call({ warn, emitFile: file => { emitted.push(file); } }, {}, Object.fromEntries(BUNDLE.map(name => [name, {}])));
    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({ type: "asset", fileName: APP_FILES_WORKER });
    expect(emitted[0].source).toContain(SCRIPT);
    expect(emitted[0].source).not.toContain("index.html");
    expect(emitted[0].source).toContain(JSON.stringify(MAP_TILE_HOSTS));
    expect(emitted[1]).toMatchObject({ type: "asset", fileName: APP_ISOLATION_PREPARE });
    expect(emitted[1].source).toContain("void prepareIsolation(document,");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("assets/logo.svg"));
  });
});
