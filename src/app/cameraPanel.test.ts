// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { createSectionsElement } from "@g-ai/tabs-ui/browser";
import { createSettingsRegistry } from "@g-ai/tabs-ui/settings";
import { FOSS_EARTH_PARAMETERS } from "../settings/catalogue";
import {
  createCameraPanel,
  DEFAULT_FOV_DEG,
  focalLengthMmToVfovDeg,
  matchLensPreset,
  REFERENCE_GATE_HEIGHT_MM,
  vfovDegToFocalLengthMm,
  vfovDegToHfovDeg,
  type CameraExposureState,
  type CameraLensState,
  type CameraPanelHandle,
} from "./cameraPanel";

function createTestSettings() {
  const settings = createSettingsRegistry({ storage: null });
  settings.register(FOSS_EARTH_PARAMETERS);
  return settings;
}

function createRefreshHub() {
  const listeners = new Set<() => void>();
  return {
    port: {
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    emit() {
      for (const listener of [...listeners]) listener();
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

const activePanels = new Set<CameraPanelHandle>();
afterEach(() => {
  for (const panel of activePanels) panel.destroy();
  activePanels.clear();
  document.body.replaceChildren();
});

describe("cameraPanel optical math", () => {
  it("converts between vertical FOV and 24 mm reference gate focal length accurately", () => {
    expect(REFERENCE_GATE_HEIGHT_MM).toBe(24);
    const defaultFocal = vfovDegToFocalLengthMm(45.84);
    expect(defaultFocal).toBeCloseTo(28.38, 1);
    expect(focalLengthMmToVfovDeg(defaultFocal)).toBeCloseTo(45.84, 2);
    expect(focalLengthMmToVfovDeg(28.4)).toBeCloseTo(45.81, 1);

    // A 75 deg and the Tight (24 deg) vertical FOV.
    expect(vfovDegToFocalLengthMm(75)).toBeCloseTo(15.64, 1);
    expect(vfovDegToFocalLengthMm(24)).toBeCloseTo(56.46, 1);
    expect(focalLengthMmToVfovDeg(vfovDegToFocalLengthMm(DEFAULT_FOV_DEG))).toBeCloseTo(DEFAULT_FOV_DEG, 5);
  });

  it("derives horizontal FOV from vertical FOV and viewport aspect ratio", () => {
    // 16:9 viewport at default ~45.84 deg vertical FOV -> ~73.9 deg horizontal FOV.
    expect(vfovDegToHfovDeg(45.84, 16 / 9)).toBeCloseTo(73.86, 1);
    // 4:3 viewport at 75 deg vertical FOV -> ~91.3 deg horizontal FOV.
    expect(vfovDegToHfovDeg(75, 4 / 3)).toBeCloseTo(91.31, 1);
    // Square viewport: hFOV === vFOV.
    expect(vfovDegToHfovDeg(60, 1)).toBeCloseTo(60, 5);
  });

  it("detects lens presets and Custom state", () => {
    expect(matchLensPreset(120)).toBe("wide");
    expect(matchLensPreset(90)).toBe("default");
    expect(matchLensPreset(90.04)).toBe("default");
    expect(matchLensPreset(24)).toBe("tight");
    expect(matchLensPreset(45.8)).toBe("custom");
  });
});

describe("createCameraPanel", () => {
  it("opens Exposure and Lens sections by default and keeps Metering collapsed", () => {
    const settings = createTestSettings();
    const refresh = createRefreshHub();
    const panel = createCameraPanel({
      document,
      ui: { createSectionsElement },
      refresh: refresh.port,
      panelStorage: null,
      settings,
    });
    activePanels.add(panel);
    document.body.append(panel.element);

    const exposureSection = panel.element.querySelector<HTMLDetailsElement>('[data-section="camera.exposure"]')!;
    const lensSection = panel.element.querySelector<HTMLDetailsElement>('[data-section="camera.lens"]')!;
    const metering = panel.element.querySelector<HTMLDetailsElement>('[data-camera-subsection="metering"]')!;

    expect(exposureSection.open).toBe(true);
    expect(lensSection.open).toBe(true);
    expect(metering.open).toBe(false);

    // Metering subsection binds the four metering parameters cleanly.
    for (const id of [
      "sky.exposure.meterPolicy",
      "sky.exposure.meterRange",
      "sky.exposure.adaptation",
      "sky.exposure.groundMeterAltitude",
    ]) {
      expect(metering.querySelector(`[data-parameter="${id}"]`), id).not.toBeNull();
    }
  });

  it("switches exposure mode, applies scoped presets, and syncs Fixed EV & compensation slider/numeric/Reset", () => {
    const settings = createTestSettings();
    const refresh = createRefreshHub();
    let exposureState: CameraExposureState | null = {
      ev100: 1.0,
      meteredEv100: -2.4,
      exposureHeld: "dark",
      whiteLuminance: 2.4,
      lensFlare: null,
    };
    const openSky = vi.fn();

    const panel = createCameraPanel({
      document,
      ui: { createSectionsElement },
      refresh: refresh.port,
      panelStorage: null,
      settings,
      getExposureState: () => exposureState,
      openSky,
    });
    activePanels.add(panel);
    document.body.append(panel.element);

    const modeFixed = panel.element.querySelector<HTMLInputElement>('[data-camera-control="exposure-mode"] input[value="fixed"]')!;
    const modeMetered = panel.element.querySelector<HTMLInputElement>('[data-camera-control="exposure-mode"] input[value="metered"]')!;
    const fixedRow = panel.element.querySelector<HTMLElement>('[data-camera-control="fixed-ev100"]')!;
    const fixedSlider = fixedRow.querySelector<HTMLInputElement>("[data-camera-slider]")!;
    const fixedNumber = fixedRow.querySelector<HTMLInputElement>("[data-camera-number]")!;
    const fixedReset = fixedRow.querySelector<HTMLButtonElement>("[data-camera-reset]")!;

    const compRow = panel.element.querySelector<HTMLElement>('[data-camera-control="exposure-compensation"]')!;
    const compSlider = compRow.querySelector<HTMLInputElement>("[data-camera-slider]")!;
    const compNumber = compRow.querySelector<HTMLInputElement>("[data-camera-number]")!;
    const compReset = compRow.querySelector<HTMLButtonElement>("[data-camera-reset]")!;
    const readout = panel.element.querySelector<HTMLElement>("[data-camera-exposure-readout]")!;

    // Initially metered: Fixed EV100 is hidden & disabled, compensation is visible, readout shows dark clamp status.
    expect(modeMetered.checked).toBe(true);
    expect(fixedRow.hidden).toBe(true);
    expect(fixedSlider.disabled).toBe(true);
    expect(compRow.hidden).toBe(false);
    expect(compReset.disabled).toBe(true);
    expect(readout.textContent).toContain("Applied EV100 1.0");
    expect(readout.textContent).toContain("held at dark limit");
    expect(readout.textContent).toContain("2.4 cd/m²");
    expect(readout.textContent).toContain("Meter EV -2.4");

    // Bright limit clamp status updates on refresh.
    exposureState = {
      ev100: 16.0,
      meteredEv100: 17.5,
      exposureHeld: "bright",
      whiteLuminance: 78643,
      lensFlare: null,
    };
    refresh.emit();
    expect(readout.textContent).toContain("Applied EV100 16.0");
    expect(readout.textContent).toContain("held at bright limit");
    expect(readout.textContent).toContain("78,643 cd/m²");
    expect(readout.textContent).toContain("Meter EV 17.5");

    // Switch to Fixed mode via radio control.
    modeFixed.click();
    expect(settings.get("sky.exposure.mode")).toBe("fixed");
    expect(fixedRow.hidden).toBe(false);
    expect(fixedSlider.disabled).toBe(false);
    expect(fixedNumber.value).toBe("9.7");
    expect(fixedReset.disabled).toBe(true);

    // Drag Fixed EV100 slider -> updates settings & numeric input, enables Reset.
    fixedSlider.value = "13.5";
    fixedSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(settings.get("sky.exposure.ev100")).toBe(13.5);
    expect(fixedNumber.value).toBe("13.5");
    expect(fixedReset.disabled).toBe(false);

    // Type exact Fixed EV100 number -> updates slider & settings.
    fixedNumber.value = "6.2";
    fixedNumber.dispatchEvent(new Event("change", { bubbles: true }));
    expect(settings.get("sky.exposure.ev100")).toBe(6.2);
    expect(fixedSlider.value).toBe("6.2");

    // Reset Fixed EV100 restores default 9.7.
    fixedReset.click();
    expect(settings.get("sky.exposure.ev100")).toBe(9.7);
    expect(fixedNumber.value).toBe("9.7");
    expect(fixedReset.disabled).toBe(true);

    // Exposure compensation slider + numeric + Reset, also works when sky is off.
    settings.set("sky.model", "off");
    exposureState = null;
    refresh.emit();
    expect(compRow.hidden).toBe(false);
    expect(readout.textContent).toContain("Sky model is off");

    compSlider.value = "1.5";
    compSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(settings.get("renderer.exposureEV")).toBe(1.5);
    expect(compNumber.value).toBe("1.5");
    expect(compReset.disabled).toBe(false);

    compNumber.value = "-2.0";
    compNumber.dispatchEvent(new Event("change", { bubbles: true }));
    expect(settings.get("renderer.exposureEV")).toBe(-2);
    expect(compSlider.value).toBe("-2.0");

    compReset.click();
    expect(settings.get("renderer.exposureEV")).toBe(0);
    expect(compNumber.value).toBe("0.0");
    expect(compReset.disabled).toBe(true);

    // Scoped presets apply mode + EV100 + compensation together.
    panel.element.querySelector<HTMLButtonElement>('[data-exposure-preset="fixed-daylight"]')!.click();
    expect(settings.get("sky.exposure.mode")).toBe("fixed");
    expect(settings.get("sky.exposure.ev100")).toBe(15);
    expect(settings.get("renderer.exposureEV")).toBe(0);
    expect(panel.element.querySelector('[data-exposure-preset="fixed-daylight"]')?.getAttribute("aria-pressed")).toBe("true");

    panel.element.querySelector<HTMLButtonElement>('[data-exposure-preset="fixed-night"]')!.click();
    expect(settings.get("sky.exposure.mode")).toBe("fixed");
    expect(settings.get("sky.exposure.ev100")).toBe(1);
    expect(settings.get("renderer.exposureEV")).toBe(0);

    settings.set("renderer.exposureEV", 1.2);
    panel.element.querySelector<HTMLButtonElement>('[data-exposure-preset="metered-default"]')!.click();
    expect(settings.get("sky.exposure.mode")).toBe("metered");
    expect(settings.get("renderer.exposureEV")).toBe(0);
    expect(fixedRow.hidden).toBe(true);

    // Fallback to settings.getReading("sky.exposure.mode") when getExposureState returns null.
    const releaseReading = settings.setReadingSource("sky.exposure.mode", () => "EV 14.5 at ISO 100: reading fallback");
    refresh.emit();
    expect(readout.textContent).toBe("EV 14.5 at ISO 100: reading fallback");
    releaseReading();

    // Link button opens Sky tab.
    panel.element.querySelector<HTMLButtonElement>('[data-camera-action="open-sky"]')!.click();
    expect(openSky).toHaveBeenCalledTimes(1);
  });

  it("links the field of view and 24 mm focal length, updates presets/Custom state, live FOV, and lens flare", () => {
    const settings = createTestSettings();
    const refresh = createRefreshHub();
    // 90 deg across the larger side of a 16:9 view is ~58.7 deg top to bottom.
    let lensState: CameraLensState = {
      activeFovDeg: 58.716,
      viewportAspect: 16 / 9,
      overrideReason: null,
    };
    let exposureState: CameraExposureState = {
      ev100: 15,
      meteredEv100: 15,
      exposureHeld: null,
      whiteLuminance: 39322,
      lensFlare: {
        mode: "flare",
        status: "ready",
        settled: true,
        sources: [{ id: "sun", visibleFraction: 0.75, stopsOverWhite: 4.2, pixel: { x: 100, y: 100 } }],
      },
    };
    const openControls = vi.fn();

    const panel = createCameraPanel({
      document,
      ui: { createSectionsElement },
      refresh: refresh.port,
      panelStorage: null,
      settings,
      getExposureState: () => exposureState,
      getLensState: () => lensState,
      openControls,
    });
    activePanels.add(panel);
    document.body.append(panel.element);

    const preset = (id: string) => panel.element.querySelector<HTMLInputElement>(`[data-camera-control="lens-preset"] input[value="${id}"]`)!;
    const vfovRow = panel.element.querySelector<HTMLElement>('[data-camera-control="vfov"]')!;
    const vfovSlider = vfovRow.querySelector<HTMLInputElement>("[data-camera-slider]")!;
    const vfovNumber = vfovRow.querySelector<HTMLInputElement>("[data-camera-number]")!;
    const vfovReset = vfovRow.querySelector<HTMLButtonElement>("[data-camera-reset]")!;

    const focalRow = panel.element.querySelector<HTMLElement>('[data-camera-control="focal-length"]')!;
    const focalSlider = focalRow.querySelector<HTMLInputElement>("[data-camera-slider]")!;
    const focalNumber = focalRow.querySelector<HTMLInputElement>("[data-camera-number]")!;
    const focalReset = focalRow.querySelector<HTMLButtonElement>("[data-camera-reset]")!;

    const lensReadout = panel.element.querySelector<HTMLElement>("[data-camera-lens-readout]")!;
    const flareStatus = panel.element.querySelector<HTMLElement>("[data-camera-lens-flare-status]")!;

    const axis = (id: string) => panel.element.querySelector<HTMLInputElement>(`[data-camera-control="fov-axis"] input[value="${id}"]`)!;

    // Default state: Default preset, 90 deg across the larger side (~58.7 deg vertical <-> ~21.3 mm).
    expect(preset("default").checked).toBe(true);
    expect(preset("custom").disabled).toBe(true);
    expect(axis("larger").checked).toBe(true);
    expect(vfovNumber.value).toBe("90.0");
    expect(focalNumber.value).toBe("21.3");
    expect(focalRow.textContent).toContain("24 mm reference gate height");
    expect(vfovReset.disabled).toBe(true);
    expect(focalReset.disabled).toBe(true);
    expect(lensReadout.textContent).toContain("Vertical 58.7° · horizontal 90.0°");
    expect(lensReadout.textContent).not.toContain("configured");

    // Measuring along another side keeps the number and changes the picture.
    axis("horizontal").click();
    expect(settings.get("camera.fieldOfView.axis")).toBe("horizontal");
    expect(vfovNumber.value).toBe("90.0");
    expect(focalNumber.value).toBe("21.3");
    axis("smaller").click();
    expect(focalNumber.value).toBe("12.0");
    expect(lensReadout.textContent).toContain("configured vertical 90.0°");
    axis("vertical").click();
    expect(settings.get("camera.fieldOfView.axis")).toBe("vertical");
    lensState = { ...lensState, activeFovDeg: 90 };
    refresh.emit();
    expect(lensReadout.textContent).toContain("Vertical 90.0° · horizontal 121.3°");

    // Lens flare status shows live Sun visibility and stops.
    expect(flareStatus.textContent).toContain("Active · Sun 75% visible · +4.2 stops");

    // Lens preset Wide (120 deg).
    preset("wide").click();
    expect(settings.get("camera.fieldOfView")).toBe(120);
    expect(vfovNumber.value).toBe("120.0");
    expect(focalNumber.value).toBe("6.9");
    expect(vfovReset.disabled).toBe(false);
    expect(focalReset.disabled).toBe(false);

    // Lens preset Tight (24 deg).
    preset("tight").click();
    expect(settings.get("camera.fieldOfView")).toBe(24);
    expect(vfovNumber.value).toBe("24.0");
    expect(focalNumber.value).toBe("56.5");

    // Dragging vFOV slider updates focal length and switches to Custom.
    vfovSlider.value = "60.0";
    vfovSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(settings.get("camera.fieldOfView")).toBe(60);
    expect(focalNumber.value).toBe("20.8");
    expect(preset("custom").checked).toBe(true);

    // Editing focal length to 50 mm updates canonical camera.fieldOfView (~26.99 deg) and stays Custom.
    focalSlider.value = "50.0";
    focalSlider.dispatchEvent(new Event("input", { bubbles: true }));
    expect(settings.get<number>("camera.fieldOfView")).toBeCloseTo(26.99, 1);
    expect(vfovNumber.value).toBe("27.0");
    expect(preset("custom").checked).toBe(true);

    // Clamping focal length below min stays within camera.fieldOfView bounds (10..170 deg).
    focalNumber.value = "0.1";
    focalNumber.dispatchEvent(new Event("change", { bubbles: true }));
    expect(settings.get<number>("camera.fieldOfView")).toBeLessThanOrEqual(170);
    expect(settings.get<number>("camera.fieldOfView")).toBeGreaterThanOrEqual(10);

    // Resetting from focal length restores camera.fieldOfView default and the Default preset.
    focalReset.click();
    expect(settings.get<number>("camera.fieldOfView")).toBeCloseTo(DEFAULT_FOV_DEG, 4);
    expect(preset("default").checked).toBe(true);
    expect(vfovReset.disabled).toBe(true);
    expect(focalReset.disabled).toBe(true);

    // External override notice (e.g. panorama / XR / navigation lease).
    lensState = { activeFovDeg: 75, viewportAspect: 4 / 3, overrideReason: "360 panorama view" };
    refresh.emit();
    expect(lensReadout.textContent).toContain("Vertical 75.0° · horizontal 91.3°");
    expect(lensReadout.textContent).toContain("overridden by 360 panorama view (configured vertical 90.0°)");

    // Lens flare segmented choice updates sky.exposure.lensFlare and live status.
    const flareOff = panel.element.querySelector<HTMLInputElement>('[data-camera-control="lens-flare"] input[value="off"]')!;
    flareOff.click();
    expect(settings.get("sky.exposure.lensFlare")).toBe("off");
    expect(flareStatus.textContent).toContain("Off");

    const flareGlare = panel.element.querySelector<HTMLInputElement>('[data-camera-control="lens-flare"] input[value="glare"]')!;
    flareGlare.click();
    expect(settings.get("sky.exposure.lensFlare")).toBe("glare");
    exposureState = {
      ...exposureState,
      lensFlare: { mode: "glare", status: "xr", settled: true, sources: [], reason: "Off in XR." },
    };
    refresh.emit();
    expect(flareStatus.textContent).toContain("Off in XR.");

    // Link button opens Controls tab.
    panel.element.querySelector<HTMLButtonElement>('[data-camera-action="open-controls"]')!.click();
    expect(openControls).toHaveBeenCalledTimes(1);
  });

  it("cleanly unsubscribes from settings and refresh on destroy without leaking", () => {
    const settings = createTestSettings();
    const refresh = createRefreshHub();
    const getExposureState = vi.fn(() => null);
    const getLensState = vi.fn(() => null);
    const openSky = vi.fn();
    const openControls = vi.fn();

    const panel = createCameraPanel({
      document,
      ui: { createSectionsElement },
      refresh: refresh.port,
      panelStorage: null,
      settings,
      getExposureState,
      getLensState,
      openSky,
      openControls,
    });
    document.body.append(panel.element);

    expect(refresh.listenerCount).toBe(1);
    getExposureState.mockClear();
    getLensState.mockClear();

    refresh.emit();
    expect(getExposureState).toHaveBeenCalledTimes(1);
    expect(getLensState).toHaveBeenCalledTimes(1);

    const skyButton = panel.element.querySelector<HTMLButtonElement>('[data-camera-action="open-sky"]')!;
    const controlsButton = panel.element.querySelector<HTMLButtonElement>('[data-camera-action="open-controls"]')!;

    panel.destroy();
    // Second destroy is a safe no-op.
    panel.destroy();

    expect(panel.element.isConnected).toBe(false);
    expect(refresh.listenerCount).toBe(0);

    getExposureState.mockClear();
    getLensState.mockClear();

    // Mutating settings, firing refresh, and clicking detached buttons must do nothing.
    settings.set("camera.fieldOfView", 75);
    settings.set("sky.exposure.mode", "fixed");
    refresh.emit();
    skyButton.click();
    controlsButton.click();

    expect(getExposureState).not.toHaveBeenCalled();
    expect(getLensState).not.toHaveBeenCalled();
    expect(openSky).not.toHaveBeenCalled();
    expect(openControls).not.toHaveBeenCalled();
  });

  it("supports photometric preset, live A/B pipeline switching (including legacy), tone operator, meter pattern, and telemetry readout", () => {
    const settings = createTestSettings();
    const refresh = createRefreshHub();
    let exposureState: CameraExposureState | null = {
      ev100: 14.2,
      meteredEv100: 14.8,
      exposureHeld: null,
      whiteLuminance: 22_000,
      lensFlare: null,
      exposure: {
        requestedPipeline: "hdr-gpu",
        pipeline: "hdr-gpu",
        preset: "auto",
        toneOperator: "naka-rushton",
        meterPattern: "fovea",
        evBase: 14.2,
        evDisplay: 14.2,
        evTarget: 14.2,
        meteredEv100: 14.8,
        keyEv100: 14.5,
        highlightEv100: 15.1,
        priorEv100: 14.3,
        activeShare: 0.74,
        settled: true,
        ownsExposureCompensation: true,
        cost: { histogramGpuMs: 0.04, readbackLatencyMs: 2.1, toneMapGpuMs: 0.12, rtBytes: 8 * 1024 * 1024, dispatches: 12 },
      },
    };
    const panel = createCameraPanel({
      document,
      ui: { createSectionsElement },
      refresh: refresh.port,
      panelStorage: null,
      settings,
      getExposureState: () => exposureState,
    });
    activePanels.add(panel);
    document.body.append(panel.element);

    const presetRadio = (id: string) => panel.element.querySelector<HTMLInputElement>(`[data-camera-control="exposure-preset"] input[value="${id}"]`)!;
    const pipelineRadio = (id: string) => panel.element.querySelector<HTMLInputElement>(`[data-camera-control="exposure-pipeline"] input[value="${id}"]`)!;
    const toneGroup = panel.element.querySelector<HTMLElement>(`[data-camera-control="tone-operator"]`)!;
    const toneRadio = (id: string) => toneGroup.querySelector<HTMLInputElement>(`input[value="${id}"]`)!;
    const patternGroup = panel.element.querySelector<HTMLElement>(`[data-camera-control="meter-pattern"]`)!;
    const patternRadio = (id: string) => patternGroup.querySelector<HTMLInputElement>(`input[value="${id}"]`)!;
    const readout = panel.element.querySelector<HTMLElement>("[data-camera-exposure-readout]")!;

    expect(presetRadio("auto").checked).toBe(true);
    expect(presetRadio("custom").disabled).toBe(true);
    expect(pipelineRadio("hdr-gpu").checked).toBe(true);
    expect(toneGroup.hidden).toBe(false);
    expect(patternGroup.hidden).toBe(false);
    expect(readout.textContent).toContain("HDR GPU");
    expect(readout.textContent).toContain("Naka-Rushton");
    expect(readout.textContent).toContain("74% lit");
    expect(readout.textContent).toContain("settled");
    expect(readout.textContent).toContain("8.0 MB RT");

    // Live A/B switch to Legacy preserves preset and hides tone/pattern controls.
    pipelineRadio("legacy").click();
    expect(settings.get("sky.exposure.pipeline")).toBe("legacy");
    expect(settings.get("sky.exposure.preset")).toBe("auto");
    expect(toneGroup.hidden).toBe(true);
    expect(patternGroup.hidden).toBe(true);

    // Switch back to WebGPU LDR and adjust tone operator & meter pattern.
    pipelineRadio("ldr-gpu").click();
    expect(settings.get("sky.exposure.pipeline")).toBe("ldr-gpu");
    expect(toneGroup.hidden).toBe(false);
    expect(patternGroup.hidden).toBe(false);
    toneRadio("agx").click();
    expect(settings.get("sky.exposure.toneOperator")).toBe("agx");
    patternRadio("spot").click();
    expect(settings.get("sky.exposure.meterPattern")).toBe("spot");

    // Fallback + adapting telemetry updates on refresh.
    exposureState = {
      ...exposureState,
      exposure: {
        ...exposureState.exposure!,
        requestedPipeline: "hdr-gpu",
        pipeline: "analytical",
        evTarget: 11.4,
        settled: false,
        cost: { histogramGpuMs: 0, readbackLatencyMs: 0, toneMapGpuMs: 0, rtBytes: 0, dispatches: 0 },
      },
    };
    refresh.emit();
    expect(readout.textContent).toContain("Analytical (fallback from hdr-gpu)");
    expect(readout.textContent).toContain("adapting → EV 11.4");

    // Top-level adaptation speed block is visible outside Metering and wires quick speed buttons.
    const adaptBlock = panel.element.querySelector<HTMLElement>("[data-camera-adaptation]")!;
    expect(adaptBlock.hidden).toBe(false);
    expect(adaptBlock.closest("details[data-camera-subsection='metering']")).toBeNull();
    const speedButton = (id: string) => adaptBlock.querySelector<HTMLButtonElement>(`button[data-adaptation-speed="${id}"]`)!;
    expect(speedButton("fast").getAttribute("aria-pressed")).toBe("true");
    speedButton("realistic").click();
    expect(settings.get("sky.exposure.adaptUpSec")).toBe(1.2);
    expect(settings.get("sky.exposure.adaptDownSec")).toBe(5);
    expect(speedButton("realistic").getAttribute("aria-pressed")).toBe("true");
    speedButton("instant").click();
    expect(settings.get("sky.exposure.adaptUpSec")).toBe(0);
    expect(settings.get("sky.exposure.adaptDownSec")).toBe(0);
    expect(speedButton("instant").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("projection choice", () => {
  it("offers Panini with rectilinear checked, writes the setting, and follows it", () => {
    const settings = createTestSettings();
    const refresh = createRefreshHub();
    const panel = createCameraPanel({
      document,
      ui: { createSectionsElement },
      refresh: refresh.port,
      panelStorage: null,
      settings,
      getLensState: () => ({ activeFovDeg: 120, viewportAspect: 16 / 9, overrideReason: null }),
    });
    activePanels.add(panel);
    document.body.append(panel.element);
    const radio = (value: string) => panel.element.querySelector<HTMLInputElement>(`[data-camera-control="projection"] input[value="${value}"]`)!;
    expect(settings.get("camera.projection")).toBe("rectilinear");
    expect(radio("rectilinear").checked).toBe(true);
    radio("panini").click();
    expect(settings.get("camera.projection")).toBe("panini");
    expect(panel.element.querySelector("[data-camera-lens-readout]")!.textContent).toContain("106.6° top to bottom");
    const pick = (id: string) => panel.element.querySelector<HTMLButtonElement>(`[data-panini-pick="${id}"]`)!;
    expect(pick("mild").getAttribute("aria-pressed")).toBe("true");
    pick("stronger").click();
    expect(settings.get("camera.panini.distance")).toBe(0.3);
    expect(settings.get("camera.panini.verticalCompensation")).toBe(0.5);
    expect(pick("stronger").getAttribute("aria-pressed")).toBe("true");
    expect(pick("mild").getAttribute("aria-pressed")).toBe("false");
    const method = (value: string) => panel.element.querySelector<HTMLInputElement>(`[data-camera-control="panini-method"] input[value="${value}"]`)!;
    expect(settings.get("camera.panini.method")).toBe("geometry");
    expect(method("geometry").checked).toBe(true);
    method("warp").click();
    expect(settings.get("camera.panini.method")).toBe("warp");
    settings.set("camera.panini.method", "geometry");
    expect(method("geometry").checked).toBe(true);
    settings.set("camera.projection", "rectilinear");
    expect(radio("rectilinear").checked).toBe(true);
  });
});
