/**
 * Opt-in remote agent host that works in every FOSS Earth build (production GitHub Pages,
 * preview, and dev) over PeerJS WebRTC data channels (or an optional WebSocket relay).
 *
 * Off by default on every page load. Reuses live sharing's NetworkPorts, PeerJS transport,
 * chunking, HKDF/AES-GCM channel sealing, and the shared agent RPC host (src/agent/host.ts).
 */
import type { ShareCipher } from "../share/crypto";
import { relaySocketUrl } from "../share/link";
import { createAgentCipher, newPairingCode } from "../share/pairingCode";
import {
  connectPeerRoom,
  readPeerRoute,
  type PeerDataConnectionLike,
  type PeerRoomConnection,
} from "../share/peerTransport";
import type { NetworkPorts } from "../share/session";
import { connectRelay, type RelayConnection } from "../share/transport";
import { createAgentAccessPolicy, type AgentClientIdentity } from "./accessPolicy";
import { createAgentApprovalModal, type AgentApprovalModal, type ApprovalOutcome } from "./approvalModal";
import { createLastFrameCache, type LastFrameCache } from "./frameCache";
import { AGENT_ACTION_METHODS, AGENT_METHODS, handleAgentCall, type ExposedAgentApp } from "./host";
import {
  AGENT_CHANNEL_LABEL,
  AGENT_MAX_FRAME_BYTES,
  AGENT_MAX_PEERS,
  decodeAgentToHost,
  encodeAgentMessage,
  type AgentHostSummary,
  type HostToAgentMessage,
} from "./protocol";
import { redactPageUrl } from "./redact";

export type RemoteAgentConnectionState = "off" | "connecting" | "open" | "waiting";

export interface ConnectedRemoteAgent {
  readonly peerKey: string;
  readonly clientId: string;
  readonly label: string;
  readonly address: string | null;
}

export interface RemoteAgentState {
  readonly enabled: boolean;
  readonly connection: RemoteAgentConnectionState;
  readonly pairingCode: string | null;
  readonly problem: string | null;
  readonly connectedAgents: readonly ConnectedRemoteAgent[];
  readonly pendingCount: number;
  readonly allowPairedLan?: boolean;
  readonly blockedCount: number;
}

export interface RemoteAgentController {
  state(): RemoteAgentState;
  subscribe(listener: () => void): () => void;
  enable(): Promise<void>;
  disable(): void;
  newCode(): Promise<void>;
  disconnectAll(): void;
  clearBlocked(): void;
  setRelay(relay: string): void;
  dispose(): void;
}

export interface RemoteAgentHostOptions {
  window: Window;
  app: ExposedAgentApp;
  build: string;
  network: NetworkPorts;
  /** Visible app name shown in the approval popup and pending status (defaults to "FOSS Earth"). */
  appName?: string;
  relay?: string;
  /** Accept a verified pairing code on a direct LAN route without another click. */
  allowPairedLan?: boolean;
  modal?: AgentApprovalModal;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
}

const MAX_PENDING_PROMPTS = 5;
const DISCONNECT_FLUSH_MS = 80;
const INVALID_RELAY = "This relay address cannot be reached securely. Use https:// or wss://, or leave Relay empty for a direct connection.";

interface QueuedPrompt {
  readonly peerKey: string;
  readonly identity: AgentClientIdentity;
  readonly priorDenials: number;
  readonly canBlock: boolean;
  cancel: (() => void) | null;
  canceled: boolean;
}

function defaultStorage(window: Window): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function createRemoteAgentHost(options: RemoteAgentHostOptions): RemoteAgentController {
  const { window, app, build, network } = options;
  const appName = options.appName?.trim() || "FOSS Earth";
  const modal = options.modal ?? createAgentApprovalModal(window.document, { appName });
  const ownsModal = options.modal === undefined;
  const policy = createAgentAccessPolicy({
    storage: options.storage === undefined ? defaultStorage(window) : options.storage,
  });

  const listeners = new Set<() => void>();
  const peerConnections = new Map<string, PeerDataConnectionLike>();
  const authenticated = new Map<string, ConnectedRemoteAgent & { byLanCode?: boolean }>();
  const pendingByPeer = new Map<string, QueuedPrompt>();
  const promptQueue: QueuedPrompt[] = [];

  let relayPreference = options.relay?.trim() ?? "";
  let enabled = false;
  let connectionState: RemoteAgentConnectionState = "off";
  let pairingCode: string | null = null;
  let problem: string | null = null;
  let transport: PeerRoomConnection | RelayConnection | null = null;
  let cipher: ShareCipher | null = null;
  let frameCache: LastFrameCache | null = null;
  let activePrompt: QueuedPrompt | null = null;
  let opening: Promise<void> = Promise.resolve();
  let sealing: Promise<void> = Promise.resolve();
  let generation = 0;
  let disposed = false;

  const emit = (): void => { for (const listener of [...listeners]) listener(); };

  const hostSummary = (): AgentHostSummary => ({
    href: redactPageUrl(window.location?.href ?? ""),
    build,
    viewport: {
      width: window.innerWidth || 0,
      height: window.innerHeight || 0,
      devicePixelRatio: window.devicePixelRatio || 1,
    },
  });

  const isPeerRoom = (conn: PeerRoomConnection | RelayConnection | null): conn is PeerRoomConnection =>
    Boolean(conn && "sendTo" in conn && typeof conn.sendTo === "function");

  const sealAndSend = (
    activeCipher: ShareCipher,
    activeTransport: PeerRoomConnection | RelayConnection,
    peerKey: string | null,
    message: HostToAgentMessage,
    requireCurrent: boolean,
  ): void => {
    const plaintext = encodeAgentMessage(message);
    sealing = sealing.then(async () => {
      if (requireCurrent && (cipher !== activeCipher || transport !== activeTransport)) return;
      const frame = await activeCipher.seal("host", plaintext);
      if (requireCurrent && (cipher !== activeCipher || transport !== activeTransport)) return;
      if (peerKey !== null && isPeerRoom(activeTransport)) activeTransport.sendTo(peerKey, frame);
      else activeTransport.send(frame);
    }).catch(() => {});
  };

  const sendMessage = (peerKey: string | null, message: HostToAgentMessage): void => {
    if (!cipher || !transport) return;
    sealAndSend(cipher, transport, peerKey, message, true);
  };

  const closePeerSoon = (peerKey: string, immediate = false): void => {
    const activeTransport = transport;
    if (!isPeerRoom(activeTransport)) return;
    if (immediate) {
      activeTransport.disconnectPeer(peerKey);
      return;
    }
    void sealing.finally(() => {
      if (transport !== activeTransport) return;
      network.timers.setTimeout(() => {
        if (transport === activeTransport) activeTransport.disconnectPeer(peerKey);
      }, DISCONNECT_FLUSH_MS);
    });
  };

  const cancelPendingForPeer = (peerKey: string): void => {
    const entry = pendingByPeer.get(peerKey);
    if (!entry) return;
    pendingByPeer.delete(peerKey);
    entry.canceled = true;
    const queueIndex = promptQueue.indexOf(entry);
    if (queueIndex >= 0) promptQueue.splice(queueIndex, 1);
    entry.cancel?.();
    emit();
  };

  const cancelAllPending = (): void => {
    for (const entry of [...pendingByPeer.values()]) {
      entry.canceled = true;
      entry.cancel?.();
    }
    pendingByPeer.clear();
    promptQueue.length = 0;
  };

  const drainPromptQueue = (): void => {
    if (activePrompt || !enabled || disposed) return;
    const next = promptQueue.shift();
    if (!next) return;
    if (next.canceled || !pendingByPeer.has(next.peerKey)) {
      drainPromptQueue();
      return;
    }
    activePrompt = next;
    const myGen = generation;
    const handle = modal.prompt({
      clientId: next.identity.clientId,
      label: next.identity.label,
      address: next.identity.address,
      priorDenials: next.priorDenials,
      canBlock: next.canBlock,
    });
    next.cancel = handle.cancel;
    void handle.promise.then((outcome: ApprovalOutcome) => {
      if (activePrompt === next) activePrompt = null;
      const stillPending = pendingByPeer.delete(next.peerKey);
      if (!stillPending || next.canceled || !enabled || disposed || myGen !== generation) {
        emit();
        drainPromptQueue();
        return;
      }
      if (outcome === "approve") {
        // A new internet connection must ask again, even if it reuses a client ID.
        if (!options.allowPairedLan) policy.approve(next.identity);
        authenticated.set(next.peerKey, { peerKey: next.peerKey, ...next.identity });
        sendMessage(next.peerKey, { type: "hello-ack", status: "approved", host: hostSummary() });
      } else if (outcome === "block" && next.canBlock) {
        policy.block(next.identity);
        sendMessage(next.peerKey, { type: "hello-ack", status: "blocked", reason: "This client has been blocked." });
        closePeerSoon(next.peerKey);
      } else {
        policy.deny(next.identity);
        sendMessage(next.peerKey, { type: "hello-ack", status: "denied", reason: "The connection request was denied." });
        closePeerSoon(next.peerKey);
      }
      emit();
      drainPromptQueue();
    });
  };

  const handleHello = async (peerKey: string, clientId: string, label: string, myGen: number): Promise<void> => {
    if (!enabled || disposed || myGen !== generation) return;
    if (authenticated.has(peerKey) || pendingByPeer.has(peerKey)) return;
    const conn = peerConnections.get(peerKey);
    if (!conn && isPeerRoom(transport)) return;
    const route = conn ? await readPeerRoute(conn) : null;
    const address = route?.address ?? null;
    if (!enabled || disposed || myGen !== generation) return;
    if (conn && peerConnections.get(peerKey) !== conn) return;

    const identity: AgentClientIdentity = { clientId, label, address };
    const evaluation = policy.evaluate(identity);
    if (evaluation.decision === "blocked") {
      sendMessage(peerKey, { type: "hello-ack", status: "blocked", reason: "This client has been blocked." });
      closePeerSoon(peerKey);
      return;
    }
    // handleFrame authenticates the hello with this session's code before calling us.
    // Never trust a client's own claim to be local or reuse a LAN grant on another route.
    const byLanCode = options.allowPairedLan === true && route?.directLan === true;
    if (byLanCode || evaluation.decision === "approved") {
      authenticated.set(peerKey, { peerKey, ...identity, byLanCode });
      sendMessage(peerKey, { type: "hello-ack", status: "approved", host: hostSummary() });
      emit();
      return;
    }
    if (pendingByPeer.size >= MAX_PENDING_PROMPTS) {
      sendMessage(peerKey, { type: "hello-ack", status: "denied", reason: "Too many pending control requests." });
      closePeerSoon(peerKey);
      return;
    }
    const entry: QueuedPrompt = {
      peerKey,
      identity,
      priorDenials: evaluation.priorDenials,
      canBlock: evaluation.canBlock,
      cancel: null,
      canceled: false,
    };
    pendingByPeer.set(peerKey, entry);
    promptQueue.push(entry);
    sendMessage(peerKey, { type: "hello-ack", status: "pending", reason: `Waiting for approval in ${appName}.` });
    emit();
    drainPromptQueue();
  };

  const handleRpc = async (
    peerKey: string,
    requestId: string,
    method: string,
    params: Record<string, unknown> | undefined,
    confirm: boolean | undefined,
    myGen: number,
  ): Promise<void> => {
    if (!enabled || disposed || myGen !== generation) return;
    const grant = authenticated.get(peerKey);
    if (!grant) {
      sendMessage(peerKey, { type: "reply", requestId, ok: false, error: "Not approved to control this tab." });
      return;
    }
    if (grant.byLanCode) {
      // ICE can switch to another pair without closing the data channel.
      const conn = peerConnections.get(peerKey);
      const route = conn ? await readPeerRoute(conn) : null;
      if (myGen !== generation || authenticated.get(peerKey) !== grant) return;
      if (!route?.directLan || route.address !== grant.address) {
        authenticated.delete(peerKey);
        sendMessage(peerKey, { type: "reply", requestId, ok: false, error: "The network route changed. Please retry after approval." });
        await handleHello(peerKey, grant.clientId, grant.label, myGen);
        return;
      }
    }
    if (!AGENT_METHODS.has(method)) {
      sendMessage(peerKey, { type: "reply", requestId, ok: false, error: `Unknown agent method ${method}.` });
      return;
    }
    if (AGENT_ACTION_METHODS.has(method) && confirm !== true) {
      sendMessage(peerKey, { type: "reply", requestId, ok: false, error: "Pass confirm: true to change the running app." });
      return;
    }
    try {
      const targetApp = frameCache ? { ...app, lastFrame: frameCache } : app;
      const result = await handleAgentCall(method, params ?? {}, targetApp);
      if (!enabled || disposed || myGen !== generation) return;
      sendMessage(peerKey, { type: "reply", requestId, ok: true, result });
    } catch (error) {
      if (!enabled || disposed || myGen !== generation) return;
      const message = error instanceof Error ? error.message.slice(0, 400) : "The tab could not answer.";
      sendMessage(peerKey, { type: "reply", requestId, ok: false, error: message });
    }
  };

  const teardownTransport = (immediate: boolean, notifyReason?: string): void => {
    generation += 1;
    cancelAllPending();
    const currentTransport = transport;
    const currentCipher = cipher;
    if (!immediate && notifyReason && currentCipher && currentTransport && authenticated.size > 0) {
      for (const peerKey of authenticated.keys()) {
        sealAndSend(currentCipher, currentTransport, peerKey, { type: "revoked", reason: notifyReason }, false);
      }
    }
    authenticated.clear();
    peerConnections.clear();
    transport = null;
    cipher = null;
    if (currentTransport) {
      if (immediate) currentTransport.close(true);
      else void sealing.finally(() => currentTransport.close());
    }
  };

  const startListening = async (code: string): Promise<void> => {
    teardownTransport(true);
    const myGen = ++generation;
    let relayUrl: string | null = null;
    if (relayPreference) {
      relayUrl = relaySocketUrl(relayPreference, window.location?.href ?? "https://localhost/");
      if (!relayUrl) {
        problem = INVALID_RELAY;
        connectionState = "waiting";
        emit();
        return;
      }
    }
    enabled = true;
    pairingCode = code;
    connectionState = "connecting";
    problem = null;
    emit();

    let nextCipher: ShareCipher;
    try {
      nextCipher = await createAgentCipher(code, network.crypto);
    } catch (error) {
      if (myGen !== generation || disposed) return;
      problem = error instanceof Error ? error.message : String(error);
      connectionState = "waiting";
      emit();
      return;
    }
    if (myGen !== generation || disposed || !enabled) return;
    cipher = nextCipher;

    const handleFrame = (frame: Uint8Array, peerId?: string): void => {
      opening = opening.then(async () => {
        if (myGen !== generation || disposed || !enabled || cipher !== nextCipher) return;
        const opened = await nextCipher.open(frame);
        if (!opened || opened.role !== "guest") return;
        const message = decodeAgentToHost(opened.plaintext);
        if (!message) return;
        const peerKey = peerId ?? (message.type === "hello" ? message.clientId : "__relay__");
        if (message.type === "hello") {
          await handleHello(peerKey, message.clientId, message.label, myGen);
          return;
        }
        if (message.type === "bye") {
          cancelPendingForPeer(peerKey);
          if (authenticated.delete(peerKey)) emit();
          closePeerSoon(peerKey, true);
          return;
        }
        if (message.type === "rpc") {
          const targetKey = peerId ?? [...authenticated.keys()][0] ?? peerKey;
          void handleRpc(targetKey, message.requestId, message.method, message.params, message.confirm, myGen);
        }
      }).catch(() => {});
    };

    if (relayUrl !== null) {
      if (!network.createSocket) {
        problem = "This page cannot open a WebSocket relay connection.";
        connectionState = "waiting";
        emit();
        return;
      }
      transport = connectRelay({
        url: relayUrl,
        room: nextCipher.room,
        createSocket: network.createSocket,
        onWake: network.onWake,
        timers: network.timers,
        events: {
          open() {
            if (myGen !== generation || !enabled) return;
            connectionState = "open";
            problem = null;
            emit();
          },
          frame: handleFrame,
          peers() { /* Agent list tracks approved handshakes, not raw relay sockets. */ },
          down(reason) {
            if (myGen !== generation || !enabled) return;
            cancelAllPending();
            authenticated.clear();
            connectionState = "waiting";
            problem = reason;
            emit();
          },
        },
      });
      return;
    }

    if (!network.createPeer) {
      problem = "This page cannot open a peer-to-peer connection.";
      connectionState = "waiting";
      emit();
      return;
    }

    transport = connectPeerRoom({
      role: "host",
      hostPeerId: nextCipher.peerId,
      createPeer: network.createPeer,
      channelLabel: AGENT_CHANNEL_LABEL,
      maxFrameBytes: AGENT_MAX_FRAME_BYTES,
      maxGuests: AGENT_MAX_PEERS,
      onWake: network.onWake,
      timers: network.timers,
      closeFlushMs: network.closeFlushMs,
      events: {
        open() {
          if (myGen !== generation || !enabled) return;
          connectionState = "open";
          problem = null;
          emit();
        },
        frame: handleFrame,
        peers() { /* Connected count is tracked after approval. */ },
        peerOpen(peerId, conn) {
          if (myGen !== generation || !enabled) return;
          peerConnections.set(peerId, conn);
        },
        peerClose(peerId) {
          if (myGen !== generation) return;
          peerConnections.delete(peerId);
          cancelPendingForPeer(peerId);
          if (authenticated.delete(peerId)) emit();
        },
        down(reason) {
          if (myGen !== generation || !enabled) return;
          cancelAllPending();
          authenticated.clear();
          peerConnections.clear();
          connectionState = "waiting";
          problem = reason;
          emit();
        },
      },
    });
  };

  const rotateCode = async (reason: string): Promise<void> => {
    if (disposed || !enabled) return;
    policy.revokeAll();
    teardownTransport(false, reason);
    await startListening(newPairingCode(network.crypto));
  };

  const onPageHide = (): void => {
    if (!enabled) return;
    teardownTransport(true);
  };
  window.addEventListener("pagehide", onPageHide);

  return {
    state: () => ({
      enabled,
      connection: enabled ? connectionState : "off",
      pairingCode: enabled ? pairingCode : null,
      problem: enabled ? problem : null,
      connectedAgents: [...authenticated.values()],
      pendingCount: pendingByPeer.size,
      allowPairedLan: options.allowPairedLan === true,
      blockedCount: policy.blockedCount(),
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async enable() {
      if (disposed || enabled) return;
      // A pairing code is only useful if this tab can open an encrypted channel.
      if (!network.crypto?.subtle) {
        enabled = true;
        pairingCode = null;
        connectionState = "waiting";
        problem = "Agent control needs browser encryption. Open the map over HTTPS or localhost, then enable Visible again.";
        emit();
        return;
      }
      frameCache ??= createLastFrameCache(app.runtime.engine, window.document);
      const code = newPairingCode(network.crypto);
      await startListening(code);
    },
    disable() {
      if (!enabled) return;
      enabled = false;
      connectionState = "off";
      pairingCode = null;
      problem = null;
      frameCache?.dispose();
      frameCache = null;
      policy.revokeAll();
      teardownTransport(false, "Agent visibility was turned off.");
      emit();
    },
    newCode: () => rotateCode("Pairing code was rotated."),
    disconnectAll() {
      if (!enabled) return;
      if (options.allowPairedLan) {
        // A disconnect would otherwise immediately authorize a redial with the old code.
        void rotateCode("Disconnected by user.");
        return;
      }
      policy.revokeAll();
      cancelAllPending();
      const peers = [...authenticated.keys()];
      authenticated.clear();
      for (const peerKey of peers) {
        sendMessage(peerKey, { type: "revoked", reason: "Disconnected by user." });
        closePeerSoon(peerKey);
      }
      emit();
    },
    clearBlocked() {
      policy.clearBlocked();
      emit();
    },
    setRelay(relay) {
      const trimmed = relay.trim();
      if (trimmed === relayPreference) return;
      relayPreference = trimmed;
      if (enabled && pairingCode) void startListening(pairingCode);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      enabled = false;
      window.removeEventListener("pagehide", onPageHide);
      frameCache?.dispose();
      frameCache = null;
      policy.revokeAll();
      teardownTransport(true);
      if (ownsModal) modal.destroy();
      listeners.clear();
    },
  };
}
