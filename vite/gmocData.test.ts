import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gmocData, serveGmocFile } from "./gmocData";

const scratch = join(import.meta.dirname, "../build/gmoc-tests");
mkdirSync(scratch, { recursive: true });
const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(scratch, "build-"));
  folders.push(root);
  const sourceDir = join(root, "data");
  const dest = join(root, "dist/gmoc-data");
  mkdirSync(sourceDir);
  const manifest = (packUrl: string) => writeFileSync(join(sourceDir, "manifest.json"), JSON.stringify({
    depths: [{ packUrl, byteLength: 8 }],
  }));
  manifest("./depth.gmocpack");
  writeFileSync(join(sourceDir, "depth.gmocpack"), "GMOCPK01");
  const close = (command: string, write = true) => {
    const plugin = gmocData({ sourceDir });
    (plugin.configResolved as (config: object) => void)({ root, base: "/app/", command, build: { outDir: "dist", write } });
    (plugin.closeBundle as () => void)();
  };
  return { root, sourceDir, dest, manifest, close };
}

describe("GMOC static ocean data", () => {
  it("only copies declared archives during a disk build", () => {
    const { sourceDir, dest, close } = fixture();
    writeFileSync(join(sourceDir, "unlisted.gmocpack"), "old");
    writeFileSync(join(sourceDir, "notes.txt"), "local");
    close("serve");
    close("build", false);
    expect(existsSync(dest)).toBe(false);
    close("build");
    expect(readdirSync(dest).sort()).toEqual(["depth.gmocpack", "manifest.json"]);
  });

  it("rejects paths outside the dataset, links and truncated packs", () => {
    const { root, sourceDir, manifest, dest, close } = fixture();
    writeFileSync(join(root, "other.gmocpack"), "GMOCPK01");
    manifest("../other.gmocpack");
    expect(() => close("build")).toThrow(/local GMOC/);
    symlinkSync(join(root, "other.gmocpack"), join(sourceDir, "link.gmocpack"));
    manifest("link.gmocpack");
    expect(() => close("build")).toThrow(/Invalid GMOC/);
    writeFileSync(join(sourceDir, "truncated.gmocpack"), "short");
    manifest("truncated.gmocpack");
    expect(() => close("build")).toThrow(/Invalid GMOC/);
    expect(existsSync(dest)).toBe(false);
  });

  it("serves bounded, suffix and open-ended byte ranges from the packed data", async () => {
    const { sourceDir } = fixture();
    const serve = serveGmocFile(sourceDir, "/app/gmoc-data/");
    const server = createServer((req, res) => serve(req, res, () => res.end()));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback port.");
      const url = `http://127.0.0.1:${address.port}/app/gmoc-data/depth.gmocpack`;
      for (const [range, expected, contentRange] of [
        ["0-3", "GMOC", "0-3"], ["-2", "01", "6-7"], ["4-", "PK01", "4-7"],
      ]) {
        const res = await fetch(url, { headers: { Range: `bytes=${range}` } });
        expect(res.status).toBe(206);
        expect(res.headers.get("content-range")).toBe(`bytes ${contentRange}/8`);
        expect(await res.text()).toBe(expected);
      }
      const invalid = await fetch(url, { headers: { Range: "bytes=8-" } });
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe("bytes */8");
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
