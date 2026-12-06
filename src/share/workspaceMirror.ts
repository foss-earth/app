/**
 * Open tabs in a live share (docs/docs/proposals/live-sharing.html). A guest opens, closes, selects,
 * minimizes and expands tabs until each side holds what the host's does. The window overlay commits
 * each change on its next render, so the guest makes one change at a time and looks again once it has
 * landed. A tab this app does not have, such as an image the host opened from its own disk, stays out.
 */
import type { SideShare, WorkspaceShare } from "./protocol";

export type SideId = "primary" | "secondary";
const SIDES: readonly SideId[] = ["primary", "secondary"];

export interface WorkspaceSideLike {
  readonly tabs: readonly string[];
  readonly activeTab: string | null;
  readonly collapsed?: boolean;
  readonly contextHidden: readonly string[];
}
export interface WorkspaceLike {
  readonly primary: WorkspaceSideLike;
  readonly secondary: WorkspaceSideLike;
}

export interface WorkspacePort {
  /** Null until the window overlay is up. */
  snapshot(): WorkspaceLike | null;
  /** Calls back after each committed change; returns its removal. */
  subscribe(listener: () => void): () => void;
  /** Opens the tab on that side, or selects it where it is. */
  open(tabId: string, side: SideId): void;
  close(tabId: string): void;
  /** Minimizes (`true`) or expands (`false`) that side's window. */
  setCollapsed?(side: SideId, collapsed: boolean): void;
}

/** The log is part of the screen's layout, not a tab the person chose. */
const LAYOUT_TABS: ReadonlySet<string> = new Set(["log"]);

export function workspaceShareOf(snapshot: WorkspaceLike): WorkspaceShare {
  const side = (entry: WorkspaceSideLike): SideShare => ({
    tabs: entry.tabs.filter(tab => !LAYOUT_TABS.has(tab)),
    active: entry.activeTab !== null && LAYOUT_TABS.has(entry.activeTab) ? null : entry.activeTab,
    hidden: [...entry.contextHidden],
    collapsed: Boolean(entry.collapsed),
  });
  return { primary: side(snapshot.primary), secondary: side(snapshot.secondary) };
}

interface Step { key: string; run(port: WorkspacePort): void }

/** The next change that brings `current` toward `desired`, skipping those already tried. */
export function nextWorkspaceStep(current: WorkspaceLike, desired: WorkspaceShare, tried: ReadonlySet<string>): Step | null {
  const sideOf = (tab: string): SideId | null => SIDES.find(side => current[side].tabs.includes(tab)) ?? null;
  const wanted = new Set(SIDES.flatMap(side => [...desired[side].tabs, ...desired[side].hidden]));
  const hiddenHere = new Set(SIDES.flatMap(side => current[side].contextHidden));
  const candidates: Step[] = [];
  for (const side of SIDES) {
    for (const tab of current[side].tabs) {
      if (LAYOUT_TABS.has(tab) || wanted.has(tab)) continue;
      candidates.push({ key: `close ${tab}`, run: port => port.close(tab) });
    }
  }
  for (const side of SIDES) {
    for (const tab of desired[side].tabs) {
      const where = sideOf(tab);
      // On the other side: close it here so it opens there.
      if (where && where !== side) candidates.push({ key: `move ${tab} ${side}`, run: port => port.close(tab) });
      else if (!where && !hiddenHere.has(tab)) candidates.push({ key: `open ${tab} ${side}`, run: port => port.open(tab, side) });
    }
  }
  for (const side of SIDES) {
    const active = desired[side].active;
    if (active && current[side].activeTab !== active && current[side].tabs.includes(active)) {
      candidates.push({ key: `select ${active} ${side}`, run: port => port.open(active, side) });
    }
  }
  for (const side of SIDES) {
    const want = Boolean(desired[side].collapsed);
    if (Boolean(current[side].collapsed) !== want && (current[side].tabs.length > 0 || !want)) {
      candidates.push({ key: `collapse ${side} ${want}`, run: port => port.setCollapsed?.(side, want) });
    }
  }
  return candidates.find(step => !tried.has(step.key)) ?? null;
}

export interface WorkspaceFollower {
  follow(share: WorkspaceShare): void;
  /** The guest's own layout when following began. */
  own(): WorkspaceShare | null;
  /** Puts the guest's own layout back, then stops. */
  restore(): void;
  dispose(): void;
}

/**
 * Where a guest keeps its own layout while it follows. The overlay saves the layout it shows, the
 * host's by then, so a page reloaded meanwhile would otherwise take that for the guest's own.
 */
export interface OwnLayoutStore {
  load(): WorkspaceShare | null;
  /** Null once the layout is back. */
  save(layout: WorkspaceShare | null): void;
}

/** `layout` with `tab` kept on the side it is on now, and in front if it is now. */
function keeping(layout: WorkspaceShare, current: WorkspaceLike, tab: string): WorkspaceShare {
  const side = SIDES.find(id => current[id].tabs.includes(tab));
  if (!side) return layout;
  const without = (entry: SideShare): SideShare => ({ ...entry, tabs: entry.tabs.filter(other => other !== tab), active: entry.active === tab ? null : entry.active });
  const next = { primary: without(layout.primary), secondary: without(layout.secondary) };
  next[side] = {
    ...next[side],
    tabs: [...next[side].tabs, tab],
    active: current[side].activeTab === tab ? tab : next[side].active,
    collapsed: current[side].activeTab === tab ? false : next[side].collapsed,
  };
  return next;
}

export interface WorkspaceFollowerOptions {
  keep?: OwnLayoutStore;
  /** A tab that putting the guest's layout back leaves where it is, as the Share tab, so whoever left sees how to rejoin. */
  stay?: string;
}

export function createWorkspaceFollower(port: WorkspacePort, timers: { setTimeout(callback: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }, options: WorkspaceFollowerOptions = {}): WorkspaceFollower {
  const { keep, stay } = options;
  let desired: WorkspaceShare | null = null;
  let tried = new Set<string>();
  let timer: unknown = null;
  let ownLayout: WorkspaceShare | null = null;
  let settled = false;
  let restoring = false;
  let disposed = false;
  const schedule = (ms: number): void => {
    if (disposed) return;
    if (timer !== null) timers.clearTimeout(timer);
    timer = timers.setTimeout(step, ms);
  };
  function step(): void {
    timer = null;
    if (disposed || !desired) return;
    const current = port.snapshot();
    if (!current) { schedule(250); return; }
    if (!ownLayout) {
      ownLayout = keep?.load() ?? workspaceShareOf(current);
      keep?.save(ownLayout);
    }
    const next = nextWorkspaceStep(current, desired, tried);
    if (!next) { settled = true; if (restoring) dispose(); return; }
    tried.add(next.key);
    next.run(port);
    // The overlay's commit calls back sooner; this covers a change that commits nothing.
    schedule(80);
  }
  // Once settled, a guest expanding a minimized Share tab to leave does not snap back closed.
  const off = port.subscribe(() => { if (desired && !settled) schedule(0); });
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (timer !== null) timers.clearTimeout(timer);
    off();
  }
  return {
    follow(share) {
      if (restoring) return;
      if (desired && JSON.stringify(desired) === JSON.stringify(share)) return;
      desired = share;
      tried = new Set();
      settled = false;
      schedule(0);
    },
    own: () => ownLayout,
    restore() {
      if (disposed) return;
      // Left before the host's tabs came: what a page before a reload kept is still the guest's.
      ownLayout ??= keep?.load() ?? null;
      keep?.save(null);
      if (!ownLayout) { dispose(); return; }
      restoring = true;
      const current = port.snapshot();
      desired = stay && current ? keeping(ownLayout, current, stay) : ownLayout;
      tried = new Set();
      settled = false;
      schedule(0);
    },
    dispose,
  };
}
