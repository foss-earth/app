/**
 * The Record tab UI (docs/docs/proposals/camera-recording-capture.html).
 *
 * Sections:
 * 1. Record: Start/Pause/Resume/Stop/Clear, live metrics, capture mode/rate/size/format,
 *    telemetry toggle, and opt-in HUD bar indicator toggle (tab-only by default).
 * 2. Playback: Import track, Play/Pause/Stop, scrubber, speed, loop, step prev/next,
 *    timing mode (recorded vs fixed-dt + wait-for-tiles), sky time & settings restore,
 *    and Capture during playback.
 * 3. Export: Track (.json / .ndjson), Frame Archive (.zip), Video (.mp4 / .webm).
 */
import { checkChoice, createChoiceGroup } from "@g-ai/tabs-ui/browser";
import type {
  CaptureContentMode,
  FrameImageFormat,
  PlaybackTimingMode,
  RecorderController,
  RecorderStateSnapshot,
} from "./controller";
import "./record.css";

export interface RecordPanel {
  render(): void;
  destroy(): void;
}

const FPS_PRESETS = [60, 30, 15, 10, 5] as const;
const MAX_EDGE_OPTIONS = [
  { id: "0", label: "Native" },
  { id: "1280", label: "1280px" },
  { id: "960", label: "960px" },
  { id: "720", label: "720px" },
] as const;
const SPEED_OPTIONS = [0.25, 0.5, 1, 2, 4] as const;

let nextPanelId = 0;

function formatTimeMs(ms: number): string {
  const safe = Math.max(0, ms);
  const totalSec = safe / 1000;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec - mins * 60;
  if (mins > 0) return `${mins}:${secs.toFixed(1).padStart(4, "0")}`;
  return `${secs.toFixed(2)}s`;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function activityLabel(state: RecorderStateSnapshot): string {
  switch (state.activity) {
    case "recording": return "Recording";
    case "recording-paused": return "Recording paused";
    case "playing": return state.playbackOptions.captureDuringPlayback ? "Playing & capturing" : "Playing";
    case "playing-paused": return "Playback paused";
    case "finalizing": return "Finalizing…";
    case "idle": return state.hasTrack ? "Ready" : "Idle";
  }
}

function timestampSlug(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function triggerDownload(document: Document, blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function button(document: Document, text: string, extraClass = ""): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = extraClass ? `foss-earth-parameter__action ${extraClass}` : "foss-earth-parameter__action";
  el.textContent = text;
  return el;
}

function checkboxRow(document: Document, labelText: string, testId: string): { row: HTMLLabelElement; input: HTMLInputElement } {
  const row = document.createElement("label");
  row.className = "foss-earth-record__checkbox";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.dataset.recordControl = testId;
  const text = document.createElement("span");
  text.textContent = labelText;
  const toggle = document.createElement("span");
  toggle.className = "foss-earth-choice foss-earth-switch";
  const knob = document.createElement("span");
  knob.className = "foss-earth-switch__knob";
  toggle.append(input, knob);
  row.append(text, toggle);
  return { row, input };
}

function statCell(document: Document, label: string, testId: string): { cell: HTMLElement; value: HTMLElement } {
  const cell = document.createElement("div");
  cell.className = "foss-earth-record__stat";
  const labelEl = document.createElement("span");
  labelEl.className = "foss-earth-record__stat-label";
  labelEl.textContent = label;
  const value = document.createElement("span");
  value.className = "foss-earth-record__stat-value";
  value.dataset.recordStat = testId;
  cell.append(labelEl, value);
  return { cell, value };
}

export function createRecordPanel(
  document: Document,
  element: HTMLElement,
  controller: RecorderController,
): RecordPanel {
  const idPrefix = `foss-earth-record-${++nextPanelId}`;
  element.replaceChildren();
  element.classList.add("foss-earth-status-section", "foss-earth-record");

  const disposers: (() => void)[] = [];
  const on = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void => {
    target.addEventListener(type, listener);
    disposers.push(() => target.removeEventListener(type, listener));
  };

  // ── Section 1: Record ─────────────────────────────────────────────
  const recordSection = document.createElement("section");
  recordSection.className = "foss-earth-record__section";

  const recordHeading = document.createElement("h3");
  recordHeading.className = "foss-earth-record__section-title";
  recordHeading.textContent = "Record";

  const statusBadge = document.createElement("div");
  statusBadge.className = "foss-earth-record__badge";
  statusBadge.setAttribute("role", "status");
  statusBadge.setAttribute("aria-live", "polite");
  const statusDot = document.createElement("span");
  statusDot.className = "foss-earth-record__dot";
  const statusText = document.createElement("span");
  statusText.dataset.recordStatus = "";
  statusBadge.append(statusDot, statusText);

  const recordBtnRow = document.createElement("div");
  recordBtnRow.className = "foss-earth-record__row";
  const startRecBtn = button(document, "Record", "foss-earth-record__btn--primary");
  startRecBtn.dataset.recordAction = "start-record";
  const pauseRecBtn = button(document, "Pause");
  pauseRecBtn.dataset.recordAction = "pause-record";
  const stopRecBtn = button(document, "Stop", "foss-earth-record__btn--danger");
  stopRecBtn.dataset.recordAction = "stop-record";
  const clearBtn = button(document, "Clear");
  clearBtn.dataset.recordAction = "clear";
  recordBtnRow.append(startRecBtn, pauseRecBtn, stopRecBtn, clearBtn);

  const statsGrid = document.createElement("div");
  statsGrid.className = "foss-earth-record__stats";
  const elapsedStat = statCell(document, "Elapsed", "elapsed");
  const samplesStat = statCell(document, "Samples", "samples");
  const framesStat = statCell(document, "Frames", "frames");
  framesStat.cell.title = "Captured / presented frames";
  const bufferStat = statCell(document, "Buffer", "buffer");
  statsGrid.append(elapsedStat.cell, samplesStat.cell, framesStat.cell, bufferStat.cell);

  const captureModeName = `${idPrefix}-capture-mode`;
  const captureModeGroup = createChoiceGroup(
    captureModeName,
    "Capture",
    [
      { id: "camera-only", label: "Camera only" },
      { id: "frames", label: "Camera + Frames (ZIP)", shortLabel: "Frames (ZIP)" },
      { id: "video", label: "Camera + Video (MP4)", shortLabel: "Video (MP4)" },
    ],
    document,
  );
  captureModeGroup.dataset.recordControl = "capture-mode";

  const rateRow = document.createElement("div");
  rateRow.className = "foss-earth-record__row";
  const rateLabel = document.createElement("span");
  rateLabel.className = "foss-earth-choices__heading";
  rateLabel.textContent = "Max FPS";
  const fpsButtons = FPS_PRESETS.map(fps => {
    const btn = button(document, String(fps));
    btn.classList.add("foss-earth-choice");
    btn.dataset.recordFps = String(fps);
    on(btn, "click", () => controller.setCaptureConfig({ targetFps: fps }));
    return { fps, btn };
  });
  const customFpsWrap = document.createElement("label");
  customFpsWrap.className = "foss-earth-record__field";
  const customFpsInput = document.createElement("input");
  customFpsInput.type = "number";
  customFpsInput.className = "foss-earth-parameter__field";
  customFpsInput.min = "1";
  customFpsInput.max = "120";
  customFpsInput.step = "1";
  customFpsInput.dataset.recordControl = "custom-fps";
  customFpsInput.setAttribute("aria-label", "Custom target capture FPS");
  customFpsWrap.append(customFpsInput, document.createTextNode("fps"));
  const fpsTrack = document.createElement("span");
  fpsTrack.className = "foss-earth-parameter__pills";
  fpsTrack.append(...fpsButtons.map(b => b.btn));
  rateRow.append(rateLabel, fpsTrack, customFpsWrap);

  const captureDetails = document.createElement("details");
  captureDetails.className = "foss-earth-panel-section";
  const captureSummary = document.createElement("summary");
  captureSummary.className = "foss-earth-panel-section__title";
  captureSummary.textContent = "Capture options";
  const captureOptionsBody = document.createElement("div");
  captureOptionsBody.style.cssText = "display:flex;flex-direction:column;gap:8px;padding-top:6px";

  const maxEdgeName = `${idPrefix}-max-edge`;
  const maxEdgeGroup = createChoiceGroup(maxEdgeName, "Resolution cap", [...MAX_EDGE_OPTIONS], document);
  maxEdgeGroup.dataset.recordControl = "max-edge";

  const formatName = `${idPrefix}-image-format`;
  const formatGroup = createChoiceGroup(
    formatName,
    "Frame format",
    [
      { id: "image/webp", label: "WebP" },
      { id: "image/jpeg", label: "JPEG" },
      { id: "image/png", label: "PNG" },
    ],
    document,
  );
  formatGroup.dataset.recordControl = "image-format";

  const qualityRow = document.createElement("label");
  qualityRow.className = "foss-earth-record__field";
  const qualityText = document.createElement("span");
  qualityText.textContent = "Quality";
  const qualityInput = document.createElement("input");
  qualityInput.type = "range";
  qualityInput.min = "0.2";
  qualityInput.max = "1";
  qualityInput.step = "0.05";
  qualityInput.dataset.recordControl = "image-quality";
  const qualityValue = document.createElement("span");
  qualityValue.className = "foss-earth-record__stat-value";
  qualityRow.append(qualityText, qualityInput, qualityValue);

  const telemetryCheck = checkboxRow(document, "Record sky & exposure telemetry", "include-telemetry");
  const hudIndicatorCheck = checkboxRow(document, "Show HUD bar chip while recording or playing", "show-hud-indicator");

  captureOptionsBody.append(maxEdgeGroup, formatGroup, qualityRow, telemetryCheck.row, hudIndicatorCheck.row);
  captureDetails.append(captureSummary, captureOptionsBody);

  const pacerNote = document.createElement("p");
  pacerNote.className = "foss-earth-choices__note";
  pacerNote.style.margin = "0";
  pacerNote.textContent = "Includes a camera track. Frames shows captured / presented frames, including generated frames.";
  const headingRow = document.createElement("div");
  headingRow.className = "foss-earth-record__row";
  headingRow.append(recordHeading, statusBadge);

  recordSection.append(headingRow, recordBtnRow, statsGrid, captureModeGroup, rateRow, captureDetails, pacerNote);

  // ── Section 2: Playback ───────────────────────────────────────────
  const playbackSection = document.createElement("section");
  playbackSection.className = "foss-earth-record__section";

  const playbackHeading = document.createElement("h3");
  playbackHeading.className = "foss-earth-record__section-title";
  playbackHeading.textContent = "Playback";

  const importInput = document.createElement("input");
  importInput.type = "file";
  importInput.accept = ".json,.ndjson,application/json,text/plain";
  importInput.hidden = true;
  importInput.dataset.recordControl = "import-file";

  const playbackBtnRow = document.createElement("div");
  playbackBtnRow.className = "foss-earth-record__row";
  const importBtn = button(document, "Import track…");
  importBtn.dataset.recordAction = "import";
  const playBtn = button(document, "Play", "foss-earth-record__btn--primary");
  playBtn.dataset.recordAction = "play";
  const pausePlayBtn = button(document, "Pause");
  pausePlayBtn.dataset.recordAction = "pause-play";
  const stopPlayBtn = button(document, "Stop");
  stopPlayBtn.dataset.recordAction = "stop-play";
  const stepPrevBtn = button(document, "◀");
  stepPrevBtn.title = "Previous sample";
  stepPrevBtn.setAttribute("aria-label", "Previous camera sample");
  stepPrevBtn.dataset.recordAction = "step-prev";
  const stepNextBtn = button(document, "▶");
  stepNextBtn.title = "Next sample";
  stepNextBtn.setAttribute("aria-label", "Next camera sample");
  stepNextBtn.dataset.recordAction = "step-next";
  playbackBtnRow.append(importBtn, playBtn, pausePlayBtn, stopPlayBtn, stepPrevBtn, stepNextBtn, importInput);

  const scrubber = document.createElement("input");
  scrubber.type = "range";
  scrubber.className = "foss-earth-record__scrubber";
  scrubber.min = "0";
  scrubber.max = "1000";
  scrubber.step = "1";
  scrubber.value = "0";
  scrubber.dataset.recordControl = "scrubber";
  scrubber.setAttribute("aria-label", "Playback timeline");

  const scrubberMeta = document.createElement("p");
  scrubberMeta.className = "foss-earth-choices__note";
  scrubberMeta.style.margin = "0";
  scrubberMeta.dataset.recordScrubberLabel = "";

  const speedRow = document.createElement("div");
  speedRow.className = "foss-earth-record__row";
  const speedLabel = document.createElement("span");
  speedLabel.className = "foss-earth-choices__heading";
  speedLabel.textContent = "Speed";
  const speedButtons = SPEED_OPTIONS.map(speed => {
    const btn = button(document, `${speed}×`);
    btn.classList.add("foss-earth-choice");
    btn.dataset.recordSpeed = String(speed);
    on(btn, "click", () => controller.setPlaybackOptions({ speed }));
    return { speed, btn };
  });
  const loopCheck = checkboxRow(document, "Loop", "loop");
  const speedTrack = document.createElement("span");
  speedTrack.className = "foss-earth-parameter__pills";
  speedTrack.append(...speedButtons.map(b => b.btn));
  speedRow.append(speedLabel, speedTrack, loopCheck.row);

  const timingName = `${idPrefix}-timing-mode`;
  const timingGroup = createChoiceGroup(
    timingName,
    "Replay timing",
    [
      { id: "realtime", label: "Recorded timing" },
      { id: "fixed-dt", label: "Fixed-dt step" },
    ],
    document,
  );
  timingGroup.dataset.recordControl = "timing-mode";

  const fixedDtRow = document.createElement("div");
  fixedDtRow.className = "foss-earth-record__row";
  const fixedDtField = document.createElement("label");
  fixedDtField.className = "foss-earth-record__field";
  fixedDtField.textContent = "Step";
  const fixedDtInput = document.createElement("input");
  fixedDtInput.type = "number";
  fixedDtInput.className = "foss-earth-parameter__field";
  fixedDtInput.min = "1";
  fixedDtInput.max = "1000";
  fixedDtInput.step = "0.1";
  fixedDtInput.dataset.recordControl = "fixed-dt-ms";
  fixedDtField.append(fixedDtInput, document.createTextNode("ms"));
  const waitTilesCheck = checkboxRow(document, "Wait for tiles before advancing", "wait-for-tiles");
  fixedDtRow.append(fixedDtField, waitTilesCheck.row);

  const restoreSkyCheck = checkboxRow(document, "Restore recorded sky date & time", "restore-sky-time");
  const applySettingsCheck = checkboxRow(document, "Apply recorded camera/exposure settings during playback", "apply-settings");

  const captureReplayRow = document.createElement("div");
  captureReplayRow.className = "foss-earth-record__row";
  const captureReplayBtn = button(document, "Capture during playback");
  captureReplayBtn.dataset.recordAction = "capture-playback";
  captureReplayRow.append(captureReplayBtn);

  playbackSection.append(
    playbackHeading,
    playbackBtnRow,
    scrubber,
    scrubberMeta,
    speedRow,
    timingGroup,
    fixedDtRow,
    restoreSkyCheck.row,
    applySettingsCheck.row,
    captureReplayRow,
  );

  // ── Section 3: Export ─────────────────────────────────────────────
  const exportSection = document.createElement("section");
  exportSection.className = "foss-earth-record__section";

  const exportHeading = document.createElement("h3");
  exportHeading.className = "foss-earth-record__section-title";
  exportHeading.textContent = "Export";

  const exportBtnRow = document.createElement("div");
  exportBtnRow.className = "foss-earth-record__row";
  const exportJsonBtn = button(document, "Track (.json)");
  exportJsonBtn.dataset.recordAction = "export-json";
  const exportNdjsonBtn = button(document, "Track (.ndjson)");
  exportNdjsonBtn.dataset.recordAction = "export-ndjson";
  const exportZipBtn = button(document, "Frames (.zip)");
  exportZipBtn.dataset.recordAction = "export-zip";
  const exportVideoBtn = button(document, "Video (.mp4)");
  exportVideoBtn.dataset.recordAction = "export-video";
  exportBtnRow.append(exportJsonBtn, exportNdjsonBtn, exportZipBtn, exportVideoBtn);

  const capNote = document.createElement("p");
  capNote.className = "foss-earth-choices__note";
  capNote.style.margin = "0";
  capNote.dataset.recordCapabilities = "";

  const noticeEl = document.createElement("p");
  noticeEl.className = "foss-earth-choices__note foss-earth-record__notice";
  noticeEl.hidden = true;
  noticeEl.dataset.recordNotice = "";

  const errorEl = document.createElement("p");
  errorEl.className = "foss-earth-record__error";
  errorEl.setAttribute("role", "alert");
  errorEl.hidden = true;
  errorEl.dataset.recordError = "";

  exportSection.append(exportHeading, exportBtnRow, capNote, noticeEl, errorEl);

  element.append(recordSection, playbackSection, exportSection);

  // ── Event wiring ──────────────────────────────────────────────────
  on(startRecBtn, "click", () => { void controller.startRecording(); });
  on(pauseRecBtn, "click", () => {
    const snap = controller.snapshot();
    if (snap.activity === "recording") controller.pauseRecording();
    else if (snap.activity === "recording-paused") controller.resumeRecording();
  });
  on(stopRecBtn, "click", () => { void controller.stopRecording(); });
  on(clearBtn, "click", () => controller.clear());

  on(captureModeGroup, "change", (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target || target.name !== captureModeName) return;
    controller.setCaptureConfig({ mode: target.value as CaptureContentMode });
  });
  on(customFpsInput, "change", () => {
    const parsed = Number.parseFloat(customFpsInput.value);
    if (Number.isFinite(parsed) && parsed > 0) controller.setCaptureConfig({ targetFps: parsed });
  });
  on(maxEdgeGroup, "change", (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target || target.name !== maxEdgeName) return;
    controller.setCaptureConfig({ maxEdge: Number.parseInt(target.value, 10) || 0 });
  });
  on(formatGroup, "change", (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target || target.name !== formatName) return;
    controller.setCaptureConfig({ imageFormat: target.value as FrameImageFormat });
  });
  on(qualityInput, "input", () => {
    const parsed = Number.parseFloat(qualityInput.value);
    if (Number.isFinite(parsed)) controller.setCaptureConfig({ imageQuality: parsed });
  });
  on(telemetryCheck.input, "change", () => controller.setIncludeTelemetry(telemetryCheck.input.checked));
  on(hudIndicatorCheck.input, "change", () => controller.setShowHudIndicator(hudIndicatorCheck.input.checked));

  on(importBtn, "click", () => {
    importInput.value = "";
    importInput.click();
  });
  on(importInput, "change", () => {
    const file = importInput.files?.[0];
    if (!file) return;
    void file.text().then(
      text => {
        try { controller.loadTrack(text); }
        catch (err) {
          errorEl.textContent = err instanceof Error ? err.message : String(err);
          errorEl.hidden = false;
        }
      },
      err => {
        errorEl.textContent = err instanceof Error ? err.message : String(err);
        errorEl.hidden = false;
      },
    );
  });

  on(playBtn, "click", () => {
    const snap = controller.snapshot();
    if (snap.activity === "playing-paused") controller.resumePlayback();
    else void controller.startPlayback({ captureDuringPlayback: false });
  });
  on(pausePlayBtn, "click", () => controller.pausePlayback());
  on(stopPlayBtn, "click", () => { void controller.stopPlayback(); });
  on(stepPrevBtn, "click", () => { controller.stepBy(-1); });
  on(stepNextBtn, "click", () => { controller.stepBy(1); });
  on(scrubber, "input", () => {
    const val = Number.parseFloat(scrubber.value);
    if (Number.isFinite(val)) controller.seek(val);
  });
  on(loopCheck.input, "change", () => controller.setPlaybackOptions({ loop: loopCheck.input.checked }));
  on(timingGroup, "change", (event) => {
    const target = event.target as HTMLInputElement | null;
    if (!target || target.name !== timingName) return;
    controller.setPlaybackOptions({ mode: target.value as PlaybackTimingMode });
  });
  on(fixedDtInput, "change", () => {
    const parsed = Number.parseFloat(fixedDtInput.value);
    if (Number.isFinite(parsed) && parsed > 0) controller.setPlaybackOptions({ fixedDtMs: parsed });
  });
  on(waitTilesCheck.input, "change", () => controller.setPlaybackOptions({ waitForTiles: waitTilesCheck.input.checked }));
  on(restoreSkyCheck.input, "change", () => controller.setPlaybackOptions({ restoreSkyTime: restoreSkyCheck.input.checked }));
  on(applySettingsCheck.input, "change", () => controller.setPlaybackOptions({ applySettingsSnapshot: applySettingsCheck.input.checked }));
  on(captureReplayBtn, "click", () => {
    const mode = controller.snapshot().captureConfig.mode;
    if (mode === "camera-only") {
      controller.setCaptureConfig({ mode: "video" });
    }
    void controller.startPlayback({ captureDuringPlayback: true, startTimeMs: 0, loop: false });
  });

  on(exportJsonBtn, "click", () => {
    const json = controller.exportTrackJson(true);
    if (!json) return;
    triggerDownload(document, new Blob([json], { type: "application/json" }), `foss-earth-camera-track-${timestampSlug()}.json`);
  });
  on(exportNdjsonBtn, "click", () => {
    const ndjson = controller.exportTrackNdjson();
    if (!ndjson) return;
    triggerDownload(document, new Blob([ndjson], { type: "application/x-ndjson" }), `foss-earth-camera-track-${timestampSlug()}.ndjson`);
  });
  on(exportZipBtn, "click", () => {
    const blob = controller.exportFramesZipBlob();
    if (!blob) return;
    triggerDownload(document, blob, `foss-earth-frames-${timestampSlug()}.zip`);
  });
  on(exportVideoBtn, "click", () => {
    const result = controller.exportVideoBlob();
    if (!result) return;
    triggerDownload(document, result.blob, `foss-earth-capture-${timestampSlug()}.${result.extension}`);
  });

  // Periodic elapsed-time refresh only while actively recording (zero timers while idle).
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  const syncTimer = (recordingActive: boolean): void => {
    if (recordingActive && tickTimer === null) {
      tickTimer = setInterval(render, 200);
    } else if (!recordingActive && tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };

  let lastStructuralKey = "";
  let lastStatusLabel = "";
  let lastElapsedText = "";
  let lastSamplesText = "";
  let lastFramesText = "";
  let lastBufferText = "";
  let lastScrubberMax = "";
  let lastScrubberVal = "";
  let lastScrubberMeta = "";

  const render = (): void => {
    const state = controller.snapshot();
    const cfg = state.captureConfig;
    const play = state.playbackOptions;
    const structuralKey = `${state.activity}|${state.hasTrack ? 1 : 0}|${state.hasFramesArchive ? 1 : 0}|${state.hasVideo ? 1 : 0}|${state.videoExtension ?? ""}|${state.includeTelemetry ? 1 : 0}|${state.showHudIndicator ? 1 : 0}|${cfg.mode}|${cfg.targetFps}|${cfg.maxEdge}|${cfg.imageFormat}|${cfg.imageQuality}|${play.speed}|${play.loop ? 1 : 0}|${play.mode}|${play.fixedDtMs}|${play.waitForTiles ? 1 : 0}|${play.restoreSkyTime ? 1 : 0}|${play.applySettingsSnapshot ? 1 : 0}|${state.capabilities?.videoLabel ?? ""}|${state.droppedByEncoder}|${state.notice ?? ""}|${state.error ?? ""}`;
    const structuralChanged = structuralKey !== lastStructuralKey;

    const nextStatus = activityLabel(state);
    if (nextStatus !== lastStatusLabel) {
      lastStatusLabel = nextStatus;
      statusText.textContent = nextStatus;
    }

    const nextElapsed = formatTimeMs(state.elapsedMs);
    if (nextElapsed !== lastElapsedText) {
      lastElapsedText = nextElapsed;
      elapsedStat.value.textContent = nextElapsed;
    }
    const nextSamples = String(state.sampleCount);
    if (nextSamples !== lastSamplesText) {
      lastSamplesText = nextSamples;
      samplesStat.value.textContent = nextSamples;
    }
    const nextFrames = `${state.capturedFrames} / ${state.renderedFrames}`;
    if (nextFrames !== lastFramesText) {
      lastFramesText = nextFrames;
      framesStat.value.textContent = nextFrames;
    }
    const nextBuffer = formatBytes(state.captureBytes);
    if (nextBuffer !== lastBufferText) {
      lastBufferText = nextBuffer;
      bufferStat.value.textContent = nextBuffer;
    }

    const nextScrubberMax = String(Math.max(1, Math.round(state.durationMs)));
    if (nextScrubberMax !== lastScrubberMax) {
      lastScrubberMax = nextScrubberMax;
      scrubber.max = nextScrubberMax;
    }
    const nextScrubberVal = String(Math.round(state.playbackTimeMs));
    if (nextScrubberVal !== lastScrubberVal) {
      lastScrubberVal = nextScrubberVal;
      scrubber.value = nextScrubberVal;
    }
    const nextScrubberMeta = state.hasTrack
      ? `${formatTimeMs(state.playbackTimeMs)} / ${formatTimeMs(state.durationMs)} · sample ${state.playbackSampleIndex + 1} of ${state.sampleCount}`
      : "Record camera motion or import a .json / .ndjson track to play back.";
    if (nextScrubberMeta !== lastScrubberMeta) {
      lastScrubberMeta = nextScrubberMeta;
      scrubberMeta.textContent = nextScrubberMeta;
    }

    if (!structuralChanged) return;
    lastStructuralKey = structuralKey;

    element.dataset.activity = state.activity;
    syncTimer(state.activity === "recording");

    const isIdle = state.activity === "idle";
    const isRec = state.activity === "recording" || state.activity === "recording-paused";
    const isPlay = state.activity === "playing" || state.activity === "playing-paused";

    startRecBtn.disabled = !isIdle;
    pauseRecBtn.disabled = !isRec;
    pauseRecBtn.textContent = state.activity === "recording-paused" ? "Resume" : "Pause";
    stopRecBtn.disabled = !isRec;
    clearBtn.disabled = !isIdle || (!state.hasTrack && !state.hasFramesArchive && !state.hasVideo);

    checkChoice(captureModeGroup, captureModeName, cfg.mode);
    const isCameraOnly = cfg.mode === "camera-only";
    const isFramesMode = cfg.mode === "frames";
    rateRow.hidden = isCameraOnly;
    pacerNote.hidden = isCameraOnly;
    maxEdgeGroup.hidden = isCameraOnly;
    formatGroup.hidden = !isFramesMode;
    qualityRow.hidden = !isFramesMode;
    for (const { fps, btn } of fpsButtons) {
      btn.setAttribute("aria-pressed", String(Math.abs(cfg.targetFps - fps) < 0.01));
    }
    if (document.activeElement !== customFpsInput) {
      customFpsInput.value = String(Math.round(cfg.targetFps));
    }
    checkChoice(maxEdgeGroup, maxEdgeName, String(cfg.maxEdge));
    checkChoice(formatGroup, formatName, cfg.imageFormat);
    qualityInput.value = cfg.imageQuality.toFixed(2);
    qualityInput.disabled = cfg.imageFormat === "image/png";
    qualityValue.textContent = cfg.imageFormat === "image/png"
      ? "Lossless"
      : `${Math.round(cfg.imageQuality * 100)}%`;
    telemetryCheck.input.checked = state.includeTelemetry;
    hudIndicatorCheck.input.checked = state.showHudIndicator;

    importBtn.disabled = !isIdle;
    playBtn.disabled = !state.hasTrack || (!isIdle && state.activity !== "playing-paused");
    playBtn.textContent = state.activity === "playing-paused" ? "Resume" : "Play";
    pausePlayBtn.disabled = state.activity !== "playing";
    stopPlayBtn.disabled = !isPlay;
    stepPrevBtn.disabled = !state.hasTrack || isRec;
    stepNextBtn.disabled = !state.hasTrack || isRec;
    scrubber.disabled = !state.hasTrack || isRec;

    for (const { speed, btn } of speedButtons) {
      btn.setAttribute("aria-pressed", String(Math.abs(play.speed - speed) < 0.01));
    }
    loopCheck.input.checked = play.loop;
    checkChoice(timingGroup, timingName, play.mode);
    fixedDtRow.hidden = play.mode !== "fixed-dt";
    if (document.activeElement !== fixedDtInput) {
      fixedDtInput.value = (Math.round(play.fixedDtMs * 10) / 10).toString();
    }
    waitTilesCheck.input.checked = play.waitForTiles;
    restoreSkyCheck.input.checked = play.restoreSkyTime;
    applySettingsCheck.input.checked = play.applySettingsSnapshot;
    captureReplayBtn.disabled = !isIdle || !state.hasTrack;

    exportJsonBtn.disabled = !isIdle || !state.hasTrack;
    exportNdjsonBtn.disabled = !isIdle || !state.hasTrack;
    exportZipBtn.disabled = !isIdle || !state.hasFramesArchive;
    exportVideoBtn.disabled = !isIdle || !state.hasVideo;
    exportVideoBtn.textContent = state.videoExtension ? `Video (.${state.videoExtension})` : "Video (.mp4)";

    const videoOption = captureModeGroup.querySelector<HTMLInputElement>('input[value="video"]');
    if (videoOption) {
      const extension = state.videoExtension ?? (/webm/i.test(state.capabilities?.videoLabel ?? "") ? "webm" : "mp4");
      const label = `Video (${extension.toUpperCase()})`;
      videoOption.setAttribute("aria-label", `Camera + ${label}`);
      if (videoOption.nextElementSibling) videoOption.nextElementSibling.textContent = label;
    }
    capNote.textContent = state.capabilities
      ? `Video encoder: ${state.capabilities.videoLabel}${state.droppedByEncoder > 0 ? ` · ${state.droppedByEncoder} skipped by encoder backpressure` : ""}`
      : "Checking browser video encoder capabilities…";

    if (state.notice) {
      noticeEl.textContent = state.notice;
      noticeEl.hidden = false;
    } else {
      noticeEl.hidden = true;
    }

    if (state.error) {
      errorEl.textContent = state.error;
      errorEl.hidden = false;
    } else {
      errorEl.hidden = true;
    }
  };

  const unsubscribe = controller.subscribe(render);
  disposers.push(unsubscribe);
  render();
  void controller.refreshCapabilities();

  return {
    render,
    destroy(): void {
      syncTimer(false);
      for (const stop of disposers.splice(0)) stop();
      element.replaceChildren();
    },
  };
}
