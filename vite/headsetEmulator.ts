/**
 * An emulated VR headset for `npm run dev`: a page opened with
 * `?headsetEmulator=quest2` (or `quest3`, `questPro`, `visionpro`) gets
 * src/dev/headsetEmulator.ts ahead of its own scripts, so VR can be tried and
 * tested without a headset. The dev server only: a build never holds it.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HtmlTagDescriptor, Plugin } from "vite";
import { optionalDevModule } from "./optionalDevModule.ts";

export const HEADSET_EMULATOR_PARAMETER = "headsetEmulator";

const CLIENT = fileURLToPath(new URL("../src/dev/headsetEmulator.ts", import.meta.url));

// The injected client is outside Vite's HTML scan. Include transientPinch's
// direct imports too, or the first emulated visit re-bundles and reloads the app.
const IWER_SUBPATHS = [
  "lib/private.js",
  "lib/input/XRInputSource.js",
  "lib/device/XRTrackedInput.js",
  "lib/utils/control-math.js",
];

/** Whether a page request asks for the emulated headset. */
export function headsetEmulatorRequested(url: string | undefined): boolean {
  if (!url) return false;
  try { return new URL(url, "http://localhost").searchParams.has(HEADSET_EMULATOR_PARAMETER); } catch { return false; }
}

/** The script that installs the emulated headset, before the page's own, under the dev server's `base`. */
export function headsetEmulatorTag(base: string, client = CLIENT): HtmlTagDescriptor {
  return optionalDevModule(base, client, "Headset emulator", "before-app");
}

/**
 * The emulator's library as the dev server's optimizer names it: the app's
 * own, or, for an app built on FOSS Earth without it, FOSS Earth's; null
 * where neither has it.
 */
export function headsetEmulatorDependency(resolves: { fromApp(id: string): boolean; fromEmulator(id: string): boolean }): string | null {
  if (resolves.fromApp("iwer")) return "iwer";
  return resolves.fromApp("foss-earth") && resolves.fromEmulator("iwer") ? "foss-earth > iwer" : null;
}

const resolvesFrom = (file: string) => (id: string): boolean => {
  try { createRequire(file).resolve(id); return true; } catch { return false; }
};

export function headsetEmulator(): Plugin {
  let base = "/";
  return {
    name: "foss-earth-headset-emulator",
    apply: "serve",
    config(config) {
      const root = path.resolve(config.root ?? process.cwd());
      const dependency = headsetEmulatorDependency({ fromApp: resolvesFrom(path.join(root, "package.json")), fromEmulator: resolvesFrom(CLIENT) });
      if (!dependency) return;
      return { optimizeDeps: { include: [dependency, ...IWER_SUBPATHS.map(entry => `${dependency}/${entry}`)] } };
    },
    configResolved(config) { base = config.base; },
    transformIndexHtml(_html, context) {
      return headsetEmulatorRequested(context.originalUrl) ? [headsetEmulatorTag(base)] : undefined;
    },
  };
}
