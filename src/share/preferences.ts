/** Device preferences shared by live sharing and opt-in remote agent control. */
import { isShareKey } from "./link";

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

export const SHARE_PREFERENCES_KEY = "foss-earth.share";

const DEFAULTS: SharePreferences = { key: null, address: "", relay: "", keys: true };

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
