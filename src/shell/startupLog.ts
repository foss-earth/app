import type { GameLog, GameLogLine } from "@g-ai/tabs-ui/browser";
import type { WindowSlotId } from "@g-ai/tabs-ui/windowing";
import type { WindowOverlayHandle } from "./WindowOverlay";

export interface StartupProgressStep {
  readonly id: string;
  /** Short public task name (never URLs, raw errors or account details). */
  readonly label: string;
  readonly kind: "initial" | "stream" | "retry";
  readonly state: "loading" | "done" | "failed";
  /** Present only for real counts with a known total; omitted for indeterminate progress. */
  readonly count?: { readonly completed: number; readonly total: number };
}

export interface StartupProgressSource {
  getSnapshot(): readonly StartupProgressStep[];
  subscribe(listener: () => void): () => void;
}

export type StartupLogOverlayHandle = Pick<
  WindowOverlayHandle<string>,
  "openOrSelectTab" | "openTabInSlot" | "setSlotCollapsed" | "workspace"
>;

export interface StartupLogOptions {
  log: Pick<GameLog, "print" | "minimize" | "isMinimized" | "element">;
  source: StartupProgressSource;
  /** Workspace handle for auto-opening/auto-minimizing Log without stealing focus. */
  getOverlay?: () => StartupLogOverlayHandle | null;
  /** Optional readiness hook so startup sync runs as soon as the overlay commits. */
  onOverlayReady?: (listener: (api: StartupLogOverlayHandle | null) => void) => () => void;
  /** Auto-open Log during startup when both docks are empty. Default: true. */
  autoOpenWhenEmpty?: boolean;
  /**
   * Auto-open Log alongside default tabs on first use (only when no saved
   * workspace existed before mount), then leave Log available and restore the displaced
   * default tab once finite initial startup finishes untouched. Default: false.
   */
  autoOpenOnFirstUse?: boolean;
  /** Preferred slot when auto-opening alongside default tabs on first use. Default: "primary". */
  autoOpenSlot?: WindowSlotId;
  /** Initial step IDs that must appear and finish before one-shot auto-minimize triggers. */
  requiredSteps?: readonly string[];
}

function stepText(step: StartupProgressStep): string {
  if (step.state === "loading" && step.count) {
    return `${step.label} (${step.count.completed}/${step.count.total})`;
  }
  return step.label;
}

function stepProgress(step: StartupProgressStep): number | null | undefined {
  if (step.state !== "loading") return undefined;
  if (!step.count || step.count.total <= 0) return null;
  return Math.max(0, Math.min(1, step.count.completed / step.count.total));
}

function stepTone(step: StartupProgressStep): "progress" | "success" | "error" {
  if (step.state === "done") return "success";
  if (step.state === "failed") return "error";
  return "progress";
}

function sameTabs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tab, index) => tab === b[index]);
}

/**
 * Mirrors live startup progress bars into the shared GameLog and performs a
 * single auto-minimize/restore once finite initial startup work settles,
 * provided the user has not interacted with the log or switched panels.
 * Never steals focus or replaces a saved explicit tab.
 */
export function connectStartupProgress(options: StartupLogOptions): () => void {
  const {
    log,
    source,
    getOverlay,
    onOverlayReady,
    autoOpenWhenEmpty = true,
    autoOpenOnFirstUse = false,
    autoOpenSlot = "primary",
    requiredSteps,
  } = options;
  const lines = new Map<string, { line: GameLogLine; signature: string }>();
  let disposed = false;
  let userTouched = false;
  let autoMinimized = false;
  let autoOpened = false;
  let autoOpenedMode: "empty-slot" | "alongside" | null = null;
  let pendingAutoOpen = false;
  let autoOpenedSlot: WindowSlotId | null = null;
  let preOpenSlotTabs: readonly string[] | null = null;
  let expectedSlotTabs: readonly string[] | null = null;
  let displacedActiveTab: string | null = null;
  let displacedWasCollapsed = false;
  let sawInitialWork = false;
  let unsubscribeWorkspace: (() => void) | null = null;

  const markTouched = (): void => { userTouched = true; };
  const onPointerOrKey = (): void => { markTouched(); };
  log.element.addEventListener("pointerdown", onPointerOrKey, true);
  log.element.addEventListener("keydown", onPointerOrKey, true);

  const hasLogFocus = (): boolean => {
    const active = log.element.ownerDocument.activeElement;
    return active !== null && log.element.contains(active);
  };

  const watchWorkspace = (): void => {
    if (unsubscribeWorkspace) return;
    const overlay = getOverlay?.();
    if (!overlay) return;
    let lastRevision = overlay.workspace.getSnapshot().revision;
    unsubscribeWorkspace = overlay.workspace.subscribe(() => {
      if (disposed) return;
      const snap = overlay.workspace.getSnapshot();
      if (snap.revision === lastRevision) return;
      lastRevision = snap.revision;

      if (pendingAutoOpen) {
        if (autoOpenedMode === "empty-slot") {
          const openedIn = snap.primary.tabs.length === 1 && snap.primary.activeTab === "log" ? "primary"
            : snap.secondary.tabs.length === 1 && snap.secondary.activeTab === "log" ? "secondary" : null;
          if (openedIn) {
            pendingAutoOpen = false;
            autoOpenedSlot = openedIn;
            expectedSlotTabs = ["log"];
            sync();
            return;
          }
          // Unrelated snapshot metadata (such as compact/focusedSide) may commit before our open.
          if (snap.primary.tabs.length === 0 && snap.secondary.tabs.length === 0) return;
        } else if (autoOpenedMode === "alongside" && autoOpenedSlot && expectedSlotTabs) {
          const slot = snap[autoOpenedSlot];
          if (slot.activeTab === "log" && !slot.collapsed && sameTabs(slot.tabs, expectedSlotTabs)) {
            pendingAutoOpen = false;
            sync();
            return;
          }
          if (
            preOpenSlotTabs
            && sameTabs(slot.tabs, preOpenSlotTabs)
            && slot.activeTab === displacedActiveTab
            && slot.collapsed === displacedWasCollapsed
          ) {
            return;
          }
        }
        // Any other state change while waiting for our open means the user acted.
        pendingAutoOpen = false;
        userTouched = true;
        return;
      }

      if (autoOpened && autoOpenedSlot && !autoMinimized) {
        const slot = snap[autoOpenedSlot];
        // Any user tab switch, addition, close or collapse cancels automatic restoration.
        const unchanged = slot.activeTab === "log"
          && !slot.collapsed
          && (expectedSlotTabs ? sameTabs(slot.tabs, expectedSlotTabs) : slot.tabs.length === 1);
        if (!unchanged) {
          userTouched = true;
        }
      }
    });
  };

  const sync = (): void => {
    if (disposed) return;
    const steps = source.getSnapshot();
    const present = new Set<string>();

    for (const step of steps) {
      present.add(step.id);
      if (step.kind === "initial") sawInitialWork = true;
      const text = stepText(step);
      const tone = stepTone(step);
      const progress = stepProgress(step);
      const signature = `${text}|${tone}|${progress === null ? "null" : progress === undefined ? "" : progress.toFixed(4)}`;
      const existing = lines.get(step.id);
      if (existing) {
        if (existing.signature === signature) continue;
        // Updates to progress/done stay silent so they never re-expand a minimized log.
        existing.line.update({ text, tone, progress, silent: tone !== "error" });
        existing.signature = signature;
      } else {
        const line = log.print({ text, tone, progress });
        lines.set(step.id, { line, signature });
      }
    }

    for (const [id, entry] of lines) {
      if (present.has(id)) continue;
      entry.line.remove();
      lines.delete(id);
    }

    const initialSteps = steps.filter(step => step.kind === "initial");
    const initialLoading = initialSteps.some(step => step.state === "loading");
    const initialPending = initialLoading || (
      sawInitialWork
      && Boolean(requiredSteps?.some(id => {
        const step = initialSteps.find(candidate => candidate.id === id);
        return !step || step.state === "loading";
      }))
    );
    const overlay = getOverlay?.() ?? null;
    watchWorkspace();

    if (initialPending && !userTouched && !autoMinimized && !autoOpened && overlay) {
      const floating = log.element.ownerDocument.documentElement.dataset.logVisible === "true";
      const snap = overlay.workspace.getSnapshot();
      const logAlreadyOpen = snap.primary.tabs.includes("log") || snap.secondary.tabs.includes("log");
      if (!floating && !logAlreadyOpen) {
        const bothEmpty = snap.primary.tabs.length === 0 && snap.secondary.tabs.length === 0;
        if (autoOpenWhenEmpty && bothEmpty) {
          autoOpened = true;
          autoOpenedMode = "empty-slot";
          autoOpenedSlot = autoOpenSlot;
          preOpenSlotTabs = [];
          expectedSlotTabs = ["log"];
          pendingAutoOpen = true;
          overlay.openTabInSlot("log", autoOpenSlot);
          const after = overlay.workspace.getSnapshot()[autoOpenSlot];
          if (after.tabs.length === 1 && after.activeTab === "log" && !after.collapsed) {
            pendingAutoOpen = false;
          }
        } else if (autoOpenOnFirstUse) {
          const targetSlot: WindowSlotId = snap[autoOpenSlot].tabs.length > 0
            ? autoOpenSlot
            : (autoOpenSlot === "primary" ? "secondary" : "primary");
          const targetState = snap[targetSlot];
          autoOpened = true;
          autoOpenedSlot = targetSlot;
          displacedActiveTab = targetState.activeTab;
          displacedWasCollapsed = targetState.collapsed;
          preOpenSlotTabs = [...targetState.tabs];
          expectedSlotTabs = [...targetState.tabs, "log"];
          autoOpenedMode = targetState.tabs.length === 0 ? "empty-slot" : "alongside";
          pendingAutoOpen = true;
          overlay.openTabInSlot("log", targetSlot);
          const after = overlay.workspace.getSnapshot()[targetSlot];
          if (after.activeTab === "log" && !after.collapsed && sameTabs(after.tabs, expectedSlotTabs)) {
            pendingAutoOpen = false;
          }
        }
      }
    }

    if (autoMinimized || userTouched || pendingAutoOpen || !sawInitialWork || initialSteps.length === 0) return;
    if (requiredSteps?.some(id => !initialSteps.some(step => step.id === id))) return;
    if (!initialSteps.every(step => step.state === "done")) return;
    if (hasLogFocus()) {
      userTouched = true;
      return;
    }

    // Finite initial startup work has settled cleanly: auto-minimize/restore once without stealing focus.
    autoMinimized = true;
    const floating = log.element.ownerDocument.documentElement.dataset.logVisible === "true";
    if (floating) {
      if (!log.isMinimized()) log.minimize();
      return;
    }
    if (!autoOpened || !overlay) return;
    const snap = overlay.workspace.getSnapshot();
    const targetSlot = autoOpenedSlot
      ?? (snap.primary.tabs.length === 1 && snap.primary.activeTab === "log" ? "primary"
        : snap.secondary.tabs.length === 1 && snap.secondary.activeTab === "log" ? "secondary" : null);
    if (!targetSlot) return;
    const slot = snap[targetSlot];
    if (slot.activeTab !== "log" || slot.collapsed) return;
    if (expectedSlotTabs && !sameTabs(slot.tabs, expectedSlotTabs)) return;

    if (autoOpenedMode === "empty-slot") {
      if (slot.tabs.length === 1) overlay.setSlotCollapsed(targetSlot, true);
      return;
    }

    if (autoOpenedMode === "alongside") {
      // Minimize by returning to the displaced tab. Leave the Log tab and its
      // history one click away while the map continues to stream.
      if (displacedActiveTab && slot.tabs.includes(displacedActiveTab)) {
        overlay.openOrSelectTab(displacedActiveTab);
      }
      if (displacedWasCollapsed) overlay.setSlotCollapsed(targetSlot, true);
    }
  };

  const unsubscribeSource = source.subscribe(sync);
  const unsubscribeReady = onOverlayReady?.(() => sync()) ?? null;
  sync();

  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeSource();
    unsubscribeReady?.();
    unsubscribeWorkspace?.();
    unsubscribeWorkspace = null;
    log.element.removeEventListener("pointerdown", onPointerOrKey, true);
    log.element.removeEventListener("keydown", onPointerOrKey, true);
    for (const entry of lines.values()) entry.line.remove();
    lines.clear();
  };
}
