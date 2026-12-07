/**
 * Zero-dependency ISO BMFF (.mp4) muxer for H.264 (avc1) video chunks from
 * WebCodecs `VideoEncoder` (docs/docs/proposals/camera-recording-capture.html).
 *
 * Features:
 * - Fast-start layout (`ftyp` + `moov` + `mdat`) so players seek immediately.
 * - Native variable frame rate (`stts`) preserving exact per-frame durations
 *   from real captured timestamps (never synthesizes duplicate frames).
 * - Accepts either AVCC chunks with WebCodecs `decoderConfig.description` (`avcC`)
 *   or Annex-B byte-stream chunks (converting NALUs to 4-byte length prefixes and
 *   synthesizing `avcC` from SPS/PPS NALUs).
 */

export interface Mp4VideoSample {
  /** Encoded H.264 frame payload (AVCC or Annex-B). */
  data: Uint8Array;
  /** Presentation timestamp in microseconds (>= 0). */
  timestampUs: number;
  /** Optional explicit duration in microseconds (> 0). */
  durationUs?: number;
  /** True for IDR keyframes. */
  isKey: boolean;
}

export interface Mp4MuxOptions {
  width: number;
  height: number;
  /** Fallback duration in ms for the final frame when no explicit duration is given. */
  fallbackFrameDurationMs?: number;
  /** Raw `avcC` payload from WebCodecs `EncodedVideoChunkMetadata.decoderConfig.description`. */
  avcDecoderConfig?: Uint8Array | null;
}

const TIMESCALE = 90_000;
const US_PER_SEC = 1_000_000;
const MIN_DURATION_TICKS = 1;
const DEFAULT_FALLBACK_FRAME_MS = 1000 / 30;
const MP4_EPOCH_OFFSET_SEC = 2_082_844_800; // Seconds between 1904-01-01 and 1970-01-01.

function fourcc(tag: string): Uint8Array {
  return new Uint8Array([tag.charCodeAt(0), tag.charCodeAt(1), tag.charCodeAt(2), tag.charCodeAt(3)]);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, value >>> 0, false);
  return b;
}

function u32(value: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value >>> 0, false);
  return b;
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const payloadBytes = payloads.reduce((sum, part) => sum + part.byteLength, 0);
  const size = 8 + payloadBytes;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size >>> 0, false);
  out.set(fourcc(type), 4);
  let cursor = 8;
  for (const part of payloads) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...payloads);
}

/** Detects whether a byte buffer starts with an H.264 Annex-B start code (`00 00 01` or `00 00 00 01`). */
export function isAnnexB(data: Uint8Array): boolean {
  if (data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1) return true;
  if (data.length >= 3 && data[0] === 0 && data[1] === 0 && data[2] === 1) return true;
  return false;
}

/** Splits an Annex-B H.264 buffer into individual NAL units (excluding start codes). */
export function splitAnnexBNalus(data: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  let i = 0;
  let naluStart = -1;
  while (i < data.length) {
    let startCodeLen = 0;
    if (i + 3 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      startCodeLen = 4;
    } else if (i + 2 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      startCodeLen = 3;
    }
    if (startCodeLen > 0) {
      if (naluStart >= 0 && i > naluStart) {
        nalus.push(data.subarray(naluStart, i));
      }
      i += startCodeLen;
      naluStart = i;
    } else {
      i++;
    }
  }
  if (naluStart >= 0 && naluStart < data.length) {
    nalus.push(data.subarray(naluStart));
  }
  return nalus;
}

/** Builds an ISO/IEC 14496-15 `avcC` decoder configuration record from SPS & PPS NALUs. */
export function buildAvcDecoderConfig(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  if (sps.length < 4) {
    throw new Error("Invalid H.264 SPS NALU: must be at least 4 bytes.");
  }
  const out = new Uint8Array(11 + sps.length + pps.length);
  let p = 0;
  out[p++] = 1; // configurationVersion
  out[p++] = sps[1]!; // AVCProfileIndication
  out[p++] = sps[2]!; // profile_compatibility
  out[p++] = sps[3]!; // AVCLevelIndication
  out[p++] = 0xff; // 6 bits reserved (111111) + 2 bits lengthSizeMinusOne (3 => 4-byte lengths)
  out[p++] = 0xe1; // 3 bits reserved (111) + 5 bits numOfSequenceParameterSets (1)
  out[p++] = (sps.length >>> 8) & 0xff;
  out[p++] = sps.length & 0xff;
  out.set(sps, p);
  p += sps.length;
  out[p++] = 1; // numOfPictureParameterSets
  out[p++] = (pps.length >>> 8) & 0xff;
  out[p++] = pps.length & 0xff;
  out.set(pps, p);
  return out;
}

export function annexBToAvcc(data: Uint8Array): { avcc: Uint8Array; sps: Uint8Array | null; pps: Uint8Array | null } {
  const nalus = splitAnnexBNalus(data);
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  const kept: Uint8Array[] = [];
  for (const nalu of nalus) {
    if (nalu.length === 0) continue;
    const naluType = nalu[0]! & 0x1f;
    if (naluType === 7) sps = nalu;
    else if (naluType === 8) pps = nalu;
    else kept.push(nalu);
  }
  const finalNalus = kept.length > 0 ? kept : nalus;
  const parts: Uint8Array[] = [];
  for (const nalu of finalNalus) {
    parts.push(u32(nalu.byteLength), nalu);
  }
  return { avcc: concatBytes(parts), sps, pps };
}

export function computeSampleDurationsTicks(
  samples: readonly Mp4VideoSample[],
  fallbackDurationMs: number,
): number[] {
  const fallbackTicks = Math.max(MIN_DURATION_TICKS, Math.round((fallbackDurationMs / 1000) * TIMESCALE));
  if (samples.length === 0) return [];
  const durations: number[] = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const current = samples[i]!;
    if (i + 1 < samples.length) {
      const deltaUs = samples[i + 1]!.timestampUs - current.timestampUs;
      if (deltaUs > 0) {
        durations[i] = Math.max(MIN_DURATION_TICKS, Math.round((deltaUs / US_PER_SEC) * TIMESCALE));
        continue;
      }
    }
    if (current.durationUs !== undefined && current.durationUs > 0) {
      durations[i] = Math.max(MIN_DURATION_TICKS, Math.round((current.durationUs / US_PER_SEC) * TIMESCALE));
    } else {
      durations[i] = fallbackTicks;
    }
  }
  return durations;
}

function encodeStts(durations: readonly number[]): Uint8Array<ArrayBuffer> {
  const runs: { count: number; delta: number }[] = [];
  for (const delta of durations) {
    const last = runs[runs.length - 1];
    if (last && last.delta === delta) last.count++;
    else runs.push({ count: 1, delta });
  }
  const body = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(body.buffer);
  view.setUint32(0, runs.length >>> 0, false);
  for (let i = 0; i < runs.length; i++) {
    view.setUint32(4 + i * 8, runs[i]!.count >>> 0, false);
    view.setUint32(8 + i * 8, runs[i]!.delta >>> 0, false);
  }
  return fullBox("stts", 0, 0, body);
}

function encodeStss(syncIndices1Based: readonly number[]): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(4 + syncIndices1Based.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, syncIndices1Based.length >>> 0, false);
  for (let i = 0; i < syncIndices1Based.length; i++) {
    view.setUint32(4 + i * 4, syncIndices1Based[i]! >>> 0, false);
  }
  return fullBox("stss", 0, 0, body);
}

function encodeStsz(sizes: readonly number[]): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(8 + sizes.length * 4);
  const view = new DataView(body.buffer);
  view.setUint32(0, 0, false); // sample_size = 0 (variable)
  view.setUint32(4, sizes.length >>> 0, false);
  for (let i = 0; i < sizes.length; i++) {
    view.setUint32(8 + i * 4, sizes[i]! >>> 0, false);
  }
  return fullBox("stsz", 0, 0, body);
}

function encodeStsc(sampleCount: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(16);
  const view = new DataView(body.buffer);
  view.setUint32(0, 1, false); // entry_count = 1
  view.setUint32(4, 1, false); // first_chunk = 1
  view.setUint32(8, sampleCount >>> 0, false); // samples_per_chunk = all samples
  view.setUint32(12, 1, false); // sample_description_index = 1
  return fullBox("stsc", 0, 0, body);
}

function encodeStco(chunkOffset: number): Uint8Array<ArrayBuffer> {
  if (chunkOffset <= 0xffffffff) {
    const body = new Uint8Array(8);
    const view = new DataView(body.buffer);
    view.setUint32(0, 1, false);
    view.setUint32(4, chunkOffset >>> 0, false);
    return fullBox("stco", 0, 0, body);
  }
  const body = new Uint8Array(12);
  const view = new DataView(body.buffer);
  view.setUint32(0, 1, false);
  view.setBigUint64(4, BigInt(chunkOffset), false);
  return fullBox("co64", 0, 0, body);
}

function unityMatrix(): Uint8Array {
  const m = new Uint8Array(36);
  const view = new DataView(m.buffer);
  view.setUint32(0, 0x00010000, false);
  view.setUint32(16, 0x00010000, false);
  view.setUint32(32, 0x40000000, false);
  return m;
}

function buildMoov(params: {
  width: number;
  height: number;
  avcC: Uint8Array;
  durations: readonly number[];
  sizes: readonly number[];
  syncIndices: readonly number[];
  chunkOffset: number;
  creationTimeSec: number;
}): Uint8Array<ArrayBuffer> {
  const { width, height, avcC, durations, sizes, syncIndices, chunkOffset, creationTimeSec } = params;
  const totalDuration = durations.reduce((sum, d) => sum + d, 0);

  // mvhd (version 0)
  const mvhdPayload = concatBytes([
    u32(creationTimeSec),
    u32(creationTimeSec),
    u32(TIMESCALE),
    u32(totalDuration),
    u32(0x00010000), // rate 1.0
    u16(0x0100), // volume 1.0
    new Uint8Array(10), // reserved
    unityMatrix(),
    new Uint8Array(24), // pre_defined
    u32(2), // next_track_ID
  ]);
  const mvhd = fullBox("mvhd", 0, 0, mvhdPayload);

  // tkhd (version 0, flags = 0x000003: track_enabled | track_in_movie)
  const tkhdPayload = concatBytes([
    u32(creationTimeSec),
    u32(creationTimeSec),
    u32(1), // track_ID
    u32(0), // reserved
    u32(totalDuration),
    new Uint8Array(8), // reserved
    u16(0), // layer
    u16(0), // alternate_group
    u16(0), // volume (0 for video)
    u16(0), // reserved
    unityMatrix(),
    u32((width & 0xffff) << 16), // 16.16 fixed-point width
    u32((height & 0xffff) << 16), // 16.16 fixed-point height
  ]);
  const tkhd = fullBox("tkhd", 0, 0x000003, tkhdPayload);

  // mdhd (version 0)
  const mdhdPayload = concatBytes([
    u32(creationTimeSec),
    u32(creationTimeSec),
    u32(TIMESCALE),
    u32(totalDuration),
    u16(0x55c4), // 'und'
    u16(0), // pre_defined
  ]);
  const mdhd = fullBox("mdhd", 0, 0, mdhdPayload);

  // hdlr
  const hdlrName = new TextEncoder().encode("VideoHandler\0");
  const hdlr = fullBox("hdlr", 0, 0, u32(0), fourcc("vide"), new Uint8Array(12), hdlrName);

  // vmhd (flags = 1)
  const vmhd = fullBox("vmhd", 0, 1, new Uint8Array(8));

  // dinf -> dref -> url (self-contained)
  const urlBox = fullBox("url ", 0, 1);
  const dref = fullBox("dref", 0, 0, u32(1), urlBox);
  const dinf = box("dinf", dref);

  // stsd -> avc1 -> avcC + colr
  const avcCBox = box("avcC", avcC);
  const colrBox = box("colr", fourcc("nclx"), u16(1), u16(1), u16(1), new Uint8Array([0]));
  const avc1Payload = concatBytes([
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(width),
    u16(height),
    u32(0x00480000), // horizresolution 72 dpi
    u32(0x00480000), // vertresolution 72 dpi
    u32(0), // reserved
    u16(1), // frame_count
    new Uint8Array(32), // compressorname
    u16(0x0018), // depth = 24
    u16(0xffff), // pre_defined = -1
    avcCBox,
    colrBox,
  ]);
  const stsd = fullBox("stsd", 0, 0, u32(1), box("avc1", avc1Payload));

  const stts = encodeStts(durations);
  const stsc = encodeStsc(sizes.length);
  const stsz = encodeStsz(sizes);
  const stco = encodeStco(chunkOffset);
  const stblChildren = syncIndices.length > 0
    ? [stsd, stts, encodeStss(syncIndices), stsc, stsz, stco]
    : [stsd, stts, stsc, stsz, stco];
  const stbl = box("stbl", ...stblChildren);
  const minf = box("minf", vmhd, dinf, stbl);
  const mdia = box("mdia", mdhd, hdlr, minf);
  const trak = box("trak", tkhd, mdia);
  return box("moov", mvhd, trak);
}

function buildMp4Parts(samples: readonly Mp4VideoSample[], options: Mp4MuxOptions): Uint8Array<ArrayBuffer>[] {
  if (samples.length === 0) throw new Error("Cannot mux an MP4 with zero video samples.");
  const width = Math.max(2, Math.round(options.width));
  const height = Math.max(2, Math.round(options.height));

  let avcC: Uint8Array | null = options.avcDecoderConfig && options.avcDecoderConfig.byteLength >= 7
    ? options.avcDecoderConfig
    : null;
  let foundSps: Uint8Array | null = null;
  let foundPps: Uint8Array | null = null;

  const normalizedPayloads: Uint8Array<ArrayBuffer>[] = [];
  const sizes: number[] = [];
  const syncIndices: number[] = [];

  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]!;
    let payload: Uint8Array<ArrayBuffer>;
    if (isAnnexB(sample.data)) {
      const converted = annexBToAvcc(sample.data);
      if (converted.sps) foundSps = converted.sps;
      if (converted.pps) foundPps = converted.pps;
      payload = new Uint8Array(converted.avcc.byteLength);
      payload.set(converted.avcc);
    } else {
      payload = new Uint8Array(sample.data.byteLength);
      payload.set(sample.data);
    }
    normalizedPayloads.push(payload);
    sizes.push(payload.byteLength);
    if (sample.isKey) syncIndices.push(i + 1);
  }

  if (!avcC && foundSps && foundPps) {
    avcC = buildAvcDecoderConfig(foundSps, foundPps);
  }
  if (!avcC) {
    throw new Error("Missing H.264 decoder configuration (avcC / SPS+PPS) for MP4 muxing.");
  }

  const durations = computeSampleDurationsTicks(
    samples,
    options.fallbackFrameDurationMs ?? DEFAULT_FALLBACK_FRAME_MS,
  );

  const ftyp = box("ftyp", fourcc("isom"), u32(512), fourcc("isom"), fourcc("iso2"), fourcc("avc1"), fourcc("mp41"));
  const creationTimeSec = Math.floor(Date.now() / 1000) + MP4_EPOCH_OFFSET_SEC;

  const mdatPayloadBytes = sizes.reduce((sum, s) => sum + s, 0);
  const mdatSize = 8 + mdatPayloadBytes;
  const mdatHeader = new Uint8Array(8);
  const mdatView = new DataView(mdatHeader.buffer);
  mdatView.setUint32(0, mdatSize >>> 0, false);
  mdatHeader.set(fourcc("mdat"), 4);

  // Measure `moov` size first so `stco` points directly at the `mdat` payload in fast-start order.
  const draftMoov = buildMoov({
    width, height, avcC, durations, sizes, syncIndices, chunkOffset: 0, creationTimeSec,
  });
  const finalChunkOffset = ftyp.byteLength + draftMoov.byteLength + mdatHeader.byteLength;
  const moov = buildMoov({
    width, height, avcC, durations, sizes, syncIndices, chunkOffset: finalChunkOffset, creationTimeSec,
  });

  return [ftyp, moov, mdatHeader, ...normalizedPayloads];
}

/** Muxes H.264 samples into a fast-start `.mp4` byte buffer. */
export function muxH264ToMp4(samples: readonly Mp4VideoSample[], options: Mp4MuxOptions): Uint8Array {
  return concatBytes(buildMp4Parts(samples, options));
}

/** Muxes H.264 samples into a downloadable `video/mp4` Blob without duplicating sample arrays. */
export function muxH264ToMp4Blob(samples: readonly Mp4VideoSample[], options: Mp4MuxOptions): Blob {
  return new Blob(buildMp4Parts(samples, options), { type: "video/mp4" });
}
