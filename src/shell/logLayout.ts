import { browserOverlayGeometry, browserOverlayLayout, GAME_LOG_SIZE_EVENT } from "@g-ai/tabs-ui/browser";
import type { SettingsRegistry } from "@g-ai/tabs-ui/settings";
import type { DockLayout, WindowOverlayGeometry, WindowOverlayLayoutPort } from "@g-ai/tabs-ui/windowing";
import { SEPARATE_LOG_ID } from "../settings/catalogue/interface";

const MIN_WIDTH = 160;
const GRIP_CLEARANCE = 18;
const OCCUPANTS = ".foss-earth-dock-panel, .foss-earth-workspace-slot-launcher";

/**
 * The dock allocator sizes the windows first. Only lend unused space to the
 * log. In particular, never squeeze a resized dock or cover a launcher, grip,
 * joined picture, or the one compact strip. Keep the log in its selected tab.
 */
export function separateLogBox(overlay: HTMLElement, layout: DockLayout) {
  if (layout.mode === "stacked" || layout.presentation === "split"
    || overlay.querySelector(".foss-earth-joined-surface, .foss-earth-log-tab")) return null;
  const bounds = overlay.getBoundingClientRect();
  if (bounds.width <= 0) return null;
  let left = bounds.left, right = bounds.right;
  for (const element of overlay.querySelectorAll<HTMLElement>(OCCUPANTS)) {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    if (element.dataset.side === "left" || element.classList.contains("foss-earth-workspace-slot-launcher-left")) left = Math.max(left, rect.right);
    else right = Math.min(right, rect.left);
  }
  const width = Math.floor(right - left - GRIP_CLEARANCE * 2);
  if (width < MIN_WIDTH) return null;
  return { width: Math.min(width, 560), center: (left + right) / 2, top: Math.max(12, Math.round(bounds.top + 12)) };
}

export function createLogLayout(settings: SettingsRegistry, view: Window) {
  const doc = view.document;
  const browser = browserOverlayLayout(doc.documentElement);
  const base = browserOverlayGeometry(view, () => {
    const bar = doc.querySelector(".hud-bar")?.getBoundingClientRect();
    return bar && bar.height > 0 ? bar.top : null;
  });
  let overlay: HTMLElement | null = null;
  let current: DockLayout | null = null;
  let previous = "";
  const publish = () => {
    if (!current) return;
    const box = overlay && settings.has(SEPARATE_LOG_ID) && settings.get(SEPARATE_LOG_ID)
      ? separateLogBox(overlay, current) : null;
    const layout: DockLayout = {
      ...current,
      mode: box ? "dual" : current.mode === "dual" ? "columns" : current.mode,
      logVisible: !!box,
      logWidth: box?.width ?? 0,
      logCenter: box?.center ?? 0,
      logTop: box?.top ?? 12,
    };
    const key = JSON.stringify(layout);
    if (previous === key) return;
    previous = key;
    browser.publish(layout);
  };
  const geometry: WindowOverlayGeometry = {
    ...base,
    observeWidth(element, listener) {
      overlay = element;
      const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish);
      const observeDocks = () => {
        resize?.disconnect();
        for (const child of element.querySelectorAll(OCCUPANTS)) resize?.observe(child);
        publish();
      };
      const changes = new MutationObserver(records => {
        if (records.some(record => record.target === element || [...record.addedNodes, ...record.removedNodes]
          .some(node => node instanceof Element && (node.matches(".foss-earth-log-tab, #app-log") || node.querySelector(".foss-earth-log-tab"))))) observeDocks();
      });
      changes.observe(element, { childList: true, subtree: true });
      const stop = base.observeWidth(element, width => { listener(width); publish(); });
      const unwatch = settings.has(SEPARATE_LOG_ID) ? settings.watch(SEPARATE_LOG_ID, publish) : undefined;
      view.addEventListener(GAME_LOG_SIZE_EVENT, publish);
      view.addEventListener("scroll", publish, { passive: true });
      observeDocks();
      return () => {
        changes.disconnect(); resize?.disconnect(); stop(); unwatch?.();
        view.removeEventListener(GAME_LOG_SIZE_EVENT, publish);
        view.removeEventListener("scroll", publish);
        overlay = null;
      };
    },
  };
  const layout: WindowOverlayLayoutPort = {
    publish(value) { current = value; publish(); },
    clear() { current = null; previous = ""; browser.clear(); },
  };
  return { geometry, layout };
}
