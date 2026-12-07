/**
 * Live exposure-adaptation benchmark & regression harness.
 *
 * Drives one dev-server page through the agent bridge, walks the camera across
 * the day/night terminator the way a fast drag does (small enough steps that
 * the 30° teleport snap never masks adaptation), samples exposure telemetry at
 * ~20 Hz and reports empirical timing, smoothness, oscillation, and white-out /
 * black-out durations.
 *
 *   npm run agent:inspect -- clients                    # find a client id
 *   node scripts/validation/exposure-adaptation.mjs --client <id> \
 *     [--preset auto] [--set sky.exposure.meterHz=15] [--out build/exposure-adapt/run.json]
 *
 * Needs a dev server (https://localhost:3600). Launch your own headless Chrome
 * for it instead of borrowing a person's tab; `build/exposure-adapt/launch.sh`
 * shows how.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { agentBridgeMain } from "../agent-bridge.mjs";

const cwd = process.cwd();

function parseArgs(argv) {
  const out = {
    client: "",
    settings: [],
    preset: "",
    out: "",
    zoom: 4_000_000,
    stepDeg: 10,
    stepMs: 45,
    nightHoldMs: 7000,
    dayHoldMs: 5000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--client") out.client = argv[++i];
    else if (arg === "--preset") out.preset = argv[++i];
    else if (arg === "--set") out.settings.push(argv[++i]);
    else if (arg === "--out") out.out = argv[++i];
    else if (arg === "--zoom") out.zoom = Number(argv[++i]);
    else if (arg === "--step-deg") out.stepDeg = Number(argv[++i]);
    else if (arg === "--step-ms") out.stepMs = Number(argv[++i]);
    else if (arg === "--night-hold-ms") out.nightHoldMs = Number(argv[++i]);
    else if (arg === "--day-hold-ms") out.dayHoldMs = Number(argv[++i]);
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!out.client) throw new Error("--client <id> is required (npm run agent:inspect -- clients).");
  return out;
}

async function bridge(args) {
  let stdout = "";
  const io = { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stdout += text; } } };
  await agentBridgeMain(args, process.env, cwd, io);
  try { return JSON.parse(stdout); } catch { return { ok: false, raw: stdout }; }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => performance.now();

/** The view for a longitude walk: a nadir orbit pass over the equator band the Sun is on. */
function view(lonDeg, latDeg, zoom) {
  return ["set-view", "--lat", String(latDeg), "--lon", String(lonDeg), "--zoom", String(zoom), "--pitch", "89", "--heading", "0", "--allow-actions"];
}

export function wrapLon(lon) {
  let value = lon;
  while (value > 180) value -= 360;
  while (value < -180) value += 360;
  return value;
}

/** Reads exposure telemetry from one state reply. */
function sample(reply, t) {
  const exposure = reply?.result?.sky?.exposure;
  if (!exposure) return null;
  return {
    t,
    evDisplay: exposure.evDisplay,
    evBase: exposure.evBase,
    evTarget: exposure.evTarget,
    metered: exposure.meteredEv100,
    settled: exposure.settled,
    sunEl: reply.result.sky.sunElevationDeg,
    fps: reply.result.renderer?.fps ?? null,
    readbackMs: exposure.cost?.readbackLatencyMs ?? null,
    dispatches: exposure.cost?.dispatches ?? null,
  };
}

/**
 * Pure metrics over a time series (seconds, EV) for the window starting at `t0`.
 * - `to1EvS` / `to025EvS`: seconds until evDisplay stays within 1 / 0.25 EV of finalEv.
 * - `reversals`: direction changes larger than `hysteresis` EV (oscillation counter).
 * - `maxJumpEv`: largest evDisplay change between two consecutive samples.
 * - `maxStallS`: longest stretch while still > 0.5 EV from final where evDisplay did not move (stair-stepping).
 * - `targetReversals`: oscillation count on `evTarget` (detects meter hunting/pumping).
 */
export function adaptationMetrics(series, t0, t1, hysteresis = 0.05) {
  const window = series.filter(s => s.t >= t0 && s.t <= t1);
  if (window.length < 3) return null;
  const finalEv = window.at(-1).evDisplay;
  const startEv = window[0].evDisplay;
  const stayWithin = tolerance => {
    for (let i = window.length - 1; i >= 0; i -= 1) {
      if (Math.abs(window[i].evDisplay - finalEv) > tolerance) {
        return i + 1 < window.length ? window[i + 1].t - t0 : window.at(-1).t - t0;
      }
    }
    return 0;
  };
  const countReversals = values => {
    let reversals = 0;
    let direction = 0;
    let extreme = values[0];
    for (let i = 1; i < values.length; i += 1) {
      const moved = values[i] - extreme;
      if (Math.abs(moved) > hysteresis) {
        const next = Math.sign(moved);
        if (direction !== 0 && next !== direction) reversals += 1;
        direction = next;
        extreme = values[i];
      } else if ((direction > 0 && values[i] > extreme) || (direction < 0 && values[i] < extreme)) {
        extreme = values[i];
      }
    }
    return reversals;
  };
  let maxJump = 0;
  let maxStall = 0;
  let stallStart = null;
  let rebases = 0;
  for (let i = 1; i < window.length; i += 1) {
    const delta = window[i].evDisplay - window[i - 1].evDisplay;
    maxJump = Math.max(maxJump, Math.abs(delta));
    if (Math.abs(window[i].evBase - window[i - 1].evBase) > 1e-3) rebases += 1;
    const moving = Math.abs(delta) > 0.004;
    if (!moving && Math.abs(window[i].evDisplay - finalEv) > 0.5) {
      if (stallStart === null) stallStart = window[i - 1].t;
      maxStall = Math.max(maxStall, window[i].t - stallStart);
    } else {
      stallStart = null;
    }
  }
  return {
    startEv: Number(startEv.toFixed(2)),
    finalEv: Number(finalEv.toFixed(2)),
    swingEv: Number((finalEv - startEv).toFixed(2)),
    to1EvS: Number(stayWithin(1).toFixed(2)),
    to025EvS: Number(stayWithin(0.25).toFixed(2)),
    reversals: countReversals(window.map(s => s.evDisplay)),
    targetReversals: countReversals(window.map(s => s.evTarget)),
    maxJumpEv: Number(maxJump.toFixed(3)),
    maxStallS: Number(maxStall.toFixed(2)),
    rebases,
    samples: window.length,
  };
}

/**
 * What the viewer feels once the view has stopped moving:
 * - `lagEvAtArrival`: signed EV gap still remaining when the pan ends.
 * - `severeLagS`: seconds after arrival where `|evDisplay - finalEv| > 2.0` (white-out or black-out).
 * - `lagS1` / `lagS025`: seconds after arrival until within 1 / 0.25 EV of finalEv.
 * - `holdReversals`: oscillation count while holding steady at the destination.
 */
export function arrival(series, tArrive, tEnd, hysteresis = 0.05) {
  const window = series.filter(s => s.t >= tArrive && s.t <= tEnd);
  if (window.length < 3) return null;
  const finalEv = window.at(-1).evDisplay;
  const settleAfter = tolerance => {
    for (let i = window.length - 1; i >= 0; i -= 1) {
      if (Math.abs(window[i].evDisplay - finalEv) > tolerance) {
        return i + 1 < window.length ? Number((window[i + 1].t - tArrive).toFixed(2)) : Number((window.at(-1).t - tArrive).toFixed(2));
      }
    }
    return 0;
  };
  const hold = adaptationMetrics(series, tArrive, tEnd, hysteresis);
  return {
    lagEvAtArrival: Number((window[0].evDisplay - finalEv).toFixed(2)),
    severeLagS: settleAfter(2),
    lagS1: settleAfter(1),
    lagS025: settleAfter(0.25),
    holdReversals: hold?.reversals ?? 0,
    holdTargetReversals: hold?.targetReversals ?? 0,
    holdMaxStallS: hold?.maxStallS ?? 0,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const client = ["--client", args.client];
  const set = async (id, value) => bridge(["set-setting", id, String(value), "--allow-actions", ...client]);
  if (args.preset) await set("sky.exposure.preset", args.preset);
  for (const entry of args.settings) {
    const [id, value] = entry.split("=");
    await set(id, value);
  }
  const subsolar = await bridge(["state", ...client]);
  const utc = subsolar?.result?.sky?.utcIso ?? "2026-04-28T17:13:00Z";
  const utcHours = Number(utc.slice(11, 13)) + Number(utc.slice(14, 16)) / 60;
  const sunLon = wrapLon(-(utcHours - 12) * 15);
  const dayLon = sunLon;
  const nightLon = wrapLon(sunLon + 180);
  const lat = 10;

  const series = [];
  const events = [];
  const t0 = now();
  let polling = true;
  const poller = (async () => {
    while (polling) {
      const reply = await bridge(["state", ...client]);
      const s = sample(reply, (now() - t0) / 1000);
      if (s) series.push(s);
      await sleep(30);
    }
  })();

  const jumpTo = async (lon, zoom) => bridge([...view(lon, lat, zoom), ...client]);
  /** Walks longitude in `stepDeg` steps every `stepMs` — a fast drag, never a 30° teleport. */
  const walk = async (fromLon, toLon, stepDeg = args.stepDeg, stepMs = args.stepMs) => {
    const total = wrapLon(toLon - fromLon);
    const steps = Math.max(1, Math.round(Math.abs(total) / stepDeg));
    for (let i = 1; i <= steps; i += 1) {
      await jumpTo(wrapLon(fromLon + (total * i) / steps), args.zoom);
      await sleep(stepMs);
    }
  };
  const mark = name => events.push({ name, t: (now() - t0) / 1000 });

  await jumpTo(dayLon, args.zoom);
  mark("day-start");
  await sleep(2500);
  mark("walk-to-night");
  await walk(dayLon, nightLon);
  mark("night-hold");
  await sleep(args.nightHoldMs);
  mark("walk-to-day");
  await walk(nightLon, dayLon);
  mark("day-hold");
  await sleep(args.dayHoldMs);
  mark("end");
  polling = false;
  await poller;

  const at = name => events.find(e => e.name === name).t;
  const finalState = await bridge(["state", ...client]);
  const exp = finalState?.result?.sky?.exposure;
  const report = {
    client: args.client,
    preset: exp?.preset ?? null,
    pipeline: exp?.pipeline ?? null,
    walkSec: {
      toNight: Number((at("night-hold") - at("walk-to-night")).toFixed(2)),
      toDay: Number((at("day-hold") - at("walk-to-day")).toFixed(2)),
    },
    darkAdapt: { ...adaptationMetrics(series, at("walk-to-night"), at("walk-to-day")), ...arrival(series, at("night-hold"), at("walk-to-day")) },
    brightAdapt: { ...adaptationMetrics(series, at("walk-to-day"), at("end")), ...arrival(series, at("day-hold"), at("end")) },
  };
  const outFile = path.resolve(cwd, args.out || "build/exposure-adapt/run.json");
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify({ report, events, series }, null, 1));
  process.stdout.write(`${JSON.stringify(report, null, 1)}\nwrote ${outFile}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
