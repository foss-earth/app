/**
 * Human-readable pairing codes for remote agent control. Uses Crockford Base32 (32 unambiguous
 * characters, 5 bits each): 20 characters carry 100 bits of cryptographic randomness, grouped as
 * XXXXX-XXXXX-XXXXX-XXXXX. Both the browser host and the CLI agent derive the exact same PeerJS
 * peer ID, optional relay room, and AES-256-GCM key via HKDF from this code.
 */
import { AGENT_CIPHER_DOMAIN, createChannelCipher, type ShareCipher } from "./crypto.ts";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const VALUE_OF = new Map<string, number>([...ALPHABET].map((char, index) => [char, index]));
export const PAIRING_CODE_CHARS = 20;
const GROUP_SIZE = 5;

/** Formats 20 canonical Base32 characters into XXXXX-XXXXX-XXXXX-XXXXX. */
function group(chars: string): string {
  const parts: string[] = [];
  for (let offset = 0; offset < chars.length; offset += GROUP_SIZE) {
    parts.push(chars.slice(offset, offset + GROUP_SIZE));
  }
  return parts.join("-");
}

/** Generates a fresh 100-bit pairing code. */
export function newPairingCode(random: Pick<Crypto, "getRandomValues">): string {
  const bytes = random.getRandomValues(new Uint8Array(PAIRING_CODE_CHARS));
  let chars = "";
  for (const byte of bytes) chars += ALPHABET[byte & 31]!;
  return group(chars);
}

/** Normalizes user-entered pairing codes (case-insensitive, ignores spaces/hyphens, maps O/I/L). */
export function normalizePairingCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (cleaned.length !== PAIRING_CODE_CHARS) return null;
  for (const char of cleaned) {
    if (!VALUE_OF.has(char)) return null;
  }
  return group(cleaned);
}

/** Converts a valid pairing code into 13 deterministic key bytes (100 bits packed MSB-first). */
export function pairingCodeToBytes(code: string): Uint8Array<ArrayBuffer> | null {
  const normalized = normalizePairingCode(code);
  if (!normalized) return null;
  const chars = normalized.replace(/-/g, "");
  const out = new Uint8Array(Math.ceil((PAIRING_CODE_CHARS * 5) / 8));
  let bitBuffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of chars) {
    bitBuffer = (bitBuffer << 5) | VALUE_OF.get(char)!;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out[index++] = (bitBuffer >>> bits) & 0xff;
    }
  }
  if (bits > 0) out[index++] = (bitBuffer << (8 - bits)) & 0xff;
  return out;
}

/** Creates the end-to-end encrypted agent channel cipher from a pairing code. */
export async function createAgentCipher(code: string, crypto: Crypto): Promise<ShareCipher> {
  const raw = pairingCodeToBytes(code);
  if (!raw) throw new Error("The pairing code is not valid.");
  return createChannelCipher(raw, crypto, AGENT_CIPHER_DOMAIN);
}
