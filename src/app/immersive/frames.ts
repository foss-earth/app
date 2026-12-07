/**
 * One frame authority for the render scheduler that a headset can take over.
 * A browser stops window animation frames while an immersive session presents,
 * so the scheduler's frames move to the session's while it does.
 */

export type FrameCallback = (time: number) => void;

export interface FrameSource {
  requestFrame(callback: FrameCallback): number;
  cancelFrame(handle: number): void;
}

export interface ImmersiveFrames {
  /** The scheduler's frame port. */
  readonly port: FrameSource;
  /** Whether a headset session supplies the frames. */
  readonly presenting: boolean;
  /** Moves every waiting frame to `source`, or back to the window with null. */
  present(source: FrameSource | null): void;
  /** Hidden only when the page is hidden and no headset is presenting it. */
  isHidden(pageHidden: () => boolean): boolean;
  /** The page's visibility changes, and the headset's start and end. */
  onVisibilityChange(page: (listener: () => void) => () => void, listener: () => void): () => void;
}

export function createImmersiveFrames(window: FrameSource): ImmersiveFrames {
  let headset: FrameSource | null = null;
  let next = 1;
  let sourceEpoch = 0;
  type Waiting = {
    id: number;
    callback: FrameCallback | null;
    source: FrameSource;
    handle: number;
    epoch: number;
    deliverWindow: FrameCallback;
  };
  const waiting = new Map<number, Waiting>();
  const pool: Waiting[] = [];
  const visibility = new Set<() => void>();

  const acquire = (id: number, callback: FrameCallback): Waiting => {
    const recycled = pool.pop();
    if (recycled) {
      recycled.id = id;
      recycled.callback = callback;
      recycled.source = window;
      recycled.handle = 0;
      recycled.epoch = sourceEpoch;
      return recycled;
    }
    const entry: Waiting = {
      id,
      callback,
      source: window,
      handle: 0,
      epoch: sourceEpoch,
      deliverWindow(time) {
        if (waiting.get(entry.id) !== entry || entry.source !== window || entry.epoch !== sourceEpoch) return;
        const cb = entry.callback!;
        waiting.delete(entry.id);
        entry.callback = null;
        if (pool.length < 8) pool.push(entry);
        cb(time);
      },
    };
    return entry;
  };

  const register = (id: number, entry: Waiting): void => {
    const source = headset ?? window;
    const epoch = sourceEpoch;
    entry.source = source;
    entry.epoch = epoch;
    if (source === window && epoch === 0) {
      entry.handle = source.requestFrame(entry.deliverWindow);
      return;
    }
    entry.handle = source.requestFrame(time => {
      // A frame moved to another source is delivered only there.
      if (waiting.get(id) !== entry || entry.source !== source || entry.epoch !== epoch) return;
      const cb = entry.callback!;
      waiting.delete(id);
      entry.callback = null;
      if (pool.length < 8) pool.push(entry);
      cb(time);
    });
  };

  return {
    port: {
      requestFrame(callback) {
        const id = next++;
        const entry = acquire(id, callback);
        waiting.set(id, entry);
        try {
          register(id, entry);
        } catch (error) {
          waiting.delete(id);
          entry.callback = null;
          if (pool.length < 8) pool.push(entry);
          throw error;
        }
        return id;
      },
      cancelFrame(id) {
        const entry = waiting.get(id);
        if (!entry) return;
        waiting.delete(id);
        const { source, handle } = entry;
        entry.callback = null;
        if (pool.length < 8) pool.push(entry);
        source.cancelFrame(handle);
      },
    },
    get presenting() { return headset !== null; },
    present(source) {
      if (source === headset) return;
      const moving = [...waiting];
      for (const [, entry] of moving) entry.source.cancelFrame(entry.handle);
      headset = source;
      sourceEpoch += 1;
      for (const [id, entry] of moving) register(id, entry);
      for (const listener of [...visibility]) listener();
    },
    isHidden: pageHidden => headset === null && pageHidden(),
    onVisibilityChange(page, listener) {
      visibility.add(listener);
      const off = page(listener);
      return () => { visibility.delete(listener); off(); };
    },
  };
}
