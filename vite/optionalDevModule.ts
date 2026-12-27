import path from "node:path";
import type { HtmlTagDescriptor } from "vite";

/** The boot terminal logs failures of these scripts without restarting the app. */
export function optionalDevModule(base: string, client: string, label: string, timing: "async" | "before-app"): HtmlTagDescriptor {
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const src = `${prefix}@fs${client.split(path.sep).join("/")}`;
  return {
    tag: "script",
    attrs: { type: "module", src, "data-boot-optional": label, async: timing === "async" },
    // Async scripts can fail as soon as they are parsed. Put them after the boot listener.
    injectTo: timing === "async" ? "body" : "head-prepend",
  };
}
