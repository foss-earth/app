import { describe, expect, it } from "vitest";
import {
  annexBToAvcc,
  buildAvcDecoderConfig,
  computeSampleDurationsTicks,
  isAnnexB,
  muxH264ToMp4,
  muxH264ToMp4Blob,
  splitAnnexBNalus,
  type Mp4VideoSample,
} from "./mp4Muxer";

interface IsoBox {
  type: string;
  offset: number;
  size: number;
  payload: Uint8Array;
}

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

function parseBoxes(bytes: Uint8Array): IsoBox[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: IsoBox[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset, false);
    expect(size).toBeGreaterThanOrEqual(8);
    expect(offset + size).toBeLessThanOrEqual(bytes.byteLength);
    const type = readFourCC(bytes, offset + 4);
    out.push({ type, offset, size, payload: bytes.subarray(offset + 8, offset + size) });
    offset += size;
  }
  expect(offset).toBe(bytes.byteLength);
  return out;
}

function findChildBox(container: IsoBox, type: string): IsoBox {
  const found = parseBoxes(container.payload).find(b => b.type === type);
  expect(found).toBeDefined();
  return found!;
}

// Synthetic valid-looking H.264 SPS (type 7), PPS (type 8), IDR (type 5), non-IDR (type 1).
const FAKE_SPS = new Uint8Array([0x67, 0x42, 0x00, 0x1f, 0x96, 0x54, 0x05, 0x01]);
const FAKE_PPS = new Uint8Array([0x68, 0xce, 0x38, 0x80]);
const FAKE_IDR = new Uint8Array([0x65, 0x88, 0x84, 0x21, 0xaa, 0xbb]);
const FAKE_SLICE = new Uint8Array([0x41, 0x9a, 0x01, 0x02]);

function annexBPacket(...nalus: Uint8Array[]): Uint8Array {
  const parts: number[] = [];
  for (const nalu of nalus) {
    parts.push(0, 0, 0, 1, ...nalu);
  }
  return new Uint8Array(parts);
}

describe("mp4Muxer H.264 / ISO BMFF muxer", () => {
  it("parses Annex-B NALUs, builds avcC, and converts to 4-byte length-prefixed AVCC", () => {
    const packet = annexBPacket(FAKE_SPS, FAKE_PPS, FAKE_IDR);
    expect(isAnnexB(packet)).toBe(true);
    expect(isAnnexB(new Uint8Array([0, 0, 0, 6, ...FAKE_IDR]))).toBe(false);

    const nalus = splitAnnexBNalus(packet);
    expect(nalus).toHaveLength(3);
    expect(Array.from(nalus[0]!)).toEqual(Array.from(FAKE_SPS));
    expect(Array.from(nalus[1]!)).toEqual(Array.from(FAKE_PPS));
    expect(Array.from(nalus[2]!)).toEqual(Array.from(FAKE_IDR));

    const { avcc, sps, pps } = annexBToAvcc(packet);
    expect(sps).toEqual(FAKE_SPS);
    expect(pps).toEqual(FAKE_PPS);
    // SPS/PPS are stripped from AVCC frame payload; only IDR remains with 4-byte length prefix.
    expect(avcc.byteLength).toBe(4 + FAKE_IDR.byteLength);
    expect(new DataView(avcc.buffer, avcc.byteOffset, avcc.byteLength).getUint32(0, false)).toBe(FAKE_IDR.byteLength);

    const avcC = buildAvcDecoderConfig(FAKE_SPS, FAKE_PPS);
    expect(avcC[0]).toBe(1); // configurationVersion
    expect(avcC[1]).toBe(FAKE_SPS[1]); // profile
    expect(avcC[2]).toBe(FAKE_SPS[2]); // profile compatibility
    expect(avcC[3]).toBe(FAKE_SPS[3]); // level
  });

  it("computes exact 90 kHz VFR sample durations from real captured timestamps", () => {
    const samples: Mp4VideoSample[] = [
      { data: FAKE_IDR, timestampUs: 0, isKey: true },
      { data: FAKE_SLICE, timestampUs: 100_000, isKey: false }, // 100 ms = 9000 ticks
      { data: FAKE_SLICE, timestampUs: 350_000, isKey: false }, // 250 ms = 22500 ticks
    ];
    const ticks = computeSampleDurationsTicks(samples, 50); // fallback 50 ms = 4500 ticks
    expect(ticks).toEqual([9000, 22500, 4500]);
  });

  it("produces a valid fast-start MP4 (ftyp + moov + mdat) with VFR stts, stss, and exact stco chunk offset", () => {
    const samples: Mp4VideoSample[] = [
      { data: annexBPacket(FAKE_SPS, FAKE_PPS, FAKE_IDR), timestampUs: 0, isKey: true },
      { data: annexBPacket(FAKE_SLICE), timestampUs: 100_000, isKey: false },
      { data: annexBPacket(FAKE_SLICE), timestampUs: 200_000, isKey: false },
      { data: annexBPacket(FAKE_IDR), timestampUs: 600_000, isKey: true },
    ];

    const mp4 = muxH264ToMp4(samples, { width: 1280, height: 720, fallbackFrameDurationMs: 100 });
    const top = parseBoxes(mp4);
    expect(top.map(b => b.type)).toEqual(["ftyp", "moov", "mdat"]);

    const moov = top[1]!;
    const mdat = top[2]!;
    const trak = findChildBox(moov, "trak");
    const mdia = findChildBox(trak, "mdia");
    const minf = findChildBox(mdia, "minf");
    const stbl = findChildBox(minf, "stbl");

    // Verify stco points directly to the first byte of mdat's payload.
    const stco = findChildBox(stbl, "stco");
    const stcoView = new DataView(stco.payload.buffer, stco.payload.byteOffset, stco.payload.byteLength);
    expect(stcoView.getUint32(4, false)).toBe(1); // 1 chunk
    expect(stcoView.getUint32(8, false)).toBe(mdat.offset + 8);

    // Verify stts encodes run-length VFR durations: [2 × 9000, 1 × 36000, 1 × 9000].
    const stts = findChildBox(stbl, "stts");
    const sttsView = new DataView(stts.payload.buffer, stts.payload.byteOffset, stts.payload.byteLength);
    const sttsEntryCount = sttsView.getUint32(4, false);
    expect(sttsEntryCount).toBe(3);
    expect(sttsView.getUint32(8, false)).toBe(2);
    expect(sttsView.getUint32(12, false)).toBe(9000);
    expect(sttsView.getUint32(16, false)).toBe(1);
    expect(sttsView.getUint32(20, false)).toBe(36000);
    expect(sttsView.getUint32(24, false)).toBe(1);
    expect(sttsView.getUint32(28, false)).toBe(9000);

    // Verify stss lists 1-based keyframe sample numbers [1, 4].
    const stss = findChildBox(stbl, "stss");
    const stssView = new DataView(stss.payload.buffer, stss.payload.byteOffset, stss.payload.byteLength);
    expect(stssView.getUint32(4, false)).toBe(2);
    expect(stssView.getUint32(8, false)).toBe(1);
    expect(stssView.getUint32(12, false)).toBe(4);

    // Verify stsz sums to mdat payload size.
    const stsz = findChildBox(stbl, "stsz");
    const stszView = new DataView(stsz.payload.buffer, stsz.payload.byteOffset, stsz.payload.byteLength);
    expect(stszView.getUint32(8, false)).toBe(4);
    let sumSizes = 0;
    for (let i = 0; i < 4; i++) sumSizes += stszView.getUint32(12 + i * 4, false);
    expect(sumSizes).toBe(mdat.payload.byteLength);

    const blob = muxH264ToMp4Blob(samples, { width: 1280, height: 720 });
    expect(blob.type).toBe("video/mp4");
    expect(blob.size).toBe(mp4.byteLength);
  });

  it("throws on empty samples or missing avcC decoder config", () => {
    expect(() => muxH264ToMp4([], { width: 640, height: 360 })).toThrow(/zero/i);
    expect(() => muxH264ToMp4([{ data: new Uint8Array([0, 0, 0, 4, 1, 2, 3, 4]), timestampUs: 0, isKey: true }], {
      width: 640,
      height: 360,
    })).toThrow(/avcC/i);
  });
});
