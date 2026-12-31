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

/** Snapshot configuration before startup; never adopt or mutate a host's element here. */
export function validateHostTabs(
  tabs: readonly GlobeAppHostTab[] | undefined,
  root: HTMLElement,
  adoptedContainer?: HTMLElement | null,
): readonly GlobeAppHostTab[] {
  const ids = new Set<string>(["host:navigation", "host:share", "host:record", "host:gmoc"]), elements = new Set<HTMLElement>();
  const ElementClass = root.ownerDocument.defaultView?.HTMLElement;
  return Object.freeze((tabs ?? []).map(tab => {
    if (!tab || typeof tab.id !== "string" || !/^host:[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tab.id)) throw new Error("Host tab IDs must use host: followed by a nonempty letters/digits/dots/hyphens/underscores name.");
    if (ids.has(tab.id)) throw new Error(`Duplicate host tab ID: ${tab.id}`);
    if (typeof tab.label !== "string" || !tab.label.trim()) throw new Error("Host tabs need a nonempty label.");
    if (tab.labelSource !== undefined && (
      !tab.labelSource
      || typeof tab.labelSource.getSnapshot !== "function"
      || typeof tab.labelSource.subscribe !== "function"
    )) throw new Error("Host tab labelSource needs getSnapshot and subscribe functions.");
    if (!ElementClass || !(tab.element instanceof ElementClass) || tab.element.ownerDocument !== root.ownerDocument) throw new Error("A host tab needs an HTML element from this application's document.");
    const alreadyAdopted = Boolean(adoptedContainer && adoptedContainer.contains(tab.element));
    if (tab.element === root || tab.element.contains(root) || (root.contains(tab.element) && !alreadyAdopted)) throw new Error("A host tab element must be separate from the application's root.");
    if (elements.has(tab.element)) throw new Error("Each host tab needs its own element.");
    for (const element of elements) {
      if (element.contains(tab.element) || tab.element.contains(element)) throw new Error("Host tab elements must not contain one another; each tab needs independent content.");
    }
    ids.add(tab.id); elements.add(tab.element);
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
