// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createShareCipher } from "./crypto";
import {
  isLocalAddress, isShareKey, newShareKey, normalizeAppAddress, readShareInvite, relaySocketUrl,
  shareInviteUrl, withShareInvite, withoutShareInvite,
} from "./link";
import { createSequenceGuard, decodeEnvelope, encodeEnvelope, type ShareMessage } from "./protocol";

describe("share links", () => {
  it("makes a 32-byte key and carries it, with a relay, in the fragment only", () => {
    const key = newShareKey(crypto);
    expect(isShareKey(key)).toBe(true);
    expect(newShareKey(crypto)).not.toBe(key);
    const link = shareInviteUrl("https://earth.example/app/", { key, relay: "https://relay.example" });
    const url = new URL(link);
    expect(url.pathname).toBe("/app/");
    expect(url.search).toBe("");
    expect(readShareInvite(url.hash)).toEqual({ key, relay: "https://relay.example" });
    expect(readShareInvite(new URL(shareInviteUrl("https://earth.example/app/", { key, relay: null })).hash)).toEqual({ key, relay: null });
    expect(readShareInvite("#sharekey=short")).toBeNull();
  });

  it("adds and removes the invite without touching the rest of the fragment", () => {
    const key = newShareKey(crypto);
    const hash = withShareInvite("#panel=sky", { key, relay: null });
    expect(new URLSearchParams(hash.slice(1)).get("panel")).toBe("sky");
    expect(readShareInvite(hash)?.key).toBe(key);
    expect(withoutShareInvite(hash)).toBe("#panel=sky");
    expect(withoutShareInvite(withShareInvite("", { key, relay: "wss://r.example" }))).toBe("");
  });

  it("connects securely, or in the clear only on this device", () => {
    expect(relaySocketUrl(null, "https://earth.example:3600/app/?dev=1#x")).toBe("wss://earth.example:3600/__foss-earth/share");
    expect(relaySocketUrl("https://relay.example", "https://earth.example/app/")).toBe("wss://relay.example/__foss-earth/share");
    expect(relaySocketUrl("wss://relay.example/custom?x=1", "https://earth.example/app/")).toBe("wss://relay.example/custom");
    expect(relaySocketUrl(null, "http://localhost:3600/app/")).toBe("ws://localhost:3600/__foss-earth/share");
    expect(relaySocketUrl(null, "http://192.168.1.5:3600/app/")).toBeNull();
    expect(relaySocketUrl("wss://user:pass@relay.example/", "https://earth.example/app/")).toBeNull();
  });

  it("reads an address typed the short way and knows one that reaches no one far away", () => {
    expect(normalizeAppAddress("abc.trycloudflare.com/app")).toBe("https://abc.trycloudflare.com/app/");
    expect(normalizeAppAddress(" https://earth.example/app/?dev=1#sharekey=x ")).toBe("https://earth.example/app/");
    expect(normalizeAppAddress("ftp://earth.example/")).toBeNull();
    expect(normalizeAppAddress("")).toBeNull();
    for (const local of ["https://localhost:3600/app/", "https://192.168.1.2/", "https://10.0.0.1/", "https://172.20.1.1/", "https://mybox:3600/", "https://pi.local/", "https://[fd00::1]/", "https://[::1]/"]) {
      expect(isLocalAddress(local), local).toBe(true);
    }
    for (const far of ["https://abc.trycloudflare.com/app/", "https://fdroid.org/", "https://172.32.0.1/", "https://8.8.8.8/"]) {
      expect(isLocalAddress(far), far).toBe(false);
    }
  });
});

describe("share encryption", () => {
  it("opens what the same key sealed, with the sender's role, in a room and peer ID the key names", async () => {
    const key = newShareKey(crypto);
    const host = await createShareCipher(key, crypto), guest = await createShareCipher(key, crypto);
    expect(guest.room).toBe(host.room);
    expect(host.room).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(host.room).not.toContain(key.slice(0, 8));
    expect(guest.peerId).toBe(host.peerId);
    expect(host.peerId).toMatch(/^fe-share-[0-9a-f]{32}$/);
    expect(host.peerId).not.toContain(key.slice(0, 8));
    const frame = await host.seal("host", new TextEncoder().encode("hello"));
    const opened = await guest.open(frame);
    expect(opened?.role).toBe("host");
    expect(new TextDecoder().decode(opened!.plaintext)).toBe("hello");
    // Each frame has its own nonce.
    expect(await host.seal("host", new TextEncoder().encode("hello"))).not.toEqual(frame);
  });

  it("refuses frames from another key, changed on the way, or passed off as the other role", async () => {
    const key = newShareKey(crypto);
    const host = await createShareCipher(key, crypto);
    const stranger = await createShareCipher(newShareKey(crypto), crypto);
    expect(stranger.room).not.toBe(host.room);
    expect(stranger.peerId).not.toBe(host.peerId);
    const frame = await host.seal("guest", new TextEncoder().encode("join"));
    expect(await stranger.open(frame)).toBeNull();
    const changed = frame.slice(); changed[changed.length - 1]! ^= 1;
    expect(await host.open(changed)).toBeNull();
    const promoted = frame.slice(); promoted[1] = 1;
    expect(await host.open(promoted)).toBeNull();
    expect(await host.open(new Uint8Array(5))).toBeNull();
    await expect(createShareCipher("not-a-key", crypto)).rejects.toThrow(/damaged/);
  });
});

describe("share messages", () => {
  const camera = { t: 10, c: [1, 2, 3] as [number, number, number], yaw: 0.5, pitch: -0.2, r: 1000, fov: 0.8, v: [45, -93, 10, 40, 1000] as [number, number, number, number, number] };
  it("round-trips every message and refuses ones of the wrong shape", () => {
    const messages: ShareMessage[] = [
      { type: "join" }, { type: "leave" }, { type: "end" },
      { type: "state", protocol: 1, app: "abc", settings: { "a.b": 1, "c": "x", "d": true, "e": { min: 1, max: 2 } }, scene: { source: { example: "tour" }, active: "img", view: { headingDeg: 1, pitchDeg: 2, verticalFovDeg: 60 } }, workspace: { primary: { tabs: ["map"], active: "map", hidden: [], collapsed: true }, secondary: { tabs: [], active: null, hidden: ["sky"], collapsed: false } }, camera, look: { t: 1, h: 2, p: 3, f: 60 } },
      { type: "settings", set: { x: 2 }, unset: ["y"] },
      { type: "camera", sample: camera }, { type: "look", sample: { t: 1, h: 2, p: 3, f: 60 } },
      { type: "scene", scene: null }, { type: "workspace", workspace: { primary: { tabs: [], active: null, hidden: [] }, secondary: { tabs: ["sky"], active: "sky", hidden: [], collapsed: true } } },
    ];
    for (const body of messages) expect(decodeEnvelope(encodeEnvelope({ from: "p", n: 1, body }))).toEqual({ from: "p", n: 1, body });
    const bad = (body: unknown): unknown => decodeEnvelope(new TextEncoder().encode(JSON.stringify({ from: "p", n: 1, body })));
    expect(bad({ type: "camera", sample: { ...camera, r: "far" } })).toBeNull();
    expect(bad({ type: "camera", sample: { ...camera, c: [1, 2] } })).toBeNull();
    expect(bad({ type: "settings", set: { x: [1] }, unset: [] })).toBeNull();
    expect(bad({ type: "scene", scene: { source: {}, active: null, view: null } })).toBeNull();
    expect(bad({ type: "workspace", workspace: { primary: { tabs: [], active: null, hidden: [], collapsed: "yes" }, secondary: { tabs: [], active: null, hidden: [] } } })).toBeNull();
    expect(bad({ type: "run", code: "alert(1)" })).toBeNull();
    expect(decodeEnvelope(new TextEncoder().encode("{"))).toBeNull();
  });

  it("drops a message seen before or overtaken, for each sender", () => {
    const guard = createSequenceGuard(2);
    expect(guard.accept({ from: "a", n: 1 })).toBe(true);
    expect(guard.accept({ from: "a", n: 1 })).toBe(false);
    expect(guard.accept({ from: "b", n: 1 })).toBe(true);
    expect(guard.accept({ from: "a", n: 3 })).toBe(true);
    expect(guard.accept({ from: "a", n: 2 })).toBe(false);
    // A third sender pushes out the oldest.
    expect(guard.accept({ from: "c", n: 1 })).toBe(true);
    expect(guard.accept({ from: "b", n: 1 })).toBe(true);
  });
});
