/**
 * SCTP-safe binary chunk framing shared by PeerJS live sharing and remote agent control.
 * Splits sealed binary frames into <= 15.5 KiB chunks and reassembles them with a hard byte cap.
 */

/** Below WebRTC's 16 KiB safe SCTP message size across Chrome, Firefox and Safari. */
export const CHUNK_PAYLOAD_BYTES = 15_500;
/** Default hard cap on a reassembled live-share frame, matching vite/shareRelay.ts. */
export const MAX_PEER_FRAME_BYTES = 256 * 1024;

const TAG_WHOLE = 0;
const TAG_MORE = 1;
const TAG_LAST = 2;

/** Splits a sealed binary frame into SCTP-safe chunks (<= 15.5 KiB payload each). */
export function encodeWireChunks(frame: Uint8Array, maxFrameBytes = MAX_PEER_FRAME_BYTES): Uint8Array<ArrayBuffer>[] {
  if (frame.byteLength === 0 || frame.byteLength > maxFrameBytes) return [];
  if (frame.byteLength <= CHUNK_PAYLOAD_BYTES) {
    const out = new Uint8Array(1 + frame.byteLength);
    out[0] = TAG_WHOLE;
    out.set(frame, 1);
    return [out];
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0; offset < frame.byteLength; offset += CHUNK_PAYLOAD_BYTES) {
    const end = Math.min(offset + CHUNK_PAYLOAD_BYTES, frame.byteLength);
    const slice = frame.subarray(offset, end);
    const out = new Uint8Array(1 + slice.byteLength);
    out[0] = end >= frame.byteLength ? TAG_LAST : TAG_MORE;
    out.set(slice, 1);
    chunks.push(out);
  }
  return chunks;
}

/** Reassembles ordered wire chunks back into complete sealed frames, bounded by maxFrameBytes. */
export function createChunkDecoder(
  onFrame: (frame: Uint8Array) => void,
  onBadFrame?: () => void,
  maxFrameBytes = MAX_PEER_FRAME_BYTES,
): (raw: unknown) => void {
  let parts: Uint8Array[] = [];
  let total = 0;
  let queue: Promise<void> = Promise.resolve();

  const feed = (bytes: Uint8Array): void => {
    if (bytes.byteLength < 2) { parts = []; total = 0; onBadFrame?.(); return; }
    const tag = bytes[0];
    const payload = bytes.subarray(1);
    if (tag === TAG_WHOLE) {
      parts = []; total = 0;
      if (payload.byteLength > maxFrameBytes) { onBadFrame?.(); return; }
      onFrame(payload);
      return;
    }
    if (tag !== TAG_MORE && tag !== TAG_LAST) {
      parts = []; total = 0;
      onBadFrame?.();
      return;
    }
    if (total + payload.byteLength > maxFrameBytes) {
      parts = []; total = 0;
      onBadFrame?.();
      return;
    }
    parts.push(payload.slice());
    total += payload.byteLength;
    if (tag === TAG_LAST) {
      const full = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) { full.set(part, offset); offset += part.byteLength; }
      parts = []; total = 0;
      onFrame(full);
    }
  };

  return (raw: unknown) => {
    if (raw instanceof Uint8Array) { queue = queue.then(() => feed(raw)); return; }
    if (raw instanceof ArrayBuffer) { queue = queue.then(() => feed(new Uint8Array(raw))); return; }
    if (ArrayBuffer.isView(raw)) {
      const view = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      queue = queue.then(() => feed(view));
      return;
    }
    if (typeof Blob !== "undefined" && raw instanceof Blob) {
      queue = queue.then(() => raw.arrayBuffer()).then(buffer => feed(new Uint8Array(buffer))).catch(() => { onBadFrame?.(); });
      return;
    }
    onBadFrame?.();
  };
}
