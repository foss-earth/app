/**
 * A live share's two ends (docs/docs/proposals/live-sharing.html). The host sends what it shows: a
 * full state when it connects and whenever someone joins, then each change. A guest follows it:
 * settings for the session only, the scene and the 360° image, open tabs, and the camera played back
 * smoothly. Both run on ports, so tests drive them without a browser, a globe or a network.
 */
import type { ParameterValue } from "@g-ai/tabs-ui/settings";
import { createShareCipher, type ShareRole } from "./crypto";
import { toBase64Url } from "./link";
import { cameraKey, createPlayer, createSampler, interpolateCamera, interpolateLook, lookKey, type Player, type Timers } from "./motion";
import { connectPeerRoom, type PeerFactory } from "./peerTransport";
import {
  SHARE_PROTOCOL, createSequenceGuard, decodeEnvelope, encodeEnvelope,
  type CameraSample, type LookSample, type SceneShare, type ShareMessage, type WorkspaceShare,
} from "./protocol";
import { diffSettings, type SettingsFollower } from "./settingsMirror";
import { connectRelay, type RelayConnection, type RelayOptions } from "./transport";

export type Connection = "connecting" | "open" | "waiting" | "closed";

export interface NetworkPorts {
  crypto: Crypto;
  /** PeerJS factory for direct peer-to-peer WebRTC sharing (default when no relay is configured). */
  createPeer?: PeerFactory;
  /** WebSocket factory for an explicit WebSocket relay under Connection. */
  createSocket?: RelayOptions["createSocket"];
  onWake?: RelayOptions["onWake"];
  timers: Timers;
  /** Milliseconds on a clock that does not jump, the same for every call on this page. */
  now(): number;
  /** Brief flush window before tearing down an open WebRTC DataChannel on stop/leave. */
  closeFlushMs?: number;
}

export interface PeerStatus {
  connection: Connection;
  /** Why the connection is down, while it is. */
  problem: string | null;
  /** Other pages in the share's room. */
  others: number;
}

interface Peer {
  send(body: ShareMessage): void;
  status(): PeerStatus;
  conflict(): boolean;
  close(immediate?: boolean): void;
}

/** Seals, sends and opens one end's messages, in order, over peer-to-peer WebRTC or a WebSocket relay. */
async function createPeer(options: {
  key: string; relayUrl: string | null; role: ShareRole; ports: NetworkPorts;
  receive(body: ShareMessage, from: string, role: ShareRole): void;
  connected(): void;
  changed(): void;
}): Promise<Peer> {
  const { ports, role } = options;
  const cipher = await createShareCipher(options.key, ports.crypto);
  const id = toBase64Url(ports.crypto.getRandomValues(new Uint8Array(9)));
  const guard = createSequenceGuard();
  let sequence = 0;
  let status: PeerStatus = { connection: "connecting", problem: null, others: 0 };
  let transportConflict = false;
  let opening: Promise<void> = Promise.resolve();
  let sealing: Promise<void> = Promise.resolve();
  let closed = false;
  const update = (next: Partial<PeerStatus>): void => {
    if (closed) return;
    status = { ...status, ...next };
    options.changed();
  };
  const sharedEvents = {
    open() { update({ connection: "open", problem: null }); if (!closed) options.connected(); },
    frame(frame: Uint8Array) {
      // Decryption is asynchronous; one at a time keeps the sender's order.
      opening = opening.then(async () => {
        const opened = await cipher.open(frame);
        if (!opened || closed) return;
        const envelope = decodeEnvelope(opened.plaintext);
        if (!envelope || envelope.from === id || !guard.accept(envelope)) return;
        options.receive(envelope.body, envelope.from, opened.role);
      }).catch(() => {});
    },
    peers(count: number) { update({ others: Math.max(0, count - 1) }); },
    down(reason: string) { update({ connection: "waiting", problem: reason, others: 0 }); },
  };
  let connection: RelayConnection;
  if (options.relayUrl !== null) {
    if (!ports.createSocket) throw new Error("This page cannot open a WebSocket relay connection.");
    connection = connectRelay({
      url: options.relayUrl,
      room: cipher.room,
      createSocket: ports.createSocket,
      onWake: ports.onWake,
      timers: ports.timers,
      events: sharedEvents,
    });
  } else {
    if (!ports.createPeer) throw new Error("This page cannot open a peer-to-peer connection.");
    connection = connectPeerRoom({
      role,
      hostPeerId: cipher.peerId,
      createPeer: ports.createPeer,
      onWake: ports.onWake,
      timers: ports.timers,
      closeFlushMs: ports.closeFlushMs,
      events: {
        ...sharedEvents,
        conflict(active) {
          if (closed || transportConflict === active) return;
          transportConflict = active;
          options.changed();
        },
      },
    });
  }
  return {
    send(body) {
      if (closed) return;
      const plaintext = encodeEnvelope({ from: id, n: ++sequence, body });
      sealing = sealing.then(async () => { connection.send(await cipher.seal(role, plaintext)); }).catch(() => {});
    },
    status: () => status,
    conflict: () => transportConflict,
    close(immediate = false) {
      if (closed) {
        if (immediate) connection.close(true);
        return;
      }
      status = { ...status, connection: "closed", problem: null, others: 0 };
      closed = true;
      if (immediate) {
        connection.close(true);
        return;
      }
      // What was sealed before closing still goes, such as a host's last "end".
      void sealing.finally(() => connection.close());
    },
  };
}

export interface HostPorts {
  /** What a guest follows of this page's settings. */
  settings(): Record<string, ParameterValue>;
  subscribeSettings(listener: () => void): () => void;
  /** The globe camera, or null while something else holds it, such as a 360° image. */
  camera(): Omit<CameraSample, "t"> | null;
  /** The 360° image's view, or null outside one. */
  look(): Omit<LookSample, "t"> | null;
  scene(): SceneShare | null;
  subscribeScene(listener: () => void): () => void;
  workspace(): WorkspaceShare | null;
  subscribeWorkspace(listener: () => void): () => void;
  /** Calls back after each frame the app draws. */
  subscribeFrames(listener: () => void): () => void;
  /** This app's build, so a guest on another can say so. */
  app: string;
}

export interface HostStatus extends PeerStatus {
  /** Another page shares with the same link: the people watching would see both. */
  conflict: boolean;
}

export interface HostSession {
  status(): HostStatus;
  /** Sends settings again now, as after the choice about keys changes. */
  refreshSettings(): void;
  /** Tells everyone the share ended and disconnects. */
  stop(immediate?: boolean): void;
}

const SETTINGS_COALESCE_MS = 50;

export async function createHostSession(options: { key: string; relayUrl: string | null; ports: NetworkPorts; host: HostPorts; changed(): void }): Promise<HostSession> {
  const { ports, host } = options;
  let peer: Peer | null = null;
  let sentSettings: Record<string, ParameterValue> = {};
  let sentScene = "";
  let sentWorkspace = "";
  let settingsTimer: unknown = null;
  const otherHosts = new Set<string>();
  let stopped = false;
  const send = (body: ShareMessage): void => { if (!stopped) peer?.send(body); };
  const stamp = <T extends object>(sample: T): T & { t: number } => ({ ...sample, t: ports.now() });
  const cameraSampler = createSampler<CameraSample>({ key: cameraKey, send: sample => send({ type: "camera", sample }), now: ports.now, timers: ports.timers });
  const lookSampler = createSampler<LookSample>({ key: lookKey, send: sample => send({ type: "look", sample }), now: ports.now, timers: ports.timers });

  function sendState(): void {
    if (stopped) return;
    sentSettings = host.settings();
    const scene = host.scene();
    const workspace = host.workspace();
    sentScene = sceneKey(scene);
    sentWorkspace = JSON.stringify(workspace);
    const camera = host.camera(), look = host.look();
    // Whoever joined has none of the motion sent before: the next pose goes even if it is the last one sent.
    cameraSampler.reset();
    lookSampler.reset();
    send({
      type: "state", protocol: SHARE_PROTOCOL, app: host.app, settings: sentSettings, scene, workspace,
      camera: camera ? stamp(camera) : null, look: look ? stamp(look) : null,
    });
  }

  peer = await createPeer({
    key: options.key, relayUrl: options.relayUrl, role: "host", ports,
    connected: sendState,
    changed: options.changed,
    receive(body, from, role) {
      if (role === "host") {
        const before = otherHosts.size;
        if (body.type === "end") otherHosts.delete(from);
        else otherHosts.add(from);
        if (otherHosts.size !== before) options.changed();
        return;
      }
      if (body.type === "join") sendState();
    },
  });

  const sendSettings = (): void => {
    settingsTimer = null;
    if (stopped) return;
    const next = host.settings();
    const delta = diffSettings(sentSettings, next);
    sentSettings = next;
    if (Object.keys(delta.set).length || delta.unset.length) send({ type: "settings", set: delta.set, unset: delta.unset });
  };
  const offSettings = host.subscribeSettings(() => { settingsTimer ??= ports.timers.setTimeout(sendSettings, SETTINGS_COALESCE_MS); });

  const offScene = host.subscribeScene(() => {
    const scene = host.scene();
    const key = sceneKey(scene);
    if (key === sentScene) return;
    sentScene = key;
    send({ type: "scene", scene });
  });

  const offWorkspace = host.subscribeWorkspace(() => {
    const workspace = host.workspace();
    const key = JSON.stringify(workspace);
    if (!workspace || key === sentWorkspace) return;
    sentWorkspace = key;
    send({ type: "workspace", workspace });
  });

  const offFrames = host.subscribeFrames(() => {
    if (!peer || peer.status().others === 0) return;
    const camera = host.camera();
    if (camera) cameraSampler.offer(stamp(camera));
    const look = host.look();
    if (look) lookSampler.offer(stamp(look));
  });

  return {
    status: () => ({ ...peer!.status(), conflict: otherHosts.size > 0 || peer!.conflict() }),
    refreshSettings() {
      if (settingsTimer !== null) ports.timers.clearTimeout(settingsTimer);
      sendSettings();
    },
    stop(immediate = false) {
      if (stopped) {
        if (immediate) peer!.close(true);
        return;
      }
      if (settingsTimer !== null) ports.timers.clearTimeout(settingsTimer);
      offSettings(); offScene(); offWorkspace(); offFrames();
      cameraSampler.stop(); lookSampler.stop();
      if (!immediate) send({ type: "end" });
      stopped = true;
      peer!.close(immediate);
      options.changed();
    },
  };
}

/** A scene changes for a guest when its source or image does; the view inside is the look stream's. */
function sceneKey(scene: SceneShare | null): string {
  return JSON.stringify(scene ? { source: scene.source, active: scene.active } : null);
}

export interface GuestPorts {
  settings: SettingsFollower;
  /** Puts the camera there; false while it cannot, as inside a 360° image. */
  restoreCamera(sample: CameraSample): boolean;
  /** Turns the open 360° image at once; false while none is open. */
  face(sample: LookSample): boolean;
  scene: { follow(share: SceneShare | null): void; dispose(): void };
  /** Calls back when the scene's phase or image changes: a pose that could not be shown may be now. */
  subscribeScene(listener: () => void): () => void;
  workspace: { follow(share: WorkspaceShare): void; restore(): void; dispose(): void };
  /** Runs the callback before the next frame; returns its cancellation. */
  frame(callback: () => void): () => void;
  /** This app's build. */
  app: string;
}

export type HostPresence = "unknown" | "sharing" | "ended";

export interface GuestStatus extends PeerStatus {
  host: HostPresence;
  /** A host on another protocol: nothing it sends is followed. */
  incompatible: boolean;
  /** The host's app build differs from this one. */
  otherBuild: boolean;
  left: boolean;
}

export interface GuestSession {
  status(): GuestStatus;
  /** Stops following and gives the guest its own settings and tabs back. */
  leave(immediate?: boolean): void;
}

export async function createGuestSession(options: { key: string; relayUrl: string | null; ports: NetworkPorts; guest: GuestPorts; changed(): void }): Promise<GuestSession> {
  const { ports, guest } = options;
  let peer: Peer | null = null;
  let host: HostPresence = "unknown";
  /** The host followed: the last to send its whole state. */
  let hostId: string | null = null;
  let incompatible = false;
  let otherBuild = false;
  let left = false;
  let image = "";
  let cancelFrame: (() => void) | null = null;
  // Each host stamps samples on its own clock, so a new host gets new players.
  const players = (): { camera: Player<CameraSample>; look: Player<LookSample> } => ({
    camera: createPlayer<CameraSample>({ interpolate: interpolateCamera, apply: sample => guest.restoreCamera(sample) }),
    look: createPlayer<LookSample>({ interpolate: interpolateLook, apply: sample => guest.face(sample) }),
  });
  let motion = players();

  const tick = (): void => {
    cancelFrame = null;
    if (left) return;
    const now = ports.now();
    const camera = motion.camera.step(now), look = motion.look.step(now);
    if (camera || look) cancelFrame = guest.frame(tick);
  };
  const play = (): void => { if (!cancelFrame && !left) cancelFrame = guest.frame(tick); };
  const offScene = guest.subscribeScene(() => { motion.camera.retry(); motion.look.retry(); play(); });

  const set = (next: Partial<Pick<GuestStatus, "host" | "incompatible" | "otherBuild">>): void => {
    host = next.host ?? host;
    incompatible = next.incompatible ?? incompatible;
    otherBuild = next.otherBuild ?? otherBuild;
    options.changed();
  };
  const followScene = (scene: SceneShare | null): void => {
    // A view kept from another image would turn this one before the host's arrives.
    const key = sceneKey(scene);
    if (key !== image) { image = key; motion.look.clear(); }
    guest.scene.follow(scene);
  };

  function receive(body: ShareMessage, from: string, role: ShareRole): void {
    if (role !== "host" || left) return;
    const arrived = ports.now();
    if (body.type === "state") {
      if (from !== hostId) { hostId = from; motion = players(); }
      if (body.protocol !== SHARE_PROTOCOL) { set({ incompatible: true, host: "sharing" }); return; }
      set({ incompatible: false, host: "sharing", otherBuild: body.app !== guest.app });
      guest.settings.apply(body.settings, { complete: true });
      followScene(body.scene);
      if (body.workspace) guest.workspace.follow(body.workspace);
      if (body.camera) motion.camera.push(body.camera, arrived);
      if (body.look) motion.look.push(body.look, arrived);
      play();
      return;
    }
    // Until its whole state arrives, a host's changes have nothing to apply to.
    if (from !== hostId || incompatible) return;
    switch (body.type) {
      case "settings": guest.settings.apply(body.set, { unset: body.unset }); break;
      case "scene": followScene(body.scene); break;
      case "workspace": guest.workspace.follow(body.workspace); break;
      case "camera": motion.camera.push(body.sample, arrived); play(); break;
      case "look": motion.look.push(body.sample, arrived); play(); break;
      case "end": set({ host: "ended" }); return;
      default: return;
    }
    if (host !== "sharing") set({ host: "sharing" });
  }

  peer = await createPeer({
    key: options.key, relayUrl: options.relayUrl, role: "guest", ports,
    changed: options.changed,
    connected: () => peer?.send({ type: "join" }),
    receive,
  });

  return {
    status: () => ({ ...peer!.status(), host, incompatible, otherBuild, left }),
    leave(immediate = false) {
      if (left) {
        if (immediate) peer!.close(true);
        return;
      }
      left = true;
      cancelFrame?.();
      cancelFrame = null;
      offScene();
      if (!immediate) peer!.send({ type: "leave" });
      peer!.close(immediate);
      guest.scene.dispose();
      guest.settings.release();
      guest.workspace.restore();
      options.changed();
    },
  };
}
