/**
 * Serves `@foss-earth/gmoc` static `.gmocpack` archives & `manifest.json` under
 * `<base>gmoc-data/` with strict HTTP `206 Partial Content` Range support during
 * `dev` and `preview`, and copies them into `dist/gmoc-data/` in `closeBundle`
 * (strictly after `appFiles()` so the Service Worker never precaches ocean data
 * during globe startup).
 */
import { copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".json": "application/json; charset=utf-8",
  ".gmocpack": "application/octet-stream",
};

const packName = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.gmocpack$/;

/** Only release the manifest and its local archives, even if the data directory
 * contains scratch output or an older dataset. Never follow a symlink. */
function copyDataset(source: string, dest: string): void {
  const manifest = path.join(source, "manifest.json");
  if (!existsSync(manifest) || !lstatSync(manifest).isFile()) {
    throw new Error("The GMOC dataset is missing. Check out foss-earth/GMOC beside app before building.");
  }
  const { depths } = JSON.parse(readFileSync(manifest, "utf8")) as {
    depths: { packUrl: string; byteLength?: number }[];
  };
  if (!Array.isArray(depths) || !depths.length) throw new Error("Missing GMOC depth archives.");
  const files = depths.map(depth => {
    const name = depth.packUrl.replace(/^\.\//, "");
    if (!packName.test(name)) throw new Error("Expected a local GMOC archive filename.");
    const stat = lstatSync(path.join(source, name));
    if (!stat.isFile() || !stat.size || (depth.byteLength !== undefined && stat.size !== depth.byteLength)) {
      throw new Error(`Invalid GMOC archive: ${name}`);
    }
    return name;
  });
  mkdirSync(dest, { recursive: true });
  for (const name of ["manifest.json", ...new Set(files)]) {
    copyFileSync(path.join(source, name), path.join(dest, name));
  }
}

export function serveGmocFile(dataDir: string, prefix: string) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const rawUrl = req.url ?? "";
    const pathname = rawUrl.split("?", 1)[0] ?? "";
    if (!pathname.startsWith(prefix)) {
      next();
      return;
    }
    const rel = pathname.slice(prefix.length);
    if (rel !== "manifest.json" && !packName.test(rel)) {
      res.statusCode = 400;
      res.end("Invalid path");
      return;
    }
    const filePath = path.resolve(dataDir, rel);
    if (!filePath.startsWith(dataDir + path.sep) || !existsSync(filePath)) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    const stat = lstatSync(filePath);
    if (!stat.isFile()) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
    const total = stat.size;
    res.setHeader("Content-Type", contentType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", ext === ".gmocpack" ? "public, max-age=31536000, immutable" : "public, max-age=60");

    if (req.method === "HEAD") {
      res.setHeader("Content-Length", String(total));
      res.statusCode = 200;
      res.end();
      return;
    }

    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === "string") {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (match && (match[1] || match[2])) {
        const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
        const end = match[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${total}`);
          res.end();
          return;
        }
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
        res.setHeader("Content-Length", String(end - start + 1));
        createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }

    res.statusCode = 200;
    res.setHeader("Content-Length", String(total));
    createReadStream(filePath).pipe(res);
  };
}

export function gmocData(options: { readonly sourceDir?: string; readonly route?: string } = {}): Plugin {
  const sourceDir = path.resolve(
    options.sourceDir ?? path.resolve(import.meta.dirname, "../../GMOC/public/data"),
  );
  const routeSegment = (options.route ?? "gmoc-data").replace(/^\/+|\/+$/g, "");
  let base = "/app/";
  let outDir = "dist";
  let rootDir = process.cwd();
  let copyOnBuild = false;

  return {
    name: "foss-earth-gmoc-data",
    configResolved(config) {
      // Vite closes the plugin container for dev, preview and test servers too.
      copyOnBuild = config.command === "build" && config.build.write;
      base = config.base.endsWith("/") ? config.base : `${config.base}/`;
      outDir = config.build.outDir;
      rootDir = config.root;
    },
    configureServer(server) {
      if (!existsSync(sourceDir)) return;
      server.middlewares.use(serveGmocFile(sourceDir, `${base}${routeSegment}/`));
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveGmocFile(path.resolve(rootDir, outDir, routeSegment), `${base}${routeSegment}/`));
    },
    closeBundle() {
      if (!copyOnBuild) return;
      copyDataset(sourceDir, path.resolve(rootDir, outDir, routeSegment));
    },
  };
}
