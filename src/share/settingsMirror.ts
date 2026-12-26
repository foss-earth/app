/**
 * Settings in a live share (docs/docs/proposals/live-sharing.html). A guest follows every setting that
 * changes what the host sees, by forcing it for the session: nothing is saved on the guest's device,
 * and its own settings come back when it leaves. Settings that fit a device rather than a view stay
 * the guest's own: input, renderer, WebAssembly, loading budgets, defaults derived from the device,
 * and anything that only applies after a restart.
 */
import type { ParameterSpec, ParameterValue, SettingsRegistry } from "@g-ai/tabs-ui/settings";

/** Tabs whose settings fit the device or the person, not the view. */
const DEVICE_TABS: ReadonlySet<string> = new Set(["renderer", "wasm", "controls", "navigation", "settings", "location", "new-tab", "panorama"]);
/** Sections of shared tabs that are budgets, loading and selection on this device. */
const DEVICE_SECTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  map: new Set(["detail", "auto", "loading", "selection", "terrain-selection"]),
  scenes: new Set(["loading", "tiles", "saved", "content"]),
};

export interface MirrorPolicy {
  /** Whether API keys go along. */
  keys: boolean;
}

export function isMirroredSetting(spec: ParameterSpec, policy: MirrorPolicy): boolean {
  if (spec.id.startsWith("share.")) return false;
  if (typeof spec.default === "function" || !spec.appliesLive || spec.readOnly) return false;
  if (DEVICE_TABS.has(spec.home.tab) || DEVICE_SECTIONS[spec.home.tab]?.has(spec.home.section)) return false;
  if (spec.sensitive) return policy.keys;
  return true;
}

export function sameValue(a: ParameterValue | undefined, b: ParameterValue | undefined): boolean {
  if (typeof a === "object" && typeof b === "object") return a.min === b.min && a.max === b.max;
  return a === b;
}

const copy = (value: ParameterValue): ParameterValue => typeof value === "object" ? { min: value.min, max: value.max } : value;

/**
 * The values a guest follows, as the host has them. A value the host's own app forces is left out:
 * the guest's app decides those for its own device.
 */
export function mirroredSettings(settings: SettingsRegistry, policy: MirrorPolicy, extra: Readonly<Record<string, ParameterValue>> = {}): Record<string, ParameterValue> {
  const values: Record<string, ParameterValue> = {};
  for (const spec of settings.list()) {
    if (!isMirroredSetting(spec, policy)) continue;
    const state = settings.inspect(spec.id);
    if (state.provenance === "host") continue;
    values[spec.id] = copy(state.value);
  }
  for (const [id, value] of Object.entries(extra)) {
    const spec = settings.spec(id);
    if (spec && isMirroredSetting(spec, policy)) values[id] = copy(value);
  }
  return values;
}

export function diffSettings(before: Readonly<Record<string, ParameterValue>>, after: Readonly<Record<string, ParameterValue>>): { set: Record<string, ParameterValue>; unset: string[] } {
  const set: Record<string, ParameterValue> = {};
  for (const [id, value] of Object.entries(after)) if (!sameValue(before[id], value)) set[id] = value;
  return { set, unset: Object.keys(before).filter(id => !(id in after)) };
}

export interface SettingsFollower {
  /**
   * Follows these values. `complete`: they are all the host shares, so a value held before and
   * missing now goes back to the guest's own. `unset` does the same for the ids named.
   */
  apply(values: Readonly<Record<string, ParameterValue>>, options?: { complete?: boolean; unset?: readonly string[] }): void;
  /** The settings followed now. */
  held(): string[];
  /** Gives every setting back. */
  release(): void;
}

/** Keys first: a basemap that needs a key then finds it. */
const keysFirst = (settings: SettingsRegistry) => (a: string, b: string): number =>
  Number(settings.spec(b)?.sensitive === true) - Number(settings.spec(a)?.sensitive === true);

export function createSettingsFollower(settings: SettingsRegistry, reason: string): SettingsFollower {
  const held = new Map<string, { value: ParameterValue; release: () => void }>();
  const giveBack = (id: string): void => {
    const entry = held.get(id);
    if (!entry) return;
    held.delete(id);
    entry.release();
  };
  return {
    apply(values, options = {}) {
      if (options.complete) for (const id of [...held.keys()]) if (!(id in values)) giveBack(id);
      for (const id of options.unset ?? []) giveBack(id);
      for (const id of Object.keys(values).sort(keysFirst(settings))) {
        const value = values[id]!;
        const spec = settings.spec(id);
        // A host on another version may name settings this app does not have, or share more than this app follows.
        if (!spec || !isMirroredSetting(spec, { keys: true })) continue;
        const current = held.get(id);
        if (current && sameValue(current.value, value)) continue;
        const state = settings.inspect(id);
        // Something else on this device forces it: that wins, and the share does not stack over it.
        if (state.layers.forced && state.layers.forced.reason !== reason) continue;
        if (!current && sameValue(state.value, value)) continue;
        let release: () => void;
        try { release = settings.force(id, copy(value), reason); }
        catch { continue; }
        // The new value is in force before the old one is given back, so nothing flickers in between.
        current?.release();
        held.set(id, { value: copy(value), release });
      }
    },
    held: () => [...held.keys()],
    release() {
      for (const id of [...held.keys()]) giveBack(id);
    },
  };
}
