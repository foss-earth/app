/** Application-owned content joins the existing window tabs. Shared UI owns docking and lifetime. */
export type HostTabId = `host:${string}`;
export interface GlobeAppHostTab {
  id: HostTabId;
  label: string;
  /** Optional reactive label for a tab whose title follows host selection without changing ID or remounting. */
  labelSource?: {
    getSnapshot(): string;
    subscribe(listener: () => void): () => void;
  };
  element: HTMLElement;
  /** Optional picker heading. All built-in choices stay together under FOSS Earth. */
  pickerGroup?: string;
  /** Tabs in the same group replace one another across both docks. */
  conflictGroup?: string;
  /** Contextual choices can follow the host's selection without rebuilding the globe. */
  availability?: {
    getSnapshot(): boolean;
    subscribe(listener: () => void): () => void;
  };
}

/**
 * Reactive source of dynamic host tabs that can be added, updated, or removed
 * at runtime without remounting the globe or resetting other open tabs.
 *
 * Follows the `useSyncExternalStore` contract: `getSnapshot()` must return the
 * same array reference while the tab list is unchanged, and a new array
 * reference whenever tabs are added, removed, or updated.
 */
export interface HostTabsSource {
  getSnapshot(): readonly GlobeAppHostTab[];
  subscribe(listener: () => void): () => void;
}

/**
 * Allowed host tab ID pattern: `host:` followed by an ASCII letter or digit,
 * then any combination of letters, digits, dots, hyphens, and underscores
 * (for example `host:property.owned.<uuid>` or `host:property.parcel.<slug>`).
 */
export const HOST_TAB_ID_PATTERN = /^host:[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Host tab IDs reserved for built-in app extensions. */
export const RESERVED_HOST_TAB_IDS: ReadonlySet<string> = new Set([
  "host:navigation",
  "host:share",
  "host:record",
  "host:gmoc",
]);

const EMPTY_HOST_TABS: readonly GlobeAppHostTab[] = Object.freeze([]);

export function validateHostTabsSource(
  source: HostTabsSource | undefined,
): HostTabsSource | undefined {
  if (source === undefined) return undefined;
  if (
    !source
    || typeof source.getSnapshot !== "function"
    || typeof source.subscribe !== "function"
  ) {
    throw new Error("Dynamic hostTabs source needs getSnapshot and subscribe functions.");
  }
  return source;
}

function validateHostTabList(
  tabs: readonly GlobeAppHostTab[] | undefined,
  options: {
    root?: HTMLElement | null;
    adoptedContainer?: HTMLElement | null;
    existingTabs?: readonly GlobeAppHostTab[];
  },
): readonly GlobeAppHostTab[] {
  if (!tabs || tabs.length === 0) return EMPTY_HOST_TABS;
  const { root = null, adoptedContainer = null, existingTabs = [] } = options;
  const ownerDocument = root?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const ElementClass = ownerDocument?.defaultView?.HTMLElement;
  const ids = new Set<string>(RESERVED_HOST_TAB_IDS);
  const elements = new Set<HTMLElement>();
  for (const existing of existingTabs) {
    ids.add(existing.id);
    elements.add(existing.element);
  }
  return Object.freeze(tabs.map(tab => {
    if (!tab || typeof tab.id !== "string" || !HOST_TAB_ID_PATTERN.test(tab.id)) {
      throw new Error("Host tab IDs must use host: followed by a nonempty letters/digits/dots/hyphens/underscores name.");
    }
    if (ids.has(tab.id)) throw new Error(`Duplicate host tab ID: ${tab.id}`);
    if (typeof tab.label !== "string" || !tab.label.trim()) throw new Error("Host tabs need a nonempty label.");
    if (tab.labelSource !== undefined && (
      !tab.labelSource
      || typeof tab.labelSource.getSnapshot !== "function"
      || typeof tab.labelSource.subscribe !== "function"
    )) throw new Error("Host tab labelSource needs getSnapshot and subscribe functions.");
    if (tab.availability !== undefined && (
      !tab.availability
      || typeof tab.availability.getSnapshot !== "function"
      || typeof tab.availability.subscribe !== "function"
    )) throw new Error("Host tab availability needs getSnapshot and subscribe functions.");
    if (!ownerDocument || !ElementClass || !(tab.element instanceof ElementClass) || tab.element.ownerDocument !== ownerDocument) {
      throw new Error("A host tab needs an HTML element from this application's document.");
    }
    if (tab.element === ownerDocument.documentElement || tab.element === ownerDocument.body) {
      throw new Error("A host tab element must be separate from the application's root.");
    }
    if (root) {
      const alreadyAdopted = Boolean(adoptedContainer && adoptedContainer !== tab.element && adoptedContainer.contains(tab.element));
      if (tab.element === root || tab.element.contains(root) || (root.contains(tab.element) && !alreadyAdopted)) {
        throw new Error("A host tab element must be separate from the application's root.");
      }
    }
    if (elements.has(tab.element)) throw new Error("Each host tab needs its own element.");
    for (const element of elements) {
      if (element.contains(tab.element) || tab.element.contains(element)) {
        throw new Error("Host tab elements must not contain one another; each tab needs independent content.");
      }
    }
    ids.add(tab.id);
    elements.add(tab.element);
    const group = tab.conflictGroup?.trim();
    const pickerGroup = tab.pickerGroup?.trim();
    return Object.freeze({
      id: tab.id, label: tab.label.trim(), element: tab.element,
      ...(tab.labelSource ? { labelSource: tab.labelSource } : {}),
      ...(tab.availability ? { availability: tab.availability } : {}),
      ...(group ? { conflictGroup: group } : {}),
      ...(pickerGroup ? { pickerGroup } : {}),
    });
  }));
}

/** Snapshot configuration before startup; never adopt or mutate a host's element here. */
export function validateHostTabs(
  tabs: readonly GlobeAppHostTab[] | undefined,
  root: HTMLElement,
  adoptedContainer?: HTMLElement | null,
  existingTabs?: readonly GlobeAppHostTab[],
): readonly GlobeAppHostTab[] {
  return validateHostTabList(tabs, { root, adoptedContainer, existingTabs });
}

/**
 * Validate dynamic host tabs against reserved IDs, already-validated static host tabs,
 * and each other. Elements already mounted inside `adoptedContainer` remain valid
 * when other dynamic tabs are added or removed.
 */
export function validateDynamicHostTabs(
  dynamicTabs: readonly GlobeAppHostTab[] | undefined,
  staticTabs: readonly GlobeAppHostTab[],
  root?: HTMLElement | null,
  adoptedContainer?: HTMLElement | null,
): readonly GlobeAppHostTab[] {
  return validateHostTabList(dynamicTabs, { root, adoptedContainer, existingTabs: staticTabs });
}
