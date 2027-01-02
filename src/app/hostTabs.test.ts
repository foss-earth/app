// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  HOST_TAB_ID_PATTERN,
  RESERVED_HOST_TAB_IDS,
  validateDynamicHostTabs,
  validateHostTabs,
  validateHostTabsSource,
  type GlobeAppHostTab,
  type HostTabsSource,
} from "./hostTabs";

describe("host window tab configuration", () => {
  const valid = (): GlobeAppHostTab => ({ id: "host:makerspaces", label: "Makerspaces", element: document.createElement("section") });
  it("keeps host content separate and snapshots metadata without moving the node", () => {
    const root = document.createElement("main"), original = valid(), parent = document.createElement("div");
    parent.append(original.element);
    const tabs = validateHostTabs([original], root);
    original.label = "Changed outside the application";
    expect(tabs[0].label).toBe("Makerspaces");
    expect(tabs[0].element).toBe(original.element);
    expect(original.element.parentElement).toBe(parent);
    expect(Object.isFrozen(tabs)).toBe(true);
  });
  it("allows dots, hyphens and underscores in host tab IDs", () => {
    const root = document.createElement("main");
    for (const id of [
      "host:property.owned.123e4567-e89b-12d3-a456-426614174000",
      "host:property.parcel.north-lot_2",
      "host:a",
    ] as const) {
      expect(HOST_TAB_ID_PATTERN.test(id)).toBe(true);
      const [tab] = validateHostTabs([{ ...valid(), id }], root);
      expect(tab.id).toBe(id);
    }
  });
  it("cannot replace native or image-instance tab identities", () => {
    for (const id of ["scenes", "images", "dev", "image:1", "host:", "host:bad id", "host:.leading-dot", "host:-leading-dash"]) {
      expect(() => validateHostTabs([{ ...valid(), id } as GlobeAppHostTab], document.createElement("main"))).toThrow(/Host tab IDs/);
    }
  });
  it("rejects duplicates, blank labels and shared or invalid DOM content", () => {
    const root = document.createElement("main"), tab = valid();
    expect(() => validateHostTabs([tab, { ...valid(), id: tab.id }], root)).toThrow(/Duplicate/);
    expect(() => validateHostTabs([{ ...tab, label: "  " }], root)).toThrow(/label/);
    expect(() => validateHostTabs([tab, { ...tab, id: "host:other" }], root)).toThrow(/own element/);
    expect(() => validateHostTabs([{ ...tab, element: document.createTextNode("not HTML") as unknown as HTMLElement }], root)).toThrow(/HTML element/);
    expect(() => validateHostTabs([{ ...tab, element: root }], root)).toThrow(/separate/);
    root.append(tab.element);
    expect(() => validateHostTabs([tab], root)).toThrow(/separate/);
  });
  it("rejects nested host content in either tab order without moving it", () => {
    const root = document.createElement("main"), parent = valid(), child = { ...valid(), id: "host:child" as const };
    parent.element.append(child.element);
    for (const tabs of [[parent, child], [child, parent]]) {
      expect(() => validateHostTabs(tabs, root)).toThrow(/must not contain one another/);
      expect(child.element.parentElement).toBe(parent.element);
    }
  });
  it("preserves valid reactive labelSource and availability and rejects invalid ones", () => {
    const root = document.createElement("main");
    const labelSource = { getSnapshot: () => "121 House Court", subscribe: () => () => {} };
    const availability = { getSnapshot: () => true, subscribe: () => () => {} };
    const tabs = validateHostTabs([{ ...valid(), labelSource, availability }], root);
    expect(tabs[0].labelSource).toBe(labelSource);
    expect(tabs[0].availability).toBe(availability);
    expect(() => validateHostTabs([{
      ...valid(),
      labelSource: { getSnapshot: () => "Bad" } as unknown as NonNullable<GlobeAppHostTab["labelSource"]>,
    }], root)).toThrow(/labelSource/);
    expect(() => validateHostTabs([{
      ...valid(),
      availability: { getSnapshot: () => true } as unknown as NonNullable<GlobeAppHostTab["availability"]>,
    }], root)).toThrow(/availability/);
  });
  it("validates dynamic host tabs source shape", () => {
    const source: HostTabsSource = { getSnapshot: () => [], subscribe: () => () => {} };
    expect(validateHostTabsSource(undefined)).toBeUndefined();
    expect(validateHostTabsSource(source)).toBe(source);
    expect(() => validateHostTabsSource({ getSnapshot: () => [] } as unknown as HostTabsSource)).toThrow(/Dynamic hostTabs source/);
  });
  it("validates dynamic host tabs against reserved IDs, static tabs, nested elements and already-adopted containers", () => {
    const root = document.createElement("main");
    const adoptedContainer = document.createElement("div");
    const nonAdoptedChild = document.createElement("div");
    root.append(nonAdoptedChild, adoptedContainer);

    const staticTab: GlobeAppHostTab = {
      id: "host:stats",
      label: "Stats",
      element: document.createElement("section"),
    };
    const staticWithReserved: GlobeAppHostTab[] = [
      staticTab,
      { id: "host:navigation", label: "Navigation", element: document.createElement("section") },
    ];

    for (const reservedId of RESERVED_HOST_TAB_IDS) {
      expect(() => validateDynamicHostTabs(
        [{ id: reservedId as GlobeAppHostTab["id"], label: "Clash", element: document.createElement("section") }],
        staticWithReserved,
        root,
        adoptedContainer,
      )).toThrow(/Duplicate/);
    }

    expect(() => validateDynamicHostTabs(
      [{ id: "host:stats", label: "Duplicate static", element: document.createElement("section") }],
      staticWithReserved,
      root,
      adoptedContainer,
    )).toThrow(/Duplicate/);

    const nestedInStatic = document.createElement("div");
    staticTab.element.append(nestedInStatic);
    expect(() => validateDynamicHostTabs(
      [{ id: "host:property.nested", label: "Nested", element: nestedInStatic }],
      staticWithReserved,
      root,
      adoptedContainer,
    )).toThrow(/must not contain one another/);
    nestedInStatic.remove();

    expect(() => validateDynamicHostTabs(
      [{ id: "host:property.inside", label: "Inside root", element: nonAdoptedChild }],
      staticWithReserved,
      root,
      adoptedContainer,
    )).toThrow(/separate/);

    expect(() => validateDynamicHostTabs(
      [{ id: "host:property.overlay", label: "Overlay itself", element: adoptedContainer }],
      staticWithReserved,
      root,
      adoptedContainer,
    )).toThrow(/separate/);

    const alreadyAdopted = document.createElement("section");
    adoptedContainer.append(alreadyAdopted);
    const dynamicA = { id: "host:property.1" as const, label: "Parcel 1", element: alreadyAdopted };
    const dynamicB = { id: "host:property.2" as const, label: "Parcel 2", element: document.createElement("section") };
    const validated = validateDynamicHostTabs([dynamicA, dynamicB], staticWithReserved, root, adoptedContainer);
    expect(validated).toHaveLength(2);
    expect(validated[0].element).toBe(alreadyAdopted);
    expect(validated[1].element).toBe(dynamicB.element);
  });
});
