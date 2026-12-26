import {
  checkChoice as defaultCheckChoice,
  createChoiceGroup as defaultCreateChoiceGroup,
  createChoiceNote as defaultCreateChoiceNote,
  createParameterControl as defaultCreateParameterControl,
  type createSectionsElement,
  type ParameterControlHandle,
} from "@g-ai/tabs-ui/browser";
import type { SettingsRegistry, SettingsStorage } from "@g-ai/tabs-ui/settings";
import type { LensFlareState, SkyExposureTelemetry } from "@foss-earth/sky/babylon";
import { clampPaniniShape, paniniFromHorizontalFov, paniniMiddleVerticalFovRad, STANDARD_PANINI_SHAPE, type PaniniShape } from "@foss-earth/renderer";
import { axisFovFromVertical, isFieldOfViewAxis, verticalFovForAxis, type FieldOfViewAxis } from "@foss-earth/engine";

export const REFERENCE_GATE_HEIGHT_MM = 24;
export const DEFAULT_FOV_DEG = 90;
export const DEFAULT_FOV_AXIS: FieldOfViewAxis = "larger";
export const DEFAULT_FOV_BOUNDS = { min: 10, max: 170 } as const;
export const FIXED_EV100_BOUNDS = { min: -12, max: 20 } as const;
export const EXPOSURE_COMPENSATION_BOUNDS = { min: -4, max: 4 } as const;

export const LENS_PRESETS = [
  { id: "wide", label: "Wide", fovDeg: 120 },
  { id: "default", label: "Default", fovDeg: DEFAULT_FOV_DEG },
  { id: "tight", label: "Tight", fovDeg: 24 },
] as const;

/** The sides Field of view can be measured along, in the order the Camera tab offers them. */
export const FOV_AXIS_CHOICES: readonly { id: FieldOfViewAxis; label: string }[] = [
  { id: "vertical", label: "Vertical" },
  { id: "horizontal", label: "Horizontal" },
  { id: "smaller", label: "Smaller" },
  { id: "larger", label: "Larger" },
  { id: "average", label: "Average" },
];

/** The two Panini settings worth comparing by hand against rectilinear. */
export const PANINI_PICKS = [
  { id: "mild", label: "Try mild (0.15 · 0.25)", distance: 0.15, verticalCompensation: 0.25 },
  { id: "stronger", label: "Try stronger (0.3 · 0.5)", distance: 0.3, verticalCompensation: 0.5 },
] as const;

export type LensPresetId = (typeof LENS_PRESETS)[number]["id"] | "custom";

export interface CameraExposureState {
  /** Applied EV100 from the sky model, or null when the sky model is off or not yet computed. */
  ev100: number | null;
  /** Metered EV100 before adaptation or range clamping, if available. */
  meteredEv100: number | null;
  /** Adapted EV100 before range clamping, if available. */
  adaptedEv100?: number | null;
  /** Non-null when metered exposure stopped at the dark or bright end of its range. */
  exposureHeld: "dark" | "bright" | null;
  /** White luminance before compensation (cd/m²), or null when the sky model is off. */
  whiteLuminance: number | null;
  /** Live lens flare status from the sky runtime, if available. */
  lensFlare?: LensFlareState | null;
  /** Photometric exposure pipeline, tone-mapping, and adaptation telemetry, if available. */
  exposure?: SkyExposureTelemetry | null;
}

export interface CameraLensState {
  /** Active projection vertical FOV in degrees, or null when unavailable. */
  activeFovDeg: number | null;
  /** Active viewport aspect ratio (width / height), or null when unavailable. */
  viewportAspect: number | null;
  /** Set when an external lease, panorama, overview, or XR session overrides FOV. */
  overrideReason: string | null;
}

export interface CameraPanelUiPorts {
  createSectionsElement: typeof createSectionsElement;
  createChoiceGroup?: typeof defaultCreateChoiceGroup;
  checkChoice?: typeof defaultCheckChoice;
  createChoiceNote?: typeof defaultCreateChoiceNote;
  createParameterControl?: typeof defaultCreateParameterControl;
}

export interface CameraPanelOptions {
  document: Document;
  ui: CameraPanelUiPorts;
  refresh: { subscribe(listener: () => void): () => void };
  panelStorage?: SettingsStorage | null;
  settings: SettingsRegistry;
  getExposureState?: () => CameraExposureState | null;
  getLensState?: () => CameraLensState | null;
  openSky?: () => void;
  openControls?: () => void;
}

export interface CameraPanelHandle {
  element: HTMLElement;
  destroy(): void;
}

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const PRESET_FOV_TOLERANCE_DEG = 0.15;
const PRESET_EV_TOLERANCE = 0.05;
/** How long the eye or camera takes to adjust; shown in the Exposure section itself, not under Metering. */
const ADAPTATION_PARAMETER_IDS = ["sky.exposure.adaptUpSec", "sky.exposure.adaptDownSec"] as const;
/** One-click adaptation speeds: the settle time, in seconds, of a ten-stop change brightening / darkening. */
const ADAPTATION_SPEEDS = [
  { id: "instant", label: "Instant", up: 0, down: 0 },
  { id: "fast", label: "Fast", up: 0.3, down: 0.5 },
  { id: "smooth", label: "Smooth", up: 0.7, down: 1.5 },
  { id: "realistic", label: "Realistic eye", up: 1.2, down: 5 },
] as const;
const ADAPTATION_SPEED_TOLERANCE_S = 0.02;
const METERING_PARAMETER_IDS = [
  "sky.exposure.meterPolicy",
  "sky.exposure.meterRange",
  "sky.exposure.adaptation",
  "sky.exposure.highlightHeadroom",
  "sky.exposure.nakaExponent",
  "sky.exposure.scotopicStrength",
  "sky.exposure.meterHz",
  "sky.exposure.groundMeterAltitude",
] as const;

const WATCHED_PARAMETER_IDS = new Set<string>([
  "sky.model",
  "sky.exposure.preset",
  "sky.exposure.pipeline",
  "sky.exposure.toneOperator",
  "sky.exposure.meterPattern",
  "sky.exposure.mode",
  "sky.exposure.ev100",
  "sky.exposure.lensFlare",
  "renderer.exposureEV",
  "camera.fieldOfView",
  "camera.fieldOfView.axis",
  "camera.projection",
  "camera.panini.method",
  "camera.panini.distance",
  "camera.panini.verticalCompensation",
  ...ADAPTATION_PARAMETER_IDS,
  ...METERING_PARAMETER_IDS,
]);

let nextInstanceId = 0;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

/** Vertical FOV in degrees to equivalent focal length in mm for a 24 mm reference gate height. */
export function vfovDegToFocalLengthMm(vfovDeg: number, gateHeightMm = REFERENCE_GATE_HEIGHT_MM): number {
  const halfRad = (vfovDeg * DEG_TO_RAD) / 2;
  return gateHeightMm / (2 * Math.tan(halfRad));
}

/** Focal length in mm (24 mm reference gate height) to vertical FOV in degrees. */
export function focalLengthMmToVfovDeg(focalLengthMm: number, gateHeightMm = REFERENCE_GATE_HEIGHT_MM): number {
  if (!(focalLengthMm > 0)) return DEFAULT_FOV_BOUNDS.max;
  return 2 * Math.atan(gateHeightMm / (2 * focalLengthMm)) * RAD_TO_DEG;
}

/** Horizontal FOV in degrees derived from vertical FOV and viewport width / height aspect ratio. */
export function vfovDegToHfovDeg(vfovDeg: number, viewportAspect: number): number {
  const halfRad = (vfovDeg * DEG_TO_RAD) / 2;
  return 2 * Math.atan(viewportAspect * Math.tan(halfRad)) * RAD_TO_DEG;
}

/**
 * Vertical angle Panini shows down the middle of the screen, in degrees, for a
 * view of this vertical FOV and aspect. The warp keeps the horizontal FOV and
 * gives up some of the top and bottom, more as its strength grows. Null where
 * it has no view to give.
 */
export function paniniMiddleVfovDeg(vfovDeg: number, viewportAspect: number, shape: PaniniShape = STANDARD_PANINI_SHAPE): number | null {
  const projection = paniniFromHorizontalFov(vfovDegToHfovDeg(vfovDeg, viewportAspect) * DEG_TO_RAD, viewportAspect, shape);
  return projection ? paniniMiddleVerticalFovRad(projection) * RAD_TO_DEG : null;
}

/** The side the field of view setting is measured along. */
function readFovAxis(settings: SettingsRegistry): FieldOfViewAxis {
  const axis = settings.has("camera.fieldOfView.axis") ? settings.get("camera.fieldOfView.axis") : "vertical";
  return isFieldOfViewAxis(axis) ? axis : "vertical";
}

/** The vertical FOV in degrees a field of view setting gives along `axis` for this aspect (1 when unknown). */
export function configuredVfovDeg(fovDeg: number, axis: FieldOfViewAxis, viewportAspect: number | null | undefined): number {
  return verticalFovForAxis(fovDeg * DEG_TO_RAD, axis, viewportAspect ?? 1) * RAD_TO_DEG;
}

/** The Panini strength and vertical compensation the settings hold. */
function readPaniniShape(settings: SettingsRegistry): PaniniShape {
  return clampPaniniShape({
    distance: readNumberSetting(settings, "camera.panini.distance", STANDARD_PANINI_SHAPE.distance),
    verticalCompensation: readNumberSetting(settings, "camera.panini.verticalCompensation", STANDARD_PANINI_SHAPE.verticalCompensation),
  });
}

/** Returns the matching lens preset id for a vertical FOV, or `"custom"` when none matches. */
export function matchLensPreset(vfovDeg: number): LensPresetId {
  for (const preset of LENS_PRESETS) {
    if (Math.abs(vfovDeg - preset.fovDeg) <= PRESET_FOV_TOLERANCE_DEG) return preset.id;
  }
  return "custom";
}

function formatLuminance(value: number): string {
  return value >= 100
    ? Math.round(value).toLocaleString("en-US")
    : value === 0 ? "0" : Number(value.toPrecision(2)).toString();
}

function formatFixedNumber(value: number, decimals: number): string {
  const fixed = value.toFixed(decimals);
  return fixed === `-0.${"0".repeat(decimals)}` || fixed === "-0" ? (0).toFixed(decimals) : fixed;
}

function readNumberSetting(settings: SettingsRegistry, id: string, fallback: number): number {
  if (!settings.has(id)) return fallback;
  const value = settings.get(id);
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readDefaultNumber(settings: SettingsRegistry, id: string, fallback: number): number {
  if (!settings.has(id)) return fallback;
  const value = settings.inspect(id).defaultValue;
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readNumberBounds(settings: SettingsRegistry, id: string, fallback: { min: number; max: number }): { min: number; max: number } {
  if (!settings.has(id)) return fallback;
  const bounds = settings.inspect(id).bounds;
  return bounds && Number.isFinite(bounds.min) && Number.isFinite(bounds.max) ? bounds : fallback;
}

function isAtDefaultNumber(settings: SettingsRegistry, id: string, value: number, fallbackDefault: number): boolean {
  const def = readDefaultNumber(settings, id, fallbackDefault);
  return Math.abs(value - def) < 1e-4;
}

interface SliderNumericRowOptions {
  document: Document;
  controlId: string;
  parameterId?: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  decimals: number;
  ariaLabel?: string;
  note?: string;
  onValue(value: number): void;
  onReset(): void;
}

interface SliderNumericRowHandle {
  element: HTMLElement;
  sync(value: number, options: { canReset: boolean; forceNumber?: boolean }): void;
  setVisible(visible: boolean): void;
  destroy(): void;
}

function createSliderNumericRow(options: SliderNumericRowOptions): SliderNumericRowHandle {
  const { document, min, max, step, decimals } = options;
  const inputId = `foss-earth-camera-${options.controlId}-${++nextInstanceId}`;
  const element = document.createElement("div");
  element.className = "foss-earth-choices foss-earth-camera-control";
  element.dataset.cameraControl = options.controlId;
  if (options.parameterId) element.dataset.parameter = options.parameterId;
  element.style.cssText = "display:grid;gap:4px;min-width:0";

  const header = document.createElement("div");
  header.className = "foss-earth-parameter__header";
  header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap";

  const label = document.createElement("label");
  label.className = "foss-earth-choices__heading";
  label.htmlFor = inputId;
  label.textContent = options.label;
  label.style.cssText = "flex:1 1 auto;min-width:0";

  const valueGroup = document.createElement("div");
  valueGroup.style.cssText = "display:flex;align-items:center;gap:4px;flex:0 0 auto";

  const numberInput = document.createElement("input");
  numberInput.type = "number";
  numberInput.id = inputId;
  numberInput.className = "foss-earth-parameter__field";
  numberInput.min = String(min);
  numberInput.max = String(max);
  numberInput.step = String(step);
  numberInput.dataset.cameraNumber = "";
  numberInput.setAttribute("aria-label", `${options.ariaLabel ?? options.label} (${options.unit})`);
  numberInput.style.cssText = "width:5.5em;text-align:right";

  const unitSpan = document.createElement("span");
  unitSpan.className = "foss-earth-parameter__label-unit";
  unitSpan.textContent = options.unit;

  const resetButton = document.createElement("button");
  resetButton.type = "button";
  resetButton.className = "foss-earth-choice foss-earth-parameter__action";
  resetButton.textContent = "Reset";
  resetButton.dataset.cameraReset = "";
  resetButton.setAttribute("aria-label", `Reset ${options.ariaLabel ?? options.label} to default`);

  valueGroup.append(numberInput, unitSpan, resetButton);
  header.append(label, valueGroup);

  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = String(min);
  slider.max = String(max);
  slider.step = String(step);
  slider.dataset.cameraSlider = "";
  slider.setAttribute("aria-label", `${options.ariaLabel ?? options.label} slider`);
  slider.style.cssText = "width:100%;margin:0";

  element.append(header, slider);

  if (options.note) {
    const note = document.createElement("p");
    note.className = "foss-earth-choices__note";
    note.textContent = options.note;
    note.style.cssText = "margin:0";
    element.append(note);
  }

  let visible = true;
  let lastCanReset = false;
  let lastValue = min;

  const onSliderInput = (): void => {
    const parsed = Number.parseFloat(slider.value);
    if (!Number.isFinite(parsed)) return;
    options.onValue(clamp(parsed, min, max));
  };

  const onNumberInput = (): void => {
    const parsed = Number.parseFloat(numberInput.value);
    if (!Number.isFinite(parsed)) return;
    if (parsed >= min && parsed <= max) options.onValue(parsed);
  };

  const onNumberChange = (): void => {
    const parsed = Number.parseFloat(numberInput.value);
    if (!Number.isFinite(parsed)) {
      numberInput.value = formatFixedNumber(lastValue, decimals);
      return;
    }
    const clamped = clamp(parsed, min, max);
    numberInput.value = formatFixedNumber(clamped, decimals);
    options.onValue(clamped);
  };

  const onResetClick = (): void => {
    options.onReset();
  };

  slider.addEventListener("input", onSliderInput);
  numberInput.addEventListener("input", onNumberInput);
  numberInput.addEventListener("change", onNumberChange);
  resetButton.addEventListener("click", onResetClick);

  return {
    element,
    sync(value: number, syncOptions: { canReset: boolean; forceNumber?: boolean }): void {
      lastValue = value;
      lastCanReset = syncOptions.canReset;
      slider.value = formatFixedNumber(clamp(value, min, max), decimals);
      if (syncOptions.forceNumber || document.activeElement !== numberInput) {
        numberInput.value = formatFixedNumber(value, decimals);
      }
      resetButton.disabled = !visible || !lastCanReset;
    },
    setVisible(nextVisible: boolean): void {
      visible = nextVisible;
      element.hidden = !nextVisible;
      slider.disabled = !nextVisible;
      numberInput.disabled = !nextVisible;
      resetButton.disabled = !nextVisible || !lastCanReset;
    },
    destroy(): void {
      slider.removeEventListener("input", onSliderInput);
      numberInput.removeEventListener("input", onNumberInput);
      numberInput.removeEventListener("change", onNumberChange);
      resetButton.removeEventListener("click", onResetClick);
    },
  };
}

function formatExposureReadout(settings: SettingsRegistry, state: CameraExposureState | null): string {
  const skyOff = settings.has("sky.model") && settings.get("sky.model") === "off";
  if (state && state.ev100 !== null && Number.isFinite(state.ev100)) {
    const parts: string[] = [`Applied EV100 ${formatFixedNumber(state.ev100, 1)}`];
    if (state.exposureHeld === "dark") parts.push("held at dark limit");
    else if (state.exposureHeld === "bright") parts.push("held at bright limit");
    if (state.whiteLuminance !== null && Number.isFinite(state.whiteLuminance)) {
      parts.push(`White ${formatLuminance(state.whiteLuminance)} cd/m²`);
    }
    if (state.meteredEv100 !== null && Number.isFinite(state.meteredEv100)) {
      parts.push(`Meter EV ${formatFixedNumber(state.meteredEv100, 1)}`);
    }
    if (state.exposure) {
      const exp = state.exposure;
      const pipeLabel = exp.pipeline === "hdr-gpu" ? "HDR GPU"
        : exp.pipeline === "ldr-gpu" ? "LDR GPU"
          : exp.pipeline === "analytical" ? "Analytical"
            : "Legacy";
      parts.push(exp.requestedPipeline !== exp.pipeline ? `${pipeLabel} (fallback from ${exp.requestedPipeline})` : pipeLabel);
      if (exp.pipeline === "hdr-gpu" || exp.pipeline === "ldr-gpu") {
        const opLabel = exp.toneOperator === "naka-rushton" ? "Naka-Rushton"
          : exp.toneOperator === "agx" ? "AgX"
            : exp.toneOperator === "pbr-neutral" ? "PBR Neutral"
              : "Linear";
        parts.push(opLabel);
      }
      if (exp.pipeline !== "legacy") {
        if (Number.isFinite(exp.activeShare)) parts.push(`${Math.round(exp.activeShare * 100)}% lit`);
        parts.push(exp.settled ? "settled" : `adapting → EV ${formatFixedNumber(exp.evTarget, 1)}`);
        if (exp.cost.rtBytes > 0) parts.push(`${(exp.cost.rtBytes / (1024 * 1024)).toFixed(1)} MB RT`);
      }
    }
    return parts.join(" · ");
  }
  const reading = settings.has("sky.exposure.mode") ? settings.getReading("sky.exposure.mode") : null;
  if (reading) return reading;
  if (skyOff) return "Sky model is off — exposure compensation still applies.";
  return "Waiting for sky exposure reading.";
}

function formatLensReadout(configuredVfov: number, lensState: CameraLensState | null, panini: PaniniShape | null): string {
  const parts: string[] = [];
  const active = lensState?.activeFovDeg;
  const hasActive = active !== null && active !== undefined && Number.isFinite(active);
  const effectiveVfovDeg = hasActive ? active : configuredVfov;
  const aspect = lensState?.viewportAspect;
  const hasAspect = aspect !== null && aspect !== undefined && Number.isFinite(aspect) && aspect > 0;
  parts.push(hasAspect
    ? `Vertical ${formatFixedNumber(effectiveVfovDeg, 1)}° · horizontal ${formatFixedNumber(vfovDegToHfovDeg(effectiveVfovDeg, aspect), 1)}°`
    : `Vertical ${formatFixedNumber(effectiveVfovDeg, 1)}°`);
  if (hasAspect && panini && !lensState?.overrideReason) {
    const middle = paniniMiddleVfovDeg(effectiveVfovDeg, aspect, panini);
    parts.push(middle === null ? "Panini has no view this wide" : `Panini shows ${formatFixedNumber(middle, 1)}° top to bottom in the middle`);
  }
  if (lensState?.overrideReason) parts.push(`overridden by ${lensState.overrideReason} (configured vertical ${formatFixedNumber(configuredVfov, 1)}°)`);
  else if (hasActive && Math.abs(active - configuredVfov) > 0.25) parts.push(`configured vertical ${formatFixedNumber(configuredVfov, 1)}°`);
  return parts.join(" · ");
}

function formatLensFlareReadout(settings: SettingsRegistry, state: LensFlareState | null | undefined): string {
  const skyModel = settings.has("sky.model") ? settings.get("sky.model") : null;
  const chosenMode = settings.has("sky.exposure.lensFlare") ? settings.get("sky.exposure.lensFlare") : "off";
  if (chosenMode === "off") return "Off (no GPU resources allocated).";
  if (skyModel !== null && skyModel !== "dome") return "Available when Sky model is Dome.";
  if (!state) return "Waiting for sky dome.";
  switch (state.status) {
    case "unsupported":
      return state.reason ?? "Unsupported on this renderer (needs WebGL 2 or WebGPU).";
    case "xr":
      return state.reason ?? "Off in XR.";
    case "error":
      return state.reason ? `Unavailable: ${state.reason}` : "Unavailable due to shader error.";
    case "pending":
      return "Preparing lens flare…";
    case "ready": {
      const sun = state.sources[0];
      if (sun && sun.visibleFraction > 0) {
        const pct = Math.round(sun.visibleFraction * 100);
        const stops = sun.stopsOverWhite !== null && Number.isFinite(sun.stopsOverWhite)
          ? ` · ${sun.stopsOverWhite >= 0 ? "+" : ""}${formatFixedNumber(sun.stopsOverWhite, 1)} stops`
          : "";
        return `Active · Sun ${pct}% visible${stops}`;
      }
      return "Ready (Sun outside view or occluded).";
    }
  }
}

/**
 * The contents of the Camera tab: Exposure (mode, scoped presets, live readout,
 * Fixed EV100, exposure compensation, collapsed Metering subsection) and Lens
 * (lens presets, linked Vertical FOV / 24 mm focal length, live projection
 * readout, projection, and lens flare).
 */
export function createCameraPanel(options: CameraPanelOptions): CameraPanelHandle {
  const { document, settings } = options;
  const createChoiceGroup = options.ui.createChoiceGroup ?? defaultCreateChoiceGroup;
  const checkChoice = options.ui.checkChoice ?? defaultCheckChoice;
  const createChoiceNote = options.ui.createChoiceNote ?? defaultCreateChoiceNote;
  const createParameterControl = options.ui.createParameterControl ?? defaultCreateParameterControl;
  const instanceId = ++nextInstanceId;
  let disposed = false;

  const stops: Array<() => void> = [];
  const parameterControls: ParameterControlHandle[] = [];

  const setManyAvailable = (values: Record<string, string | number>): void => {
    const filtered: Record<string, string | number> = {};
    for (const [id, value] of Object.entries(values)) {
      if (settings.has(id)) filtered[id] = value;
    }
    if (Object.keys(filtered).length > 0) settings.setMany(filtered);
  };

  // ── Section 1: Exposure ───────────────────────────────────────────
  const exposureBody = document.createElement("div");
  exposureBody.className = "foss-earth-camera-section";
  exposureBody.style.cssText = "display:grid;gap:8px;min-width:0";

  const createSettingChoiceControl = (
    parameterId: string,
    controlId: string,
    heading: string,
    fallbackChoices: readonly { id: string; label: string }[],
    disableChoiceId?: string,
  ): { group: HTMLElement; name: string } | null => {
    if (!settings.has(parameterId)) return null;
    const name = `foss-earth-camera-${controlId}-${instanceId}`;
    const registered = settings.inspect(parameterId).choices;
    const choices = registered.length > 0
      ? registered.map(choice => ({ id: choice.id, label: choice.label }))
      : fallbackChoices.map(choice => ({ ...choice }));
    const group = createChoiceGroup(name, heading, choices, document);
    group.dataset.cameraControl = controlId;
    group.dataset.parameter = parameterId;
    if (disableChoiceId) {
      const disabledRadio = group.querySelector<HTMLInputElement>(`input[name="${name}"][value="${disableChoiceId}"]`);
      if (disabledRadio) disabledRadio.disabled = true;
    }
    const onChange = (event: Event): void => {
      if (disposed) return;
      const target = event.target as HTMLInputElement | null;
      if (!target || target.name !== name) return;
      settings.set(parameterId, target.value);
    };
    group.addEventListener("change", onChange);
    stops.push(() => group.removeEventListener("change", onChange));
    return { group, name };
  };

  const exposurePresetChoice = createSettingChoiceControl(
    "sky.exposure.preset",
    "exposure-preset",
    "Preset",
    [
      { id: "auto", label: "Auto (Fast)" },
      { id: "human-eye", label: "Human Eye (Realistic)" },
      { id: "digital-camera", label: "Digital Camera (Auto)" },
      { id: "manual-camera", label: "Digital Camera (Manual)" },
      { id: "cartographic", label: "Cartographic / Map" },
      { id: "linear", label: "Photometric / Linear" },
      { id: "custom", label: "Custom" },
    ],
    "custom",
  );
  const exposurePipelineChoice = createSettingChoiceControl(
    "sky.exposure.pipeline",
    "exposure-pipeline",
    "Pipeline (A/B)",
    [
      { id: "hdr-gpu", label: "WebGPU HDR (FP16)" },
      { id: "ldr-gpu", label: "WebGPU LDR (8-bit)" },
      { id: "analytical", label: "Analytical (No RT)" },
      { id: "legacy", label: "Legacy (Incident)" },
    ],
  );
  const toneOperatorChoice = createSettingChoiceControl(
    "sky.exposure.toneOperator",
    "tone-operator",
    "Tone mapping",
    [
      { id: "naka-rushton", label: "Naka-Rushton (Perceptual)" },
      { id: "agx", label: "AgX (Filmic)" },
      { id: "pbr-neutral", label: "Khronos PBR Neutral" },
      { id: "linear", label: "Linear (Hard Clip)" },
    ],
  );
  const meterPatternChoice = createSettingChoiceControl(
    "sky.exposure.meterPattern",
    "meter-pattern",
    "Meter pattern",
    [
      { id: "fovea", label: "Foveal (Eye)" },
      { id: "matrix", label: "Matrix (Evaluative)" },
      { id: "spot", label: "Spot (20%)" },
      { id: "average", label: "Average" },
    ],
  );

  const exposureModeName = `foss-earth-camera-exposure-mode-${instanceId}`;
  const exposureModeGroup = createChoiceGroup(
    exposureModeName,
    "Mode",
    [
      { id: "metered", label: "Metered" },
      { id: "fixed", label: "Fixed" },
    ],
    document,
  );
  exposureModeGroup.dataset.cameraControl = "exposure-mode";
  exposureModeGroup.dataset.parameter = "sky.exposure.mode";
  const onExposureModeChange = (event: Event): void => {
    if (disposed) return;
    const target = event.target as HTMLInputElement | null;
    if (!target || target.name !== exposureModeName) return;
    if (settings.has("sky.exposure.mode")) settings.set("sky.exposure.mode", target.value);
  };
  exposureModeGroup.addEventListener("change", onExposureModeChange);
  stops.push(() => exposureModeGroup.removeEventListener("change", onExposureModeChange));

  // Quick scoped exposure presets.
  const exposurePresetsRow = document.createElement("div");
  exposurePresetsRow.className = "foss-earth-choices foss-earth-camera-presets";
  exposurePresetsRow.dataset.cameraExposurePresets = "";
  exposurePresetsRow.style.cssText = "display:flex;flex-wrap:wrap;gap:4px";

  const exposurePresetSpecs = [
    {
      id: "metered-default",
      label: "Metered default",
      apply: () => setManyAvailable({ "sky.exposure.mode": "metered", "renderer.exposureEV": 0 }),
      matches: (mode: string, _ev100: number, comp: number) => mode === "metered" && Math.abs(comp) < PRESET_EV_TOLERANCE,
    },
    {
      id: "fixed-daylight",
      label: "Fixed daylight · EV 15",
      apply: () => setManyAvailable({ "sky.exposure.mode": "fixed", "sky.exposure.ev100": 15, "renderer.exposureEV": 0 }),
      matches: (mode: string, ev100: number, comp: number) =>
        mode === "fixed" && Math.abs(ev100 - 15) < PRESET_EV_TOLERANCE && Math.abs(comp) < PRESET_EV_TOLERANCE,
    },
    {
      id: "fixed-night",
      label: "Fixed night · EV 1",
      apply: () => setManyAvailable({ "sky.exposure.mode": "fixed", "sky.exposure.ev100": 1, "renderer.exposureEV": 0 }),
      matches: (mode: string, ev100: number, comp: number) =>
        mode === "fixed" && Math.abs(ev100 - 1) < PRESET_EV_TOLERANCE && Math.abs(comp) < PRESET_EV_TOLERANCE,
    },
  ] as const;

  const exposurePresetButtons = exposurePresetSpecs.map(spec => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "foss-earth-choice foss-earth-parameter__action";
    button.textContent = spec.label;
    button.dataset.exposurePreset = spec.id;
    button.setAttribute("aria-pressed", "false");
    const onClick = (): void => {
      if (!disposed) spec.apply();
    };
    button.addEventListener("click", onClick);
    stops.push(() => button.removeEventListener("click", onClick));
    exposurePresetsRow.append(button);
    return { spec, button };
  });

  // Live exposure readout.
  const exposureReadout = createChoiceNote("", document);
  exposureReadout.dataset.cameraExposureReadout = "";
  exposureReadout.setAttribute("role", "status");
  exposureReadout.setAttribute("aria-live", "polite");
  exposureReadout.style.cssText = "margin:0";

  // Fixed EV100 paired slider + numeric input + Reset (shown/enabled in Fixed mode).
  const fixedEvBounds = readNumberBounds(settings, "sky.exposure.ev100", { ...FIXED_EV100_BOUNDS });
  const fixedEvControl = createSliderNumericRow({
    document,
    controlId: "fixed-ev100",
    parameterId: "sky.exposure.ev100",
    label: "Fixed EV100",
    unit: "EV",
    min: fixedEvBounds.min,
    max: fixedEvBounds.max,
    step: 0.1,
    decimals: 1,
    onValue: value => {
      if (settings.has("sky.exposure.ev100")) settings.set("sky.exposure.ev100", roundTo(value, 1));
    },
    onReset: () => {
      if (settings.has("sky.exposure.ev100")) settings.reset("sky.exposure.ev100");
    },
  });
  stops.push(() => fixedEvControl.destroy());

  // Exposure compensation paired slider + numeric input + Reset (always visible).
  const compensationControl = createSliderNumericRow({
    document,
    controlId: "exposure-compensation",
    parameterId: "renderer.exposureEV",
    label: "Exposure compensation",
    unit: "EV",
    min: EXPOSURE_COMPENSATION_BOUNDS.min,
    max: EXPOSURE_COMPENSATION_BOUNDS.max,
    step: 0.1,
    decimals: 1,
    onValue: value => {
      if (settings.has("renderer.exposureEV")) settings.set("renderer.exposureEV", roundTo(value, 1));
    },
    onReset: () => {
      if (settings.has("renderer.exposureEV")) settings.reset("renderer.exposureEV");
    },
  });
  stops.push(() => compensationControl.destroy());

  // Adaptation speed: how long the eye or camera takes to adjust, always one glance away.
  const adaptationBlock = document.createElement("div");
  adaptationBlock.className = "foss-earth-camera-adaptation";
  adaptationBlock.dataset.cameraAdaptation = "";
  adaptationBlock.style.cssText = "display:grid;gap:6px;min-width:0";
  const adaptationTitle = createChoiceNote("Adaptation speed — seconds a ten-stop change takes to settle.", document);
  adaptationTitle.style.cssText = "margin:0";
  const adaptationRow = document.createElement("div");
  adaptationRow.className = "foss-earth-choices foss-earth-camera-presets";
  adaptationRow.dataset.cameraAdaptationSpeeds = "";
  adaptationRow.style.cssText = "display:flex;flex-wrap:wrap;gap:4px";
  const adaptationButtons = ADAPTATION_SPEEDS.map(speed => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "foss-earth-choice foss-earth-parameter__action";
    button.textContent = speed.label;
    button.dataset.adaptationSpeed = speed.id;
    button.setAttribute("aria-pressed", "false");
    const onClick = (): void => {
      if (!disposed) {
        setManyAvailable({ "sky.exposure.adaptUpSec": speed.up, "sky.exposure.adaptDownSec": speed.down });
      }
    };
    button.addEventListener("click", onClick);
    stops.push(() => button.removeEventListener("click", onClick));
    adaptationRow.append(button);
    return { speed, button };
  });
  adaptationBlock.append(adaptationTitle, adaptationRow);
  for (const id of ADAPTATION_PARAMETER_IDS) {
    if (!settings.has(id)) continue;
    const control = createParameterControl(settings, id, document);
    parameterControls.push(control);
    adaptationBlock.append(control.element);
  }

  // Collapsed "Metering" subsection (<details>, closed by default).
  const meteringDetails = document.createElement("details");
  meteringDetails.className = "foss-earth-panel-section";
  meteringDetails.dataset.cameraSubsection = "metering";
  meteringDetails.open = false;

  const meteringSummary = document.createElement("summary");
  meteringSummary.className = "foss-earth-panel-section__title";
  meteringSummary.textContent = "Metering";

  const meteringBody = document.createElement("div");
  meteringBody.className = "foss-earth-panel-section__body";
  meteringBody.style.cssText = "display:grid;gap:6px";

  const meteringNote = createChoiceNote("", document);
  meteringNote.dataset.cameraMeteringNote = "";
  meteringNote.hidden = true;
  meteringBody.append(meteringNote);

  for (const id of METERING_PARAMETER_IDS) {
    if (!settings.has(id)) continue;
    const control = createParameterControl(settings, id, document);
    parameterControls.push(control);
    meteringBody.append(control.element);
  }

  if (options.openSky) {
    const openSky = options.openSky;
    const skyLinkRow = document.createElement("div");
    skyLinkRow.className = "foss-earth-choices";
    skyLinkRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap";
    const skyLinkNote = createChoiceNote("Atmosphere, stars, and sky model live in Sky.", document);
    skyLinkNote.style.cssText = "margin:0;flex:1 1 auto";
    const skyLinkButton = document.createElement("button");
    skyLinkButton.type = "button";
    skyLinkButton.className = "foss-earth-choice foss-earth-parameter__action";
    skyLinkButton.textContent = "Open Sky";
    skyLinkButton.dataset.cameraAction = "open-sky";
    const onOpenSky = (): void => { if (!disposed) openSky(); };
    skyLinkButton.addEventListener("click", onOpenSky);
    stops.push(() => skyLinkButton.removeEventListener("click", onOpenSky));
    skyLinkRow.append(skyLinkNote, skyLinkButton);
    meteringBody.append(skyLinkRow);
  }

  meteringDetails.append(meteringSummary, meteringBody);
  exposureBody.append(
    ...(exposurePresetChoice ? [exposurePresetChoice.group] : []),
    ...(exposurePipelineChoice ? [exposurePipelineChoice.group] : []),
    exposureModeGroup,
    adaptationBlock,
    ...(toneOperatorChoice ? [toneOperatorChoice.group] : []),
    ...(meterPatternChoice ? [meterPatternChoice.group] : []),
    exposurePresetsRow,
    exposureReadout,
    fixedEvControl.element,
    compensationControl.element,
    meteringDetails,
  );

  // ── Section 2: Lens ───────────────────────────────────────────────
  const lensBody = document.createElement("div");
  lensBody.className = "foss-earth-camera-section";
  lensBody.style.cssText = "display:grid;gap:8px;min-width:0";

  const fovBounds = readNumberBounds(settings, "camera.fieldOfView", { ...DEFAULT_FOV_BOUNDS });
  const minFocalMm = roundTo(vfovDegToFocalLengthMm(fovBounds.max), 1);
  const maxFocalMm = roundTo(vfovDegToFocalLengthMm(fovBounds.min), 1);

  const lensPresetName = `foss-earth-camera-lens-preset-${instanceId}`;
  const lensPresetGroup = createChoiceGroup(
    lensPresetName,
    "Preset",
    [
      ...LENS_PRESETS.map(preset => ({ id: preset.id, label: `${preset.label} (${formatFixedNumber(preset.fovDeg, preset.fovDeg % 1 ? 1 : 0)}°)`, shortLabel: preset.label })),
      { id: "custom", label: "Custom" },
    ],
    document,
  );
  lensPresetGroup.dataset.cameraControl = "lens-preset";
  const customPresetRadio = lensPresetGroup.querySelector<HTMLInputElement>(`input[name="${lensPresetName}"][value="custom"]`);
  if (customPresetRadio) customPresetRadio.disabled = true;

  const setFovDeg = (fovDeg: number): void => {
    if (!settings.has("camera.fieldOfView")) return;
    settings.set("camera.fieldOfView", roundTo(clamp(fovDeg, fovBounds.min, fovBounds.max), 2));
  };

  const resetFov = (): void => {
    if (settings.has("camera.fieldOfView")) settings.reset("camera.fieldOfView");
  };

  const onLensPresetChange = (event: Event): void => {
    if (disposed) return;
    const target = event.target as HTMLInputElement | null;
    if (!target || target.name !== lensPresetName) return;
    const preset = LENS_PRESETS.find(item => item.id === target.value);
    if (!preset) return;
    const def = readDefaultNumber(settings, "camera.fieldOfView", DEFAULT_FOV_DEG);
    if (Math.abs(def - preset.fovDeg) <= PRESET_FOV_TOLERANCE_DEG) resetFov();
    else setFovDeg(preset.fovDeg);
  };
  lensPresetGroup.addEventListener("change", onLensPresetChange);
  stops.push(() => lensPresetGroup.removeEventListener("change", onLensPresetChange));

  /** The world view's width / height, or null before it is known. */
  const lensAspect = (state: CameraLensState | null = options.getLensState?.() ?? null): number | null => {
    const aspect = state?.viewportAspect;
    return aspect !== null && aspect !== undefined && Number.isFinite(aspect) && aspect > 0 ? aspect : null;
  };

  // Field of view paired slider + numeric input + Reset, measured along the axis chosen below it.
  const vfovControl = createSliderNumericRow({
    document,
    controlId: "vfov",
    parameterId: "camera.fieldOfView",
    label: "Field of view",
    unit: "°",
    min: fovBounds.min,
    max: fovBounds.max,
    step: 0.1,
    decimals: 1,
    onValue: value => setFovDeg(value),
    onReset: resetFov,
  });
  stops.push(() => vfovControl.destroy());

  // Linked focal length (24 mm reference gate height) paired slider + numeric input + Reset.
  const focalControl = createSliderNumericRow({
    document,
    controlId: "focal-length",
    label: "Focal length",
    ariaLabel: "Focal length (24 mm reference gate height)",
    unit: "mm",
    min: minFocalMm,
    max: maxFocalMm,
    step: 0.1,
    decimals: 1,
    note: "24 mm reference gate height.",
    onValue: focalMm => {
      const vfovRad = focalLengthMmToVfovDeg(focalMm) * DEG_TO_RAD;
      setFovDeg(axisFovFromVertical(vfovRad, readFovAxis(settings), lensAspect() ?? 1) * RAD_TO_DEG);
    },
    onReset: resetFov,
  });
  stops.push(() => focalControl.destroy());

  // Which side of the picture the field of view measures.
  let fovAxisName: string | null = null;
  let fovAxisGroup: HTMLElement | null = null;
  if (settings.has("camera.fieldOfView.axis")) {
    fovAxisName = `foss-earth-camera-fov-axis-${instanceId}`;
    fovAxisGroup = createChoiceGroup(fovAxisName, "Measured along", FOV_AXIS_CHOICES.map(choice => ({ ...choice })), document);
    fovAxisGroup.dataset.cameraControl = "fov-axis";
    fovAxisGroup.dataset.parameter = "camera.fieldOfView.axis";
    const activeAxisName = fovAxisName;
    const onAxisChange = (event: Event): void => {
      if (disposed) return;
      const target = event.target as HTMLInputElement | null;
      if (!target || target.name !== activeAxisName) return;
      settings.set("camera.fieldOfView.axis", target.value);
    };
    fovAxisGroup.addEventListener("change", onAxisChange);
    stops.push(() => fovAxisGroup?.removeEventListener("change", onAxisChange));
  }

  // Live projection readout (vertical and horizontal FOV, Panini's middle, override notice).
  const lensReadout = createChoiceNote("", document);
  lensReadout.dataset.cameraLensReadout = "";
  lensReadout.setAttribute("role", "status");
  lensReadout.setAttribute("aria-live", "polite");
  lensReadout.style.cssText = "margin:0";

  lensBody.append(lensPresetGroup, vfovControl.element, ...(fovAxisGroup ? [fovAxisGroup] : []), focalControl.element, lensReadout);

  // Projection: rectilinear, or Panini over the same width of view, drawn by geometry or by a warp pass.
  const paniniPickButtons: { pick: (typeof PANINI_PICKS)[number]; button: HTMLButtonElement }[] = [];
  let projectionName: string | null = null;
  let projectionGroup: HTMLElement | null = null;
  let methodName: string | null = null;
  let methodGroup: HTMLElement | null = null;
  if (settings.has("camera.projection")) {
    projectionName = `foss-earth-camera-projection-${instanceId}`;
    projectionGroup = createChoiceGroup(projectionName, "Projection", [
      { id: "rectilinear", label: "Rectilinear" },
      { id: "panini", label: "Panini" },
    ], document);
    projectionGroup.dataset.cameraControl = "projection";
    projectionGroup.dataset.parameter = "camera.projection";
    const activeProjectionName = projectionName;
    const onProjectionChange = (event: Event): void => {
      if (disposed) return;
      const target = event.target as HTMLInputElement | null;
      if (!target || target.name !== activeProjectionName) return;
      settings.set("camera.projection", target.value);
    };
    projectionGroup.addEventListener("change", onProjectionChange);
    stops.push(() => projectionGroup?.removeEventListener("change", onProjectionChange));
    const projectionNote = createChoiceNote("Panini keeps the same width of view, enlarges the middle and shows less top to bottom. Geometry draws it at full detail with no extra pass; Warp bends a finished picture, softer and slower. Taps, pins and markers follow either.", document);
    projectionNote.style.cssText = "margin:0";
    lensBody.append(projectionGroup, projectionNote);
    if (settings.has("camera.panini.method")) {
      methodName = `foss-earth-camera-panini-method-${instanceId}`;
      methodGroup = createChoiceGroup(methodName, "Panini method", [
        { id: "geometry", label: "Geometry" },
        { id: "warp", label: "Warp" },
      ], document);
      methodGroup.dataset.cameraControl = "panini-method";
      methodGroup.dataset.parameter = "camera.panini.method";
      const activeMethodName = methodName;
      const onMethodChange = (event: Event): void => {
        if (disposed) return;
        const target = event.target as HTMLInputElement | null;
        if (!target || target.name !== activeMethodName) return;
        settings.set("camera.panini.method", target.value);
      };
      methodGroup.addEventListener("change", onMethodChange);
      stops.push(() => methodGroup?.removeEventListener("change", onMethodChange));
      lensBody.append(methodGroup);
    }
    if (settings.has("camera.panini.distance") && settings.has("camera.panini.verticalCompensation")) {
      const picks = document.createElement("div");
      picks.className = "foss-earth-choices";
      picks.style.cssText = "display:flex;gap:6px;flex-wrap:wrap";
      picks.dataset.cameraControl = "panini-picks";
      for (const pick of PANINI_PICKS) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "foss-earth-choice foss-earth-parameter__action";
        button.textContent = pick.label;
        button.dataset.paniniPick = pick.id;
        const onPick = (): void => {
          if (disposed) return;
          settings.setMany({
            "camera.projection": "panini",
            "camera.panini.distance": pick.distance,
            "camera.panini.verticalCompensation": pick.verticalCompensation,
          });
        };
        button.addEventListener("click", onPick);
        stops.push(() => button.removeEventListener("click", onPick));
        paniniPickButtons.push({ pick, button });
        picks.append(button);
      }
      lensBody.append(picks);
    }
    for (const id of ["camera.panini.distance", "camera.panini.verticalCompensation"]) {
      if (!settings.has(id)) continue;
      const control = createParameterControl(settings, id, document);
      control.element.dataset.cameraControl = id === "camera.panini.distance" ? "panini-strength" : "panini-compensation";
      parameterControls.push(control);
      lensBody.append(control.element);
    }
  }

  // Lens flare segmented choice + live capability/status readout.
  let lensFlareName: string | null = null;
  let lensFlareGroup: HTMLElement | null = null;
  let lensFlareStatus: HTMLParagraphElement | null = null;
  if (settings.has("sky.exposure.lensFlare")) {
    lensFlareName = `foss-earth-camera-lens-flare-${instanceId}`;
    const choices = settings.inspect("sky.exposure.lensFlare").choices;
    const flareChoices = choices.length > 0
      ? choices.map(choice => ({ id: choice.id, label: choice.label }))
      : [{ id: "off", label: "Off" }, { id: "flare", label: "Flare" }];
    lensFlareGroup = createChoiceGroup(lensFlareName, "Lens flare", flareChoices, document);
    lensFlareGroup.dataset.cameraControl = "lens-flare";
    lensFlareGroup.dataset.parameter = "sky.exposure.lensFlare";
    const activeFlareName = lensFlareName;
    const onLensFlareChange = (event: Event): void => {
      if (disposed) return;
      const target = event.target as HTMLInputElement | null;
      if (!target || target.name !== activeFlareName) return;
      settings.set("sky.exposure.lensFlare", target.value);
    };
    lensFlareGroup.addEventListener("change", onLensFlareChange);
    stops.push(() => lensFlareGroup?.removeEventListener("change", onLensFlareChange));

    lensFlareStatus = createChoiceNote("", document);
    lensFlareStatus.dataset.cameraLensFlareStatus = "";
    lensFlareStatus.style.cssText = "margin:0";
    lensBody.append(lensFlareGroup, lensFlareStatus);
  }

  if (options.openControls) {
    const openControls = options.openControls;
    const controlsLinkRow = document.createElement("div");
    controlsLinkRow.className = "foss-earth-choices";
    controlsLinkRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap";
    const controlsLinkNote = createChoiceNote("Navigation tilt and distance limits live in Controls.", document);
    controlsLinkNote.style.cssText = "margin:0;flex:1 1 auto";
    const controlsLinkButton = document.createElement("button");
    controlsLinkButton.type = "button";
    controlsLinkButton.className = "foss-earth-choice foss-earth-parameter__action";
    controlsLinkButton.textContent = "Open Controls";
    controlsLinkButton.dataset.cameraAction = "open-controls";
    const onOpenControls = (): void => { if (!disposed) openControls(); };
    controlsLinkButton.addEventListener("click", onOpenControls);
    stops.push(() => controlsLinkButton.removeEventListener("click", onOpenControls));
    controlsLinkRow.append(controlsLinkNote, controlsLinkButton);
    lensBody.append(controlsLinkRow);
  }

  // ── Assemble sections ─────────────────────────────────────────────
  const sections = options.ui.createSectionsElement([
    { id: "camera.exposure", title: "Exposure", element: exposureBody, defaultOpen: true },
    { id: "camera.lens", title: "Lens", element: lensBody, defaultOpen: true },
  ], { document, storage: options.panelStorage });

  const element = document.createElement("div");
  element.className = "foss-earth-camera-tab";
  element.append(sections.element);

  // ── Synchronisation ───────────────────────────────────────────────
  let shownFocalVfov = Number.NaN;
  const syncFocal = (vfovDeg: number, forceNumber: boolean): void => {
    shownFocalVfov = vfovDeg;
    const fovDeg = readNumberSetting(settings, "camera.fieldOfView", DEFAULT_FOV_DEG);
    focalControl.sync(vfovDegToFocalLengthMm(vfovDeg), { canReset: !isAtDefaultNumber(settings, "camera.fieldOfView", fovDeg, DEFAULT_FOV_DEG), forceNumber });
  };
  const syncLiveReadouts = (): void => {
    if (disposed) return;
    const exposureState = options.getExposureState?.() ?? null;
    const nextExposureText = formatExposureReadout(settings, exposureState);
    if (exposureReadout.textContent !== nextExposureText) exposureReadout.textContent = nextExposureText;

    const fovDeg = readNumberSetting(settings, "camera.fieldOfView", DEFAULT_FOV_DEG);
    const lensState = options.getLensState?.() ?? null;
    const configuredVfov = configuredVfovDeg(fovDeg, readFovAxis(settings), lensAspect(lensState));
    const panini = settings.has("camera.projection") && settings.get("camera.projection") === "panini" ? readPaniniShape(settings) : null;
    const nextLensText = formatLensReadout(configuredVfov, lensState, panini);
    if (lensReadout.textContent !== nextLensText) lensReadout.textContent = nextLensText;
    // The focal length follows the picture's shape for every axis but Vertical.
    if (configuredVfov !== shownFocalVfov) syncFocal(configuredVfov, false);

    if (lensFlareStatus) {
      const nextFlareText = formatLensFlareReadout(settings, exposureState?.lensFlare);
      if (lensFlareStatus.textContent !== nextFlareText) lensFlareStatus.textContent = nextFlareText;
    }

    for (const control of parameterControls) control.update();
  };

  const syncAll = (forceNumbers = false): void => {
    if (disposed) return;

    const mode = settings.has("sky.exposure.mode") && settings.get("sky.exposure.mode") === "fixed" ? "fixed" : "metered";
    checkChoice(exposureModeGroup, exposureModeName, mode);
    const pipeline = settings.has("sky.exposure.pipeline") ? String(settings.get("sky.exposure.pipeline")) : "hdr-gpu";
    if (exposurePresetChoice && settings.has("sky.exposure.preset")) {
      const presetVal = settings.get("sky.exposure.preset");
      checkChoice(exposurePresetChoice.group, exposurePresetChoice.name, typeof presetVal === "string" ? presetVal : null);
    }
    if (exposurePipelineChoice && settings.has("sky.exposure.pipeline")) {
      checkChoice(exposurePipelineChoice.group, exposurePipelineChoice.name, pipeline);
    }
    if (toneOperatorChoice && settings.has("sky.exposure.toneOperator")) {
      const toneVal = settings.get("sky.exposure.toneOperator");
      checkChoice(toneOperatorChoice.group, toneOperatorChoice.name, typeof toneVal === "string" ? toneVal : null);
      toneOperatorChoice.group.hidden = pipeline === "legacy" || pipeline === "analytical";
    }
    if (meterPatternChoice && settings.has("sky.exposure.meterPattern")) {
      const patternVal = settings.get("sky.exposure.meterPattern");
      checkChoice(meterPatternChoice.group, meterPatternChoice.name, typeof patternVal === "string" ? patternVal : null);
      meterPatternChoice.group.hidden = pipeline === "legacy" || mode === "fixed";
    }

    const fixedEv = readNumberSetting(settings, "sky.exposure.ev100", 9.7);
    const compEv = readNumberSetting(settings, "renderer.exposureEV", 0);

    for (const { spec, button } of exposurePresetButtons) {
      const active = spec.matches(mode, fixedEv, compEv);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }

    adaptationBlock.hidden = mode === "fixed" || !settings.has("sky.exposure.adaptUpSec");
    const adaptUp = readNumberSetting(settings, "sky.exposure.adaptUpSec", 0.3);
    const adaptDown = readNumberSetting(settings, "sky.exposure.adaptDownSec", 0.5);
    for (const { speed, button } of adaptationButtons) {
      const active = Math.abs(adaptUp - speed.up) <= ADAPTATION_SPEED_TOLERANCE_S
        && Math.abs(adaptDown - speed.down) <= ADAPTATION_SPEED_TOLERANCE_S;
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }

    fixedEvControl.setVisible(mode === "fixed");
    fixedEvControl.sync(fixedEv, {
      canReset: !isAtDefaultNumber(settings, "sky.exposure.ev100", fixedEv, 9.7),
      forceNumber: forceNumbers,
    });

    compensationControl.sync(compEv, {
      canReset: !isAtDefaultNumber(settings, "renderer.exposureEV", compEv, 0),
      forceNumber: forceNumbers,
    });

    const skyOff = settings.has("sky.model") && settings.get("sky.model") === "off";
    const meteringMessage = skyOff
      ? "Metering applies when the Sky model is on."
      : mode === "fixed"
        ? "Metering applies in Metered exposure mode."
        : "";
    meteringNote.hidden = meteringMessage.length === 0;
    if (meteringNote.textContent !== meteringMessage) meteringNote.textContent = meteringMessage;

    const fovDeg = readNumberSetting(settings, "camera.fieldOfView", DEFAULT_FOV_DEG);
    const fovModified = !isAtDefaultNumber(settings, "camera.fieldOfView", fovDeg, DEFAULT_FOV_DEG);
    if (fovAxisGroup && fovAxisName) checkChoice(fovAxisGroup, fovAxisName, readFovAxis(settings));

    if (projectionGroup && projectionName && settings.has("camera.projection")) {
      const projection = settings.get("camera.projection");
      checkChoice(projectionGroup, projectionName, typeof projection === "string" ? projection : null);
    }
    if (methodGroup && methodName && settings.has("camera.panini.method")) {
      const method = settings.get("camera.panini.method");
      checkChoice(methodGroup, methodName, typeof method === "string" ? method : null);
    }

    const shape = readPaniniShape(settings);
    const warped = settings.has("camera.projection") && settings.get("camera.projection") === "panini";
    for (const { pick, button } of paniniPickButtons) {
      const active = warped && Math.abs(shape.distance - pick.distance) < 1e-6
        && Math.abs(shape.verticalCompensation - pick.verticalCompensation) < 1e-6;
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }

    checkChoice(lensPresetGroup, lensPresetName, matchLensPreset(fovDeg));
    vfovControl.sync(fovDeg, { canReset: fovModified, forceNumber: forceNumbers });
    syncFocal(configuredVfovDeg(fovDeg, readFovAxis(settings), lensAspect()), forceNumbers);

    if (lensFlareGroup && lensFlareName && settings.has("sky.exposure.lensFlare")) {
      const flareValue = settings.get("sky.exposure.lensFlare");
      checkChoice(lensFlareGroup, lensFlareName, typeof flareValue === "string" ? flareValue : null);
    }

    syncLiveReadouts();
  };

  syncAll(true);

  const unsubscribeSettings = settings.subscribe(changed => {
    if (disposed) return;
    if ([...changed].some(id => WATCHED_PARAMETER_IDS.has(id))) syncAll(false);
  });

  const stopRefresh = options.refresh.subscribe(() => {
    if (disposed) return;
    if (element.isConnected && !document.hidden) syncLiveReadouts();
  });

  return {
    element,
    destroy(): void {
      if (disposed) return;
      disposed = true;
      stopRefresh();
      unsubscribeSettings();
      for (const stop of stops.splice(0).reverse()) stop();
      for (const control of parameterControls.splice(0)) control.destroy();
      sections.destroy();
      element.remove();
    },
  };
}
