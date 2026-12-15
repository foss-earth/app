/** Browser network ports shared by live sharing and opt-in remote agent control. */
import { createBrowserPeerFactory } from "./peerTransport";
import type { NetworkPorts } from "./session";

function localStorageOf(window: Window): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function browserNetwork(window: Window): NetworkPorts {
  return {
    crypto: window.crypto,
    createPeer: createBrowserPeerFactory(localStorageOf(window)),
    createSocket: url => new (window as Window & typeof globalThis).WebSocket(url),
    closeFlushMs: 80,
    onWake(callback) {
      const visible = (): void => { if (window.document.visibilityState === "visible") callback(); };
      window.addEventListener("online", callback);
      window.addEventListener("focus", callback);
      window.document.addEventListener("visibilitychange", visible);
      return () => {
        window.removeEventListener("online", callback);
        window.removeEventListener("focus", callback);
        window.document.removeEventListener("visibilitychange", visible);
      };
    },
    timers: { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: handle => window.clearTimeout(handle as number) },
    now: () => window.performance.now(),
  };
}
