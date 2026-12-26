import { checkChoice, createChoiceGroup, createChoiceNote } from "@g-ai/tabs-ui/browser";
import type { GlobeHandle, GlobeViewState } from "@foss-earth/engine";
import type { SkyRuntime } from "@foss-earth/sky/babylon";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { TestFeedbackSession } from "@g-ai/tabs-ui/diagnostics";
import { mountComparisonFeedback } from "./comparisonFeedback";

const HAZE = "sky.atmosphere.aerialPerspective";
const VARIANT = "orbit-haze-variant";
const MINNEAPOLIS = { latDeg: 44.9778, lonDeg: -93.2650, headingDeg: 275 };
const VIEWS = [
  { label: "Low", pitchDeg: 12, zoomMeters: 4_000 },
  { label: "Edge of space", pitchDeg: 19, zoomMeters: 300_000 },
  { label: "Orbit", pitchDeg: 16, zoomMeters: 1_180_000 },
  { label: "High orbit", pitchDeg: 72, zoomMeters: 5_805_000 },
  { label: "Full Earth", pitchDeg: 75, zoomMeters: 18_000_000 },
] as const;

interface OrbitHazeTestOptions {
  document: Document;
  session: TestFeedbackSession;
  downloads: { create(blob: Blob): string; revoke(url: string): void };
  settings: SettingsRegistry;
  sky: Pick<SkyRuntime, "getEnvironment" | "subscribe">;
  view: Pick<GlobeHandle, "getViewState" | "setViewState">;
  backend(): string;
}

export function mountOrbitHazeTest(options: OrbitHazeTestOptions) {
  const { document, session, settings, sky, view, backend } = options;
  const element = document.createElement("div");
  element.className = "foss-earth-test-feedback";
  element.setAttribute("aria-label", session.plan.title);
  const heading = document.createElement("h3");
  heading.textContent = session.plan.title;
  const instructions = createChoiceNote(session.plan.instructions ?? "", document);

  let releaseHaze: (() => void) | undefined;
  let lastPreset: string | null = null;
  const snapshot = () => {
    const environment = sky.getEnvironment();
    const camera = view.getViewState();
    return {
      lastPreset,
      requestedHaze: settings.get(HAZE),
      aerialPerspective: environment?.aerialPerspective ?? null,
      eyeHeightMeters: environment?.illumination.observer.altitudeMeters ?? null,
      appliedEv100: environment?.ev100 ?? null,
      meteredEv100: environment?.meteredEv100 ?? null,
      camera: camera && { pitchDeg: camera.pitchDeg, headingDeg: camera.headingDeg, orbitRadiusMeters: camera.zoomMeters },
      backend: backend(),
      mapSource: settings.get("map.source.basemap"),
    };
  };
  const feedback = mountComparisonFeedback({ document, session, downloads: options.downloads });

  const status = document.createElement("span");
  // Height changes during camera motion. Keep it readable without announcing every sample.
  const variant = createChoiceGroup(VARIANT, "Haze", [
    { id: "off", label: "A, haze off", shortLabel: "A Off" },
    { id: "on", label: "B, haze on", shortLabel: "B On" },
  ], document, { status });
  checkChoice(variant, VARIANT, settings.get(HAZE) === "on" ? "on" : "off");
  const updateStatus = (): void => {
    const environment = sky.getEnvironment();
    const requested = settings.get(HAZE) === "on" ? "on" : "off";
    const aerial = environment?.aerialPerspective;
    let label = requested === "off"
      ? aerial?.mode === "on" ? "Turning off…" : "Off"
      : settings.get("sky.model") === "off" ? "Turn on the sky model in Sky" : "Waiting for the sky model";
    if (requested === "on" && aerial?.mode === "on") {
      label = aerial.status === "ready" ? "Active" : aerial.reason ?? "Unavailable";
    }
    const height = environment?.illumination.observer.altitudeMeters;
    const text = height === undefined ? label : `${label} · ${(height / 1_000).toLocaleString(undefined, { maximumFractionDigits: height < 100_000 ? 1 : 0 })} km eye height`;
    if (status.textContent !== text) status.textContent = text;
  };
  const onVariant = (event: Event): void => {
    const target = event.target as HTMLInputElement;
    if (target.name !== VARIANT || (target.value !== "off" && target.value !== "on")) return;
    feedback.start();
    const releasePrevious = releaseHaze;
    releaseHaze = settings.force(HAZE, target.value, "Orbit haze comparison");
    releasePrevious?.();
    updateStatus();
    session.record("haze", snapshot());
  };
  variant.addEventListener("change", onVariant);
  const stopSky = sky.subscribe(updateStatus);
  updateStatus();

  const viewControls = document.createElement("div");
  viewControls.className = "foss-earth-choices";
  viewControls.setAttribute("role", "group");
  viewControls.setAttribute("aria-label", "Jump to a camera view");
  function jumpTo(label: string, pose: GlobeViewState): void {
    feedback.start();
    view.setViewState(pose);
    lastPreset = label;
    session.record("haze", { action: "jump", checkpoint: label, requestedPose: pose });
  }
  for (const { label, ...pose } of VIEWS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "foss-earth-choice foss-earth-parameter__action";
    button.textContent = label;
    button.onclick = () => jumpTo(label, { ...MINNEAPOLIS, ...pose });
    viewControls.append(button);
  }
  const verdict = createChoiceGroup("orbit-haze-verdict", "Haze from space", [
    { id: "pass", label: "Looks natural" },
    { id: "fail", label: "Needs work" },
    { id: "skip", label: "Skip" },
  ], document);
  verdict.addEventListener("change", event => {
    const result = (event.target as HTMLInputElement).value;
    if (result !== "pass" && result !== "fail" && result !== "skip") return;
    feedback.start();
    session.setStep("orbital-haze", result);
  });
  element.append(heading, instructions, variant, viewControls, verdict, feedback.element);
  return {
    element, snapshot,
    destroy() {
      variant.removeEventListener("change", onVariant);
      stopSky();
      feedback.destroy();
      releaseHaze?.();
      element.remove();
    },
  };
}
