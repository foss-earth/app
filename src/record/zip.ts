/**
 * Zero-dependency PKZIP archive builder (STORE method 0 + IEEE 802.3 CRC-32).
 *
 * Designed for packaging already-compressed WebP/JPEG/PNG frames alongside
 * `manifest.json` and `camera-track.json` without wasting CPU re-deflating
 * images and without duplicating frame buffers unnecessarily.
 */

export interface ZipEntry {
  /** POSIX-style relative path inside the archive (e.g. `frames/frame-000001.webp`). */
  name: string;
  /** Raw entry bytes. */
  data: Uint8Array;
  /** Optional modification timestamp (defaults to now). */
  modifiedAt?: Date;
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = 20;
const METHOD_STORE = 0;
const MAX_ZIP32_OFFSET = 0xffffffff;

const textEncoder = new TextEncoder();

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes standard IEEE 802.3 CRC-32 checksum. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const time = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { time, dosDate };
}

function sanitizeZipPath(name: string): string {
  const normalized = name.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.endsWith("/")) {
    throw new Error(`Invalid ZIP entry name: "${name}".`);
  }
  const parts = normalized.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe ZIP entry path: "${name}".`);
  }
  return normalized;
}

interface PreparedEntry {
  nameBytes: Uint8Array;
  data: Uint8Array;
  crc: number;
  time: number;
  dosDate: number;
  localOffset: number;
}

function buildZipParts(entries: readonly ZipEntry[]): Uint8Array<ArrayBuffer>[] {
  if (entries.length > 0xffff) {
    throw new Error("ZIP32 archive supports at most 65,535 entries.");
  }
  const seen = new Set<string>();
  const prepared: PreparedEntry[] = [];
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  const fallbackDate = new Date();

  for (const entry of entries) {
    const cleanName = sanitizeZipPath(entry.name);
    if (seen.has(cleanName)) throw new Error(`Duplicate ZIP entry: "${cleanName}".`);
    seen.add(cleanName);

    const nameBytes = textEncoder.encode(cleanName);
    if (nameBytes.length > 0xffff) throw new Error(`ZIP entry name too long: "${cleanName}".`);
    if (entry.data.byteLength > MAX_ZIP32_OFFSET) {
      throw new Error(`ZIP entry "${cleanName}" exceeds 4 GiB ZIP32 limit.`);
    }
    if (offset > MAX_ZIP32_OFFSET) {
      throw new Error("ZIP32 archive exceeds 4 GiB offset limit.");
    }

    const { time, dosDate } = dosDateTime(entry.modifiedAt ?? fallbackDate);
    const crc = crc32(entry.data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(localHeader.buffer);
    view.setUint32(0, LOCAL_FILE_HEADER_SIG, true);
    view.setUint16(4, VERSION_NEEDED, true);
    view.setUint16(6, UTF8_FLAG, true);
    view.setUint16(8, METHOD_STORE, true);
    view.setUint16(10, time, true);
    view.setUint16(12, dosDate, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, entry.data.byteLength, true);
    view.setUint32(22, entry.data.byteLength, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    prepared.push({ nameBytes, data: entry.data, crc, time, dosDate, localOffset: offset });
    parts.push(localHeader);
    // Avoid cloning when the backing buffer is already an exact ArrayBuffer slice.
    const dataPart = new Uint8Array(entry.data.byteLength);
    dataPart.set(entry.data);
    parts.push(dataPart);
    offset += localHeader.byteLength + entry.data.byteLength;
  }

  const centralDirStart = offset;
  if (centralDirStart > MAX_ZIP32_OFFSET) {
    throw new Error("ZIP32 central directory offset exceeds 4 GiB limit.");
  }

  let centralDirSize = 0;
  for (const item of prepared) {
    const cdHeader = new Uint8Array(46 + item.nameBytes.length);
    const view = new DataView(cdHeader.buffer);
    view.setUint32(0, CENTRAL_DIR_HEADER_SIG, true);
    view.setUint16(4, VERSION_MADE_BY, true);
    view.setUint16(6, VERSION_NEEDED, true);
    view.setUint16(8, UTF8_FLAG, true);
    view.setUint16(10, METHOD_STORE, true);
    view.setUint16(12, item.time, true);
    view.setUint16(14, item.dosDate, true);
    view.setUint32(16, item.crc, true);
    view.setUint32(20, item.data.byteLength, true);
    view.setUint32(24, item.data.byteLength, true);
    view.setUint16(28, item.nameBytes.length, true);
    view.setUint16(30, 0, true); // extra field length
    view.setUint16(32, 0, true); // comment length
    view.setUint16(34, 0, true); // disk number start
    view.setUint16(36, 0, true); // internal file attrs
    view.setUint32(38, 0, true); // external file attrs
    view.setUint32(42, item.localOffset, true);
    cdHeader.set(item.nameBytes, 46);
    parts.push(cdHeader);
    centralDirSize += cdHeader.byteLength;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, END_OF_CENTRAL_DIR_SIG, true);
  eocdView.setUint16(4, 0, true); // disk number
  eocdView.setUint16(6, 0, true); // central dir start disk
  eocdView.setUint16(8, prepared.length, true);
  eocdView.setUint16(10, prepared.length, true);
  eocdView.setUint32(12, centralDirSize, true);
  eocdView.setUint32(16, centralDirStart, true);
  eocdView.setUint16(20, 0, true); // comment length
  parts.push(eocd);

  return parts;
}

/** Builds a complete ZIP archive into a single `Uint8Array`. */
export function buildZipArchive(entries: readonly ZipEntry[]): Uint8Array {
  const parts = buildZipParts(entries);
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

/** Builds a complete ZIP archive as a downloadable `Blob` without a single giant intermediate copy. */
export function buildZipBlob(entries: readonly ZipEntry[]): Blob {
  return new Blob(buildZipParts(entries), { type: "application/zip" });
}
