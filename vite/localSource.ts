import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { normalizePath, searchForWorkspaceRoot, type Plugin } from "vite";

type ExportTarget = string | { [condition: string]: ExportTarget | undefined };

interface Manifest {
  name: string;
  main?: string;
  module?: string;
  source?: string;
  dependencies?: Record<string, string>;
  exports?: string | Record<string, ExportTarget>;
}

interface LinkedPackage {
  folder: string;
  exports: Record<string, ExportTarget> | null;
  mainEntry: string;
}

const CLIENT_CONDITIONS = ["source", "module", "browser", "development", "import", "default"] as const;
const SERVER_CONDITIONS = ["source", "module", "node", "development", "import", "default"] as const;

/**
 * The query without the optimizer's `v=` version. Vite gives it to the files of
 * an excluded package and the browser keeps those for a year, which suits an
 * installed build. A checkout changes under the same version, so a browser that
 * kept a module ran it beside newer ones that need what it lacks.
 */
function withoutVersion(suffix: string): string {
  if (!suffix.startsWith("?")) return suffix;
  const hashAt = suffix.indexOf("#");
  const query = suffix.slice(1, hashAt < 0 ? undefined : hashAt);
  const kept = query.split("&").filter(part => !/^v=[\w.-]+$/.test(part)).join("&");
  return (kept ? `?${kept}` : "") + (hashAt < 0 ? "" : suffix.slice(hashAt));
}

function normalizeExports(exports: Manifest["exports"]): Record<string, ExportTarget> | null {
  if (!exports) return null;
  if (typeof exports === "string") return { ".": exports };
  const keys = Object.keys(exports);
  if (keys.length === 0) return {};
  return keys[0].startsWith(".") ? exports : { ".": exports };
}

function pickExportTarget(entry: ExportTarget | undefined, conditions: readonly string[]): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return null;
  for (const condition of conditions) {
    if (condition in entry) {
      const picked = pickExportTarget(entry[condition], conditions);
      if (picked) return picked;
    }
  }
  return null;
}

function matchExportTarget(exports: Record<string, ExportTarget>, subpath: string, conditions: readonly string[]): string | null {
  if (Object.hasOwn(exports, subpath)) return pickExportTarget(exports[subpath], conditions);
  for (const [pattern, entry] of Object.entries(exports)) {
    const star = pattern.indexOf("*");
    if (star < 0) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (subpath.length < prefix.length + suffix.length) continue;
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    const matched = subpath.slice(prefix.length, suffix.length ? subpath.length - suffix.length : undefined);
    const picked = pickExportTarget(entry, conditions);
    if (picked) return picked.replace("*", matched);
  }
  return null;
}

function resolveCanonicalFile(folder: string, target: string): string | null {
  const candidate = path.resolve(folder, target);
  let canonical: string;
  try {
    canonical = normalizePath(realpathSync(candidate));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (canonical.includes("/node_modules/")) return null;
  return canonical === folder || canonical.startsWith(`${folder}/`) ? canonical : null;
}

/** Use linked CSS source and serve watched scripts with Earth's installed dependencies. */
export function localSource(options: { root?: string } = {}): Plugin {
  const root = realpathSync(options.root ?? path.resolve(import.meta.dirname, ".."));
  const packageFile = path.join(root, "package.json");
  const manifest = JSON.parse(readFileSync(packageFile, "utf8")) as Manifest;
  const packages = new Map([[manifest.name, normalizePath(root)]]);
  for (const [name, version] of Object.entries(manifest.dependencies ?? {})) {
    if (!version.startsWith("file:")) continue;
    const folder = path.resolve(root, version.slice(5));
    // A packed file dependency is an installed build, not a source checkout.
    if (statSync(folder).isDirectory()) packages.set(name, normalizePath(realpathSync(folder)));
  }
  const roots = [...packages.values()];
  const sourceFile = (file: string) => !file.includes("/node_modules/")
    && roots.some(folder => file === folder || file.startsWith(`${folder}/`));

  const linkedPackages = new Map<string, LinkedPackage>();
  const stylesheetAliases: { find: RegExp; replacement: string }[] = [];
  for (const [name, folder] of packages) {
    const pkg = JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as Manifest;
    const exports = normalizeExports(pkg.exports);
    linkedPackages.set(name, {
      folder,
      exports,
      mainEntry: pkg.source ?? pkg.module ?? pkg.main ?? "./index.js",
    });
    for (const [subpath, entry] of Object.entries(exports ?? {})) {
      if (!subpath.endsWith(".css") || subpath.includes("*")) continue;
      const target = pickExportTarget(entry, CLIENT_CONDITIONS);
      if (!target) continue;
      const id = name + subpath.slice(1);
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      stylesheetAliases.push({
        find: new RegExp(`^${escaped}(?=[?#]|$)`),
        replacement: normalizePath(realpathSync(path.resolve(folder, target))),
      });
    }
  }
  let serving = false;

  return {
    name: "foss-earth-local-source",
    enforce: "pre",
    config(config, { command }) {
      serving = command === "serve";
      // CSS @imports use Vite's separate resolver, which ignores the source
      // condition and this plugin's resolveId hook. Aliases reach that resolver
      // in development and builds, selecting current CSS from the checkout.
      const resolve = { alias: stylesheetAliases };
      if (!serving) return { resolve };
      // Do not put linked packages in optimizeDeps.exclude: Vite's startup
      // dependency scanner marks excluded packages external without crawling
      // them, hiding every third-party dependency they import until the first
      // browser load triggers mid-load re-optimization and 504/reload loops.
      // Resolving linked exports directly to canonical checkout paths outside
      // node_modules keeps them out of the optimizer while letting the initial
      // scan discover all of their dependencies up front.
      return {
        resolve,
        server: { fs: { allow: [
          ...(config.server?.fs?.allow ? [] : [searchForWorkspaceRoot(path.resolve(config.root ?? "."))]),
          ...roots,
        ] } },
      };
    },
    async resolveId(id, importer, resolveOptions) {
      if (!serving) return null;
      if (!/^(?![a-zA-Z]:)[\w@](?!.*:\/\/)/.test(id)) return null;
      const suffixAt = id.search(/[?#]/);
      const bare = suffixAt < 0 ? id : id.slice(0, suffixAt);
      const suffix = suffixAt < 0 ? "" : id.slice(suffixAt);
      const name = bare.match(/^(?:@[^/]+\/)?[^/]+/)?.[0];
      const linked = name ? linkedPackages.get(name) : undefined;
      if (linked) {
        const subpath = bare.length === name!.length ? "." : `.${bare.slice(name!.length)}`;
        const conditions = resolveOptions?.ssr ? SERVER_CONDITIONS : CLIENT_CONDITIONS;
        const target = linked.exports
          ? matchExportTarget(linked.exports, subpath, conditions)
          : (subpath === "." ? linked.mainEntry : subpath);
        if (target) {
          const canonical = resolveCanonicalFile(linked.folder, target);
          if (canonical) return { id: canonical + withoutVersion(suffix) };
        }
      }
      const importedFromSource = importer && sourceFile(normalizePath(importer.split(/[?#]/, 1)[0]));
      if (!linked && !importedFromSource) return null;

      // Once source paths are canonical, a library has no node_modules of its own.
      // Resolving from Earth's package keeps those imports working; Vite's dedupe
      // still selects the host's shared React and Babylon copies.
      const resolved = await this.resolve(id, packageFile, { ...resolveOptions, skipSelf: true });
      if (!resolved || resolved.external || !path.isAbsolute(resolved.id)) return resolved;
      const [file] = resolved.id.split(/[?#]/, 1);
      // The optimizer names a dependency before it writes the file. realpath on
      // that path throws, and Vite prints it once for every importing module.
      let canonical: string;
      try {
        canonical = normalizePath(realpathSync(file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return resolved;
      }
      if (!sourceFile(canonical)) return resolved;
      return { ...resolved, id: canonical + withoutVersion(resolved.id.slice(file.length)) };
    },
  };
}
