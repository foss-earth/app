/**
 * End-to-end channel sealing shared by live sharing (docs/docs/proposals/live-sharing.html) and
 * remote agent control. A secret key derives, with HKDF, a WebSocket relay room name, a
 * deterministic PeerJS ID, and an AES-256-GCM key neither server ever sees. A frame is
 * [format][role][12-byte IV][ciphertext and tag]; the authenticated data binds the format, the
 * sender's role and the room, so a frame cannot be passed off as another role's or replayed into
 * another channel.
 */
import { fromBase64Url, toBase64Url } from "./link.ts";

export type ShareRole = "host" | "guest";

const FORMAT = 1;
const ROLE_BYTE: Record<ShareRole, number> = { host: 1, guest: 2 };
const IV_BYTES = 12;
const TAG_BYTES = 16;
const encoder = new TextEncoder();

export const SHARE_CIPHER_DOMAIN = { salt: "foss-earth live share 1", peerPrefix: "fe-share-" } as const;
export const AGENT_CIPHER_DOMAIN = { salt: "foss-earth agent control 1", peerPrefix: "fe-agent-" } as const;

export interface ChannelCipherDomain {
  /** HKDF salt separating independent protocols derived from keys. */
  readonly salt: string;
  /** Prefix for the host's deterministic PeerJS ID. */
  readonly peerPrefix: string;
}

export interface ShareCipher {
  /** The room name: derived from the key, which it does not reveal. */
  readonly room: string;
  /** The host's deterministic PeerJS ID: derived from the key, which it does not reveal. */
  readonly peerId: string;
  seal(role: ShareRole, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  /** The sender's role and message, or null for a frame this key did not seal. */
  open(frame: Uint8Array): Promise<{ role: ShareRole; plaintext: Uint8Array } | null>;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Derives a PeerJS ID, relay room and AES-256-GCM cipher from raw key material for a named domain. */
export async function createChannelCipher(
  rawKey: Uint8Array,
  crypto: Crypto,
  domain: ChannelCipherDomain,
): Promise<ShareCipher> {
  if (rawKey.length < 10) throw new Error("The channel key is too short.");
  const subtle = crypto.subtle as SubtleCrypto | undefined;
  if (!subtle) throw new Error("This page cannot encrypt a share: open it over https.");
  const salt = encoder.encode(domain.salt);
  const keyBytes = concat(rawKey);
  const base = await subtle.importKey("raw", keyBytes, "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdf = (info: string): HkdfParams => ({ name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(info) });
  const room = toBase64Url(new Uint8Array(await subtle.deriveBits(hkdf("room"), base, 128)));
  const peerId = `${domain.peerPrefix}${toHex(new Uint8Array(await subtle.deriveBits(hkdf("peer"), base, 128)))}`;
  const aes = await subtle.deriveKey(hkdf("aes-256-gcm"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const roomBytes = encoder.encode(`/${room}`);
  const associated = (header: Uint8Array): Uint8Array<ArrayBuffer> => concat(header, roomBytes);
  return {
    room,
    peerId,
    async seal(role, plaintext) {
      const header = new Uint8Array([FORMAT, ROLE_BYTE[role]]);
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const sealed = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: associated(header) }, aes, concat(plaintext));
      return concat(header, iv, new Uint8Array(sealed));
    },
    async open(frame) {
      if (frame.length < 2 + IV_BYTES + TAG_BYTES || frame[0] !== FORMAT) return null;
      const role: ShareRole | null = frame[1] === ROLE_BYTE.host ? "host" : frame[1] === ROLE_BYTE.guest ? "guest" : null;
      if (!role) return null;
      try {
        const plain = await subtle.decrypt(
          { name: "AES-GCM", iv: concat(frame.subarray(2, 2 + IV_BYTES)), additionalData: associated(frame.subarray(0, 2)) },
          aes, concat(frame.subarray(2 + IV_BYTES)));
        return { role, plaintext: new Uint8Array(plain) };
      } catch {
        return null;
      }
    },
  };
}

/** Fails with a reason a person can act on when the page cannot encrypt, such as over plain http. */
export async function createShareCipher(key: string, crypto: Crypto): Promise<ShareCipher> {
  const raw = fromBase64Url(key);
  if (!raw || raw.length !== 32) throw new Error("This share link is damaged: its key is not 32 bytes.");
  return createChannelCipher(raw, crypto, SHARE_CIPHER_DOMAIN);
}
