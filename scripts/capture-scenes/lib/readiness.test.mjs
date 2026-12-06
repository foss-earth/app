import { describe, expect, it } from "vitest";
import { assess } from "./readiness.mjs";

function assessFlare(lensFlare, settings = {}) {
  const state = {
    phase: "running",
    status: { mode: "raster" },
    sky: { utcMs: 0, ev100: 12, lensFlare },
    fontsLoaded: true,
  };
  const scenario = { scenery: { requireMode: "raster" }, time: { utcMs: 0 }, settings };
  return assess(state, { scenario });
}

describe("capture lens flare readiness", () => {
  it.each(["unsupported", "xr"])("allows the default on a renderer reporting %s", status => {
    const flare = { mode: "flare", status, settled: true, sources: [] };
    const { problems, waiting } = assessFlare(flare);
    expect(problems).toEqual([]);
    expect(waiting).toEqual([]);
  });

  it.each(["glare", "flare"])("rejects unsupported explicit %s", mode => {
    const flare = { mode, status: "unsupported", reason: "WebGL 1", settled: true, sources: [] };
    const { problems } = assessFlare(flare, { "sky.exposure.lensFlare": mode });
    expect(problems).toEqual([`lens flare ${mode} is unsupported: WebGL 1`]);
  });

  it("reports a renderer error even with the default setting", () => {
    const flare = { mode: "flare", status: "error", reason: "Shader error", settled: true, sources: [] };
    const { problems } = assessFlare(flare);
    expect(problems).toEqual(["lens flare flare is error: Shader error"]);
  });
});
