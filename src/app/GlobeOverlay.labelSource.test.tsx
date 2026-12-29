// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WindowOverlayHandle } from "../shell/WindowOverlay";
import { GlobeOverlay, type AppTabId } from "./GlobeOverlay";
import { validateHostTabs } from "./hostTabs";

function createLabelStore(initial: string) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: string) {
      value = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("GlobeOverlay reactive host tab labelSource", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("updates open tab visible text and close label without remounting host element", async () => {
    const labelStore = createLabelStore("Property");
    const availability = createLabelStore("open");
    const hostElement = document.createElement("section");
    const sentinel = document.createElement("div");
    sentinel.dataset.sentinel = "keep-state";
    sentinel.textContent = "Panel content";
    hostElement.append(sentinel);

    const hostTabs = validateHostTabs([
      {
        id: "host:property",
        label: "Property",
        element: hostElement,
        pickerGroup: "Selected property",
        availability: {
          getSnapshot: () => availability.getSnapshot() === "open",
          subscribe: availability.subscribe,
        },
        labelSource: labelStore,
      },
    ], container);

    const overlayApi: { current: WindowOverlayHandle<AppTabId> | null } = { current: null };

    await act(async () => {
      root.render(
        <GlobeOverlay
          app={null}
          overlayApi={overlayApi}
          hostTabs={hostTabs}
          storage={null}
          defaultWorkspace={{
            primary: { tabs: ["host:property"], activeTab: "host:property", collapsed: false },
          }}
        />,
      );
    });

    const getTabButton = () => container.querySelector<HTMLButtonElement>('[data-tab-id="host:property"]');
    expect(getTabButton()?.textContent).toBe("Property");
    expect(container.querySelector('[aria-label="Close Property tab"]')).not.toBeNull();
    expect(container.querySelector('[data-sentinel="keep-state"]')).toBe(sentinel);

    await act(async () => {
      labelStore.set("121 House Court");
    });

    expect(getTabButton()?.textContent).toBe("121 House Court");
    expect(container.querySelector('[aria-label="Close 121 House Court tab"]')).not.toBeNull();
    expect(container.querySelector('[data-sentinel="keep-state"]')).toBe(sentinel);

    await act(async () => {
      labelStore.set("   ");
    });

    expect(getTabButton()?.textContent).toBe("Property");
    expect(container.querySelector('[aria-label="Close Property tab"]')).not.toBeNull();
    expect(container.querySelector('[data-sentinel="keep-state"]')).toBe(sentinel);

    await act(async () => {
      labelStore.set("456 Oak Ave");
    });

    expect(getTabButton()?.textContent).toBe("456 Oak Ave");
    expect(container.querySelector('[aria-label="Close 456 Oak Ave tab"]')).not.toBeNull();
    expect(container.querySelector('[data-sentinel="keep-state"]')).toBe(sentinel);
  });
});
