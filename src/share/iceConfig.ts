/**
 * ICE servers for peer-to-peer live sharing (docs/docs/proposals/live-sharing.html).
 *
 * Matches 0SFS remote control: STUN discovers addresses for direct peer-to-peer connections, while
 * `VITE_ICE_SERVERS` (build time) or `localStorage["foss-earth.share.ice-servers"]` (per device)
 * allows supplying a TURN relay for restrictive firewalls or symmetric NATs.
 */

export const SHARE_ICE_SERVERS_STORAGE_KEY = "foss-earth.share.ice-servers";

/** Independent public STUN servers, so one blocked or rate-limited host does not stall setup. */
export const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  { urls: "stun:stun.cloudflare.com:3478" },
];

function isIceServer(value: unknown): value is RTCIceServer {
  if (typeof value !== "object" || value === null) return false;
  const server = value as Record<string, unknown>;
  const urls = server.urls;
  const valid = (url: unknown): boolean => typeof url === "string" && /^(stun|stuns|turn|turns):/i.test(url) && url.length <= 512;
  if (!(typeof urls === "string" ? valid(urls) : Array.isArray(urls) && urls.length > 0 && urls.every(valid))) return false;
  if (server.username !== undefined && typeof server.username !== "string") return false;
  if (server.credential !== undefined && typeof server.credential !== "string") return false;
  return true;
}

export function parseIceServers(value: string | null | undefined): RTCIceServer[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const servers = list.filter(isIceServer);
    return servers.length > 0 && servers.length === list.length ? servers : null;
  } catch {
    return null;
  }
}

export interface IceConfigSource {
  servers: RTCIceServer[];
  origin: "default" | "build" | "device";
}

export function resolveIceServers(storage?: Pick<Storage, "getItem"> | null): IceConfigSource {
  let store = storage;
  if (store === undefined) {
    try { store = typeof localStorage === "undefined" ? null : localStorage; } catch { store = null; }
  }
  try {
    const device = parseIceServers(store?.getItem(SHARE_ICE_SERVERS_STORAGE_KEY));
    if (device) return { servers: device, origin: "device" };
  } catch { /* Private browsing can throw on read; fall through to the build list. */ }
  const build = parseIceServers((import.meta.env as Record<string, string | undefined> | undefined)?.VITE_ICE_SERVERS);
  if (build) return { servers: build, origin: "build" };
  return { servers: DEFAULT_ICE_SERVERS, origin: "default" };
}
