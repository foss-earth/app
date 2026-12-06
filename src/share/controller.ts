/**
 * A page's live share (docs/docs/proposals/live-sharing.html): hosting one, or following one opened
 * from its link. The link and the choices about it are remembered on this device, so the same link
 * keeps working; a page reloaded while hosting hosts again, and one opened from a link follows again.
 */
import { browserNetwork, guestPorts, hostPorts, type ShareApp } from "./appPorts";
import { SHARE_HOSTING_KEY, isShareKey, newShareKey, normalizeAppAddress, relaySocketUrl, shareInviteUrl, withShareInvite, withoutShareInvite, type ShareInvite } from "./link";
import { createGuestSession, createHostSession, type GuestSession, type GuestStatus, type HostSession, type HostStatus, type NetworkPorts } from "./session";

export interface SharePreferences {
  /** The share's key: the same link works until a new one is made. */
  key: string | null;
  /** The app's address as the people watching open it, when this page's is not one they can reach. */
  address: string;
  /** Optional WebSocket relay when a firewall blocks direct peer-to-peer WebRTC; empty for direct P2P. */
  relay: string;
  /** Whether API keys go along. */
  keys: boolean;
}

export interface ShareState {
  role: "idle" | "host" | "guest";
  /** A session is starting. */
  starting: boolean;
  /** Why the last start failed. */
  error: string | null;
  host: HostStatus | null;
  guest: GuestStatus | null;
  /** The share this page follows or last followed, for Rejoin. */
  invite: ShareInvite | null;
}

export interface ShareController {
  state(): ShareState;
  subscribe(listener: () => void): () => void;
  preferences(): SharePreferences;
  setPreferences(next: Partial<SharePreferences>): void;
  /** The address the people watching open; null before the first share made a key. */
  link(): string | null;
  /** The app's address in the link. */
  appAddress(): string;
  host(): Promise<void>;
  stop(): void;
  /** A new key: the old link stops working. Hosting continues on the new one. */
  newLink(): Promise<void>;
  join(invite: ShareInvite): Promise<void>;
  leave(): void;
  dispose(): void;
}

export const SHARE_PREFERENCES_KEY = "foss-earth.share";

const DEFAULTS: SharePreferences = { key: null, address: "", relay: "", keys: true };

function storageOf(window: Window, kind: "localStorage" | "sessionStorage"): Storage | null {
  try { return window[kind]; } catch { return null; }
}

export function readPreferences(storage: Pick<Storage, "getItem"> | null): SharePreferences {
  let saved: unknown = null;
  try { saved = JSON.parse(storage?.getItem(SHARE_PREFERENCES_KEY) ?? "null"); } catch { saved = null; }
  if (!saved || typeof saved !== "object") return { ...DEFAULTS };
  const value = saved as Record<string, unknown>;
  return {
    key: isShareKey(value.key) ? value.key : null,
    address: typeof value.address === "string" ? value.address : "",
    relay: typeof value.relay === "string" ? value.relay : "",
    keys: typeof value.keys === "boolean" ? value.keys : DEFAULTS.keys,
  };
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const INVALID_RELAY = "This relay address cannot be reached securely. Use https:// or wss://, or leave Relay empty for a direct connection.";

export function createShareController(app: ShareApp, options: { network?: NetworkPorts } = {}): ShareController {
  const { window } = app;
  const network = options.network ?? browserNetwork(window);
  const local = storageOf(window, "localStorage");
  const session = storageOf(window, "sessionStorage");
  const listeners = new Set<() => void>();
  let preferences = readPreferences(local);
  let hostSession: HostSession | null = null;
  let hostCleanup: (() => void) | null = null;
  let guestSession: GuestSession | null = null;
  let guestCleanup: (() => void) | null = null;
  let invite: ShareInvite | null = null;
  let starting = false;
  let error: string | null = null;
  /** Each start; one begun later wins over one still on its way. */
  let attempt = 0;
  let disposed = false;

  const emit = (): void => { for (const listener of [...listeners]) listener(); };
  const save = (): void => { try { local?.setItem(SHARE_PREFERENCES_KEY, JSON.stringify(preferences)); } catch { /* Not remembered; the share still works. */ } };
  const setHosting = (on: boolean): void => {
    try { if (on) session?.setItem(SHARE_HOSTING_KEY, "1"); else session?.removeItem(SHARE_HOSTING_KEY); } catch { /* A reload will not resume. */ }
  };
  const appAddress = (): string => normalizeAppAddress(preferences.address) ?? app.baseUrl;
  /** The address bar holds the invite while following, so a reload follows again. */
  const showInvite = (next: ShareInvite | null): void => {
    const url = new URL(window.location.href);
    url.hash = next ? withShareInvite(url.hash, next) : withoutShareInvite(url.hash);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url.href);
  };

  function stopHosting(sendEnd: boolean): void {
    attempt++;
    if (sendEnd) hostSession?.stop();
    hostSession = null;
    hostCleanup?.(); hostCleanup = null;
  }
  function stopFollowing(): void {
    attempt++;
    guestSession?.leave();
    guestSession = null;
    // The followers put the guest's own tabs back over the next frames, then stop by themselves.
    guestCleanup = null;
  }

  const onPageHide = (): void => {
    // Tear down the host peer synchronously on reload/close so PeerJS frees its deterministic ID
    // immediately, while keeping SHARE_HOSTING_KEY in sessionStorage so a reload resumes hosting.
    // Guests keep their anonymous peer and saved own-tabs intact across reloads.
    hostSession?.stop(true);
  };
  window.addEventListener("pagehide", onPageHide);

  async function host(): Promise<void> {
    if (disposed || hostSession || starting) return;
    if (guestSession) { stopFollowing(); showInvite(null); }
    const configuredRelay = preferences.relay.trim();
    let relayUrl: string | null = null;
    if (configuredRelay) {
      relayUrl = relaySocketUrl(configuredRelay, window.location.href);
      if (!relayUrl) { error = INVALID_RELAY; emit(); return; }
    }
    if (!preferences.key) { preferences = { ...preferences, key: newShareKey(network.crypto) }; save(); }
    const mine = ++attempt;
    const ports = hostPorts(app, () => ({ keys: preferences.keys }));
    starting = true; error = null; emit();
    try {
      const started = await createHostSession({ key: preferences.key!, relayUrl, ports: network, host: ports, changed: emit });
      if (mine !== attempt || disposed) { started.stop(); ports.dispose(); return; }
      hostSession = started;
      hostCleanup = () => ports.dispose();
      setHosting(true);
    } catch (failure) {
      ports.dispose();
      if (mine === attempt) error = message(failure);
    } finally {
      if (mine === attempt) starting = false;
      emit();
    }
  }

  async function join(next: ShareInvite): Promise<void> {
    if (disposed) return;
    if (guestSession && invite?.key === next.key && invite.relay === next.relay) return;
    if (hostSession) { stopHosting(true); setHosting(false); }
    if (guestSession) stopFollowing();
    invite = next;
    let relayUrl: string | null = null;
    if (next.relay) {
      relayUrl = relaySocketUrl(next.relay, window.location.href);
      if (!relayUrl) { error = INVALID_RELAY; emit(); return; }
    }
    showInvite(next);
    const mine = ++attempt;
    const ports = guestPorts(app, network.timers);
    starting = true; error = null; emit();
    try {
      const started = await createGuestSession({ key: next.key, relayUrl, ports: network, guest: ports, changed: emit });
      if (mine !== attempt || disposed) { started.leave(); ports.dispose(); return; }
      guestSession = started;
      guestCleanup = () => ports.dispose();
    } catch (failure) {
      ports.dispose();
      if (mine === attempt) error = message(failure);
    } finally {
      if (mine === attempt) starting = false;
      emit();
    }
  }

  return {
    state: () => ({
      role: hostSession ? "host" : guestSession ? "guest" : "idle",
      starting, error, invite,
      host: hostSession?.status() ?? null,
      guest: guestSession?.status() ?? null,
    }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    preferences: () => ({ ...preferences }),
    setPreferences(next) {
      const before = preferences;
      preferences = { ...preferences, ...next };
      save();
      if (hostSession && next.keys !== undefined && next.keys !== before.keys) hostSession.refreshSettings();
      // Reconnect over direct peer-to-peer or the configured relay when Relay changes.
      if (hostSession && next.relay !== undefined && next.relay.trim() !== before.relay.trim()) {
        stopHosting(true);
        void host();
        return;
      }
      emit();
    },
    link: () => preferences.key ? shareInviteUrl(appAddress(), { key: preferences.key, relay: preferences.relay.trim() || null }) : null,
    appAddress,
    host,
    stop() {
      stopHosting(true);
      setHosting(false);
      starting = false;
      emit();
    },
    async newLink() {
      const hosting = hostSession !== null;
      stopHosting(true);
      preferences = { ...preferences, key: newShareKey(network.crypto) };
      save();
      starting = false;
      emit();
      if (hosting) await host();
    },
    join,
    leave() {
      if (!guestSession) return;
      stopFollowing();
      showInvite(null);
      starting = false;
      emit();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      window.removeEventListener("pagehide", onPageHide);
      // A page going away ends the share for the people watching; a reload in this tab resumes it.
      stopHosting(true);
      if (guestSession) { guestSession.leave(); guestSession = null; }
      guestCleanup?.(); guestCleanup = null;
      listeners.clear();
    },
  };
}
