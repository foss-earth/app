// @vitest-environment node
import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createChannelCipher, createShareCipher, SHARE_CIPHER_DOMAIN } from "./crypto";
import {
  PAIRING_CODE_CHARS,
  createAgentCipher,
  newPairingCode,
  normalizePairingCode,
  pairingCodeToBytes,
} from "./pairingCode";

describe("pairingCode", () => {
  it("generates formatted 20-character Crockford Base32 codes and decodes 13 bytes", () => {
    const first = newPairingCode(webcrypto);
    const second = newPairingCode(webcrypto);
    expect(first).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(?:-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    expect(first.replace(/-/g, "")).toHaveLength(PAIRING_CODE_CHARS);
    expect(first).not.toBe(second);

    const bytes = pairingCodeToBytes(first);
    expect(bytes).not.toBeNull();
    expect(bytes!.byteLength).toBe(13);
  });

  it("normalizes lowercase, spaces, dashes, and visually similar O/I/L characters", () => {
    const raw = "abCDo il012 34567 89xyz";
    const normalized = normalizePairingCode(raw);
    expect(normalized).toBe("ABCD0-11012-34567-89XYZ");
    expect(normalizePairingCode("short")).toBeNull();
    expect(normalizePairingCode("UUUUU-UUUUU-UUUUU-UUUUU")).toBeNull();
  });

  it("derives deterministic domain-separated agent ciphers that cannot decrypt share frames", async () => {
    const code = newPairingCode(webcrypto);
    const hostCipher = await createAgentCipher(code, webcrypto);
    const agentCipher = await createAgentCipher(code.toLowerCase().replace(/-/g, " "), webcrypto);
    expect(hostCipher.room).toBe(agentCipher.room);
    expect(hostCipher.peerId).toBe(agentCipher.peerId);
    expect(hostCipher.peerId).toMatch(/^fe-agent-[0-9a-f]{32}$/);

    const payload = new TextEncoder().encode("hello agent");
    const sealed = await agentCipher.seal("guest", payload);
    const opened = await hostCipher.open(sealed);
    expect(opened?.role).toBe("guest");
    expect(new TextDecoder().decode(opened?.plaintext)).toBe("hello agent");

    // Same raw bytes under the live-share cipher domain must NOT open agent frames.
    const sameBytes = pairingCodeToBytes(code)!;
    const shareCipher = await createChannelCipher(sameBytes, webcrypto, SHARE_CIPHER_DOMAIN);
    expect(shareCipher.peerId).not.toBe(hostCipher.peerId);
    expect(await shareCipher.open(sealed)).toBeNull();

    // Ensure backwards-compatible createShareCipher still round-trips.
    const rawShareKey = new Uint8Array(32).fill(7);
    const shareKeyStr = Buffer.from(rawShareKey).toString("base64url");
    const legacy = await createShareCipher(shareKeyStr, webcrypto);
    const shareFrame = await legacy.seal("host", payload);
    expect(await hostCipher.open(shareFrame)).toBeNull();
    expect(new TextDecoder().decode((await legacy.open(shareFrame))?.plaintext)).toBe("hello agent");
  });
});
