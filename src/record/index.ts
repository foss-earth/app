/**
 * Thin eager shell for the Record tab (`host:record`)
 * (docs/docs/proposals/camera-recording-capture.html).
 *
 * Kept tiny so the startup bundle stays lean: all recording, playback, ZIP,
 * MP4 muxing, and panel code lives in `feature.ts`'s lazy chunk.
 * Also supports an opt-in HUD bar chip (off by default; tab-only status is default)
 * and a lazy programmatic agent port for automated bug reproduction.
 */
import type {
  PlaybackOptions,
  PlaybackTimingMode,
  RecorderActivityState,
  RecorderAgentStatus,
  RecorderAppPorts,
  RecorderController,
  RecorderSkyEnvironment,
  RecorderStateSnapshot,
} from "./controller";
import type { MountedCameraRecorder } from "./feature";

export type {
  PlaybackOptions,
  PlaybackTimingMode,
  RecorderActivityState,
  RecorderAgentStatus,
  RecorderAppPorts,
  RecorderController,
  RecorderSkyEnvironment,
  RecorderStateSnapshot,
};

export const RECORD_TAB_ID = "host:record" as const;

export interface RecorderHudStatus {
  visible: boolean;
  activity: RecorderStateSnapshot["activity"];
  label: string;
}

export interface AgentRecorderPort {
  status(): Promise<RecorderAgentStatus>;
  load(input: unknown, options?: { restoreSkyTime?: boolean; applySettingsSnapshot?: boolean }): Promise<RecorderAgentStatus>;
  play(options?: Partial<PlaybackOptions> & { startTimeMs?: number }): Promise<RecorderAgentStatus>;
  step(options: { sampleIndex?: number; timeMs?: number; delta?: number }): Promise<{ sample: unknown; status: RecorderAgentStatus }>;
  stop(): Promise<RecorderAgentStatus>;
}

export interface CameraRecorderHandle {
  /** The Record tab's content element. */
  readonly element: HTMLElement;
  /** Called when the Record tab becomes visible so its UI chunk loads. */
  shown(): void;
  /** Programmatic agent bridge port (loads the lazy feature only when called). */
  readonly agent: AgentRecorderPort;
  dispose(): void;
}

export interface CameraRecorderShellOptions {
  ports: RecorderAppPorts;
  load(): Promise<typeof import("./feature")>;
  onHudStatus?(status: RecorderHudStatus): void;
}

function formatHudLabel(snapshot: RecorderStateSnapshot): string {
  const sec = (snapshot.activity === "playing" || snapshot.activity === "playing-paused"
    ? snapshot.playbackTimeMs
    : snapshot.elapsedMs) / 1000;
  const timeText = `${sec.toFixed(1)}s`;
  if (snapshot.activity === "recording") return `REC ${timeText}`;
  if (snapshot.activity === "recording-paused") return `REC paused ${timeText}`;
  if (snapshot.activity === "playing") return `PLAY ${timeText}`;
  if (snapshot.activity === "playing-paused") return `PLAY paused ${timeText}`;
  if (snapshot.activity === "finalizing") return "Finalizing…";
  return "";
}

export function createCameraRecorder(options: CameraRecorderShellOptions): CameraRecorderHandle {
  const { ports } = options;
  const document = ports.window.document;
  const element = document.createElement("div");
  element.className = "foss-earth-status-section foss-earth-record";

  const note = (text: string): HTMLParagraphElement => {
    const p = document.createElement("p");
    p.className = "foss-earth-choices__note";
    p.textContent = text;
    return p;
  };
  element.append(note("Loading recorder…"));

  let mounted: MountedCameraRecorder | null = null;
  let loading: Promise<MountedCameraRecorder | null> | null = null;
  let disposed = false;

  const pushHud = (snapshot: RecorderStateSnapshot): void => {
    const active = snapshot.activity !== "idle";
    options.onHudStatus?.({
      visible: Boolean(snapshot.showHudIndicator && active),
      activity: snapshot.activity,
      label: active ? formatHudLabel(snapshot) : "",
    });
  };

  const mount = (): Promise<MountedCameraRecorder | null> => loading ??= options.load().then(
    feature => {
      if (disposed) return null;
      mounted = feature.mountCameraRecorder(ports, element, pushHud);
      return mounted;
    },
    (err: unknown) => {
      loading = null;
      if (!disposed) {
        element.replaceChildren(note(`Recorder could not load. ${err instanceof Error ? err.message : String(err)}`));
      }
      return null;
    },
  );

  const ensureController = async (): Promise<RecorderController> => {
    const ready = await mount();
    if (!ready) throw new Error("Camera recorder failed to load.");
    return ready.controller;
  };

  const agent: AgentRecorderPort = {
    async status() {
      if (!mounted) {
        return {
          activity: "idle",
          hasTrack: false,
          sampleCount: 0,
          durationMs: 0,
          playbackTimeMs: 0,
          playbackSampleIndex: 0,
          renderedFrames: 0,
          capturedFrames: 0,
          error: null,
        };
      }
      return mounted.controller.agentStatus();
    },
    async load(input, opts) {
      const controller = await ensureController();
      if (opts?.restoreSkyTime !== undefined || opts?.applySettingsSnapshot !== undefined) {
        controller.setPlaybackOptions({
          ...(opts.restoreSkyTime !== undefined ? { restoreSkyTime: opts.restoreSkyTime } : {}),
          ...(opts.applySettingsSnapshot !== undefined ? { applySettingsSnapshot: opts.applySettingsSnapshot } : {}),
        });
      }
      controller.loadTrack(typeof input === "string" ? input : (input as never));
      return controller.agentStatus();
    },
    async play(opts) {
      const controller = await ensureController();
      const started = await controller.startPlayback(opts);
      if (!started) throw new Error(controller.snapshot().error ?? "Could not start playback.");
      return controller.agentStatus();
    },
    async step(opts) {
      const controller = await ensureController();
      let sample: unknown = null;
      if (typeof opts.sampleIndex === "number") sample = controller.stepSample(opts.sampleIndex);
      else if (typeof opts.timeMs === "number") sample = controller.seek(opts.timeMs);
      else if (typeof opts.delta === "number") sample = controller.stepBy(opts.delta);
      else sample = controller.stepBy(1);
      if (!sample) throw new Error("No camera track is loaded to step.");
      return { sample, status: controller.agentStatus() };
    },
    async stop() {
      if (!mounted) return agent.status();
      const activity = mounted.controller.snapshot().activity;
      if (activity === "recording" || activity === "recording-paused") {
        await mounted.controller.stopRecording();
      } else if (activity === "playing" || activity === "playing-paused") {
        await mounted.controller.stopPlayback();
      }
      return mounted.controller.agentStatus();
    },
  };

  return {
    element,
    shown() { void mount(); },
    agent,
    dispose() {
      if (disposed) return;
      disposed = true;
      options.onHudStatus?.({ visible: false, activity: "idle", label: "" });
      mounted?.dispose();
      mounted = null;
    },
  };
}
