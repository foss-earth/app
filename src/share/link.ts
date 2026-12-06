/**
 * A share's link: the app's address with `#sharekey=<key>`, and `&relay=<address>` when the relay is
 * not the server the app comes from. The key stays in the fragment, which a browser never sends to a
 * server, and its name holds "key", so the dev agent bridge's redaction already leaves it out.
 */
export const SHARE_KEY_PARAM = "sharekey";
export const SHARE_RELAY_PARAM = "relay";
/** Where the relay answers on the server that serves the app (vite/shareRelay.ts). */
export const SHARE_RELAY_PATH = "/__foss-earth/share";
/** Set in a tab's session storage while it hosts, so a reload hosts again. */
export const SHARE_HOSTING_KEY = "foss-earth.share.hosting";
/** The Share tab's id among the app's tabs (createGlobeApp). */
export const SHARE_TAB_ID = "host:share";
const KEY = /^[A-Za-z0-9_-]{43}$/;

export interface ShareInvite {
  /** 32 random bytes, base64url. */
  key: string;
  /** The relay's address when it is not the app's own server. */
  relay: string | null;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text.length % 4) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

export function newShareKey(random: Pick<Crypto, "getRandomValues">): string {
  return toBase64Url(random.getRandomValues(new Uint8Array(32)));
}

export function isShareKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

/** A relay address a page may use: https or wss, or http and ws on this device only. */
export function relaySocketUrl(relay: string | null, pageUrl: string): string | null {
  let url: URL;
  try { url = new URL(relay ?? SHARE_RELAY_PATH, pageUrl); } catch { return null; }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) return null;
  if (url.username || url.password) return null;
  if (url.pathname === "/" || url.pathname === "") url.pathname = SHARE_RELAY_PATH;
  url.hash = "";
  url.search = "";
  return url.href;
}

/** The invite in a page's fragment, or null. */
export function readShareInvite(hash: string): ShareInvite | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const key = params.get(SHARE_KEY_PARAM);
  if (!isShareKey(key)) return null;
  const relay = params.get(SHARE_RELAY_PARAM)?.trim() || null;
  return { key, relay };
}

/** The page's fragment without the invite, for leaving a share: "" when nothing else was there. */
export function withoutShareInvite(hash: string): string {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  params.delete(SHARE_KEY_PARAM);
  params.delete(SHARE_RELAY_PARAM);
  const rest = params.toString();
  return rest ? `#${rest}` : "";
}

/** The page's fragment with this invite in it, keeping anything else there. */
export function withShareInvite(hash: string, invite: ShareInvite): string {
  const params = new URLSearchParams(withoutShareInvite(hash).replace(/^#/, ""));
  params.set(SHARE_KEY_PARAM, invite.key);
  if (invite.relay) params.set(SHARE_RELAY_PARAM, invite.relay);
  return `#${params.toString()}`;
}

/** The link someone opens to watch: the app's address with the invite as its fragment. */
export function shareInviteUrl(appUrl: string, invite: ShareInvite): string {
  const url = new URL(appUrl);
  const params = new URLSearchParams();
  params.set(SHARE_KEY_PARAM, invite.key);
  if (invite.relay) params.set(SHARE_RELAY_PARAM, invite.relay);
  url.hash = params.toString();
  return url.href;
}

/** The app address another device can open, or null when it is not a web address. */
export function normalizeAppAddress(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  url.search = "";
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return url.href;
}

/** True when only this device or its network can open the address, so a link to it reaches no one far away. */
export function isLocalAddress(address: string): boolean {
  let host: string;
  try { host = new URL(address).hostname.replace(/^\[|\]$/g, "").toLowerCase(); } catch { return true; }
  if (host === "localhost" || host.endsWith(".local") || host === "::1" || !host.includes(".") && !host.includes(":")) return true;
  const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
  }
  return host.includes(":") && (host.startsWith("fe80:") || /^f[cd]/.test(host));
}
