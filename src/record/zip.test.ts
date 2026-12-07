import { describe, expect, it } from "vitest";
import { buildZipArchive, buildZipBlob, crc32 } from "./zip";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface ParsedZipEntry {
  name: string;
  data: Uint8Array;
  crc: number;
  method: number;
}

/** Minimal independent PKZIP parser to validate binary layout, offsets, and CRCs. */
function parseZip(bytes: Uint8Array): ParsedZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate EOCD signature from end.
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  expect(cdOffset + cdSize).toBe(eocdOffset);

  const entries: ParsedZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    expect(view.getUint32(cursor, true)).toBe(0x02014b50);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compSize = view.getUint32(cursor + 20, true);
    const uncompSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    expect(compSize).toBe(uncompSize);

    // Verify local file header matches central directory header.
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const lfhNameLen = view.getUint16(localOffset + 26, true);
    const lfhExtraLen = view.getUint16(localOffset + 28, true);
    const lfhName = decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + lfhNameLen));
    expect(lfhName).toBe(name);
    expect(view.getUint32(localOffset + 14, true)).toBe(crc);

    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const data = bytes.subarray(dataStart, dataStart + compSize);
    expect(crc32(data)).toBe(crc);
    entries.push({ name, data, crc, method });

    cursor += 46 + nameLen + extraLen + commentLen;
  }
  expect(cursor).toBe(eocdOffset);
  return entries;
}

describe("zip archive builder", () => {
  it("computes the standard IEEE 802.3 CRC-32 check value", () => {
    expect(crc32(encoder.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0x00000000);
  });

  it("builds a valid STORE PKZIP archive with UTF-8 filenames and multiple entries", async () => {
    const manifestBytes = encoder.encode(JSON.stringify({ schema: "foss-earth.frame-archive", version: 1 }));
    const frameBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);
    const utf8Name = "notes/résumé-日本語.txt";
    const utf8Bytes = encoder.encode("hello world");

    const archive = buildZipArchive([
      { name: "manifest.json", data: manifestBytes },
      { name: "frames/frame-000001.webp", data: frameBytes },
      { name: utf8Name, data: utf8Bytes },
    ]);

    const parsed = parseZip(archive);
    expect(parsed.map(e => e.name)).toEqual(["manifest.json", "frames/frame-000001.webp", utf8Name]);
    expect(parsed[0]!.method).toBe(0);
    expect(decoder.decode(parsed[0]!.data)).toContain("foss-earth.frame-archive");
    expect(Array.from(parsed[1]!.data)).toEqual(Array.from(frameBytes));
    expect(decoder.decode(parsed[2]!.data)).toBe("hello world");

    const blob = buildZipBlob([{ name: "manifest.json", data: manifestBytes }]);
    expect(blob.type).toBe("application/zip");
    expect(blob.size).toBeGreaterThan(manifestBytes.byteLength);
  });

  it("rejects duplicate entries and path traversal names", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(() => buildZipArchive([
      { name: "a.txt", data: bytes },
      { name: "a.txt", data: bytes },
    ])).toThrow(/Duplicate/);
    expect(() => buildZipArchive([{ name: "../escape.txt", data: bytes }])).toThrow(/Unsafe/);
    expect(() => buildZipArchive([{ name: "folder/", data: bytes }])).toThrow(/Invalid/);
  });
});
