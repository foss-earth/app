// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createImageDocumentRegistry, type ImageDocumentDescription } from "../../imageTabs/imageDocuments";
import type { GlobeAppHandle } from "../createGlobeApp";
import { ImagesTab } from "./ImagesTab";

const description: ImageDocumentDescription = {
  title: "Bridge.jpg", mimeType: "image/jpeg", assetKey: "bridge", revision: "1", encodedBytes: 900,
  width: 600, height: 350, source: { kind: "url", url: "https://example.org/photo.jpg" },
};

const cleanup: (() => void)[] = [];
afterEach(async () => {
  await act(async () => { for (const dispose of cleanup.splice(0)) dispose(); });
  vi.unstubAllGlobals();
});

async function setup(image = description) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = createImageDocumentRegistry();
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  cleanup.push(() => { root.unmount(); host.remove(); });
  const openUrl = vi.fn(async () => true), inspect = vi.fn(async () => image);
  const openDocument = vi.fn(), place = vi.fn(() => true);
  const view = { opening: { busy: false, error: null } };
  const state = { photos: [], active: null, error: null };
  const subscribe = () => () => {};
  const app = {
    imageTabs: { registry, subscribe, getView: () => view, inspect, openDocument, openUrl },
    photos: { subscribe, getSnapshot: () => state, place },
    getViewState: () => ({ latDeg: 44.975123456, lonDeg: -93.235 }),
  } as unknown as GlobeAppHandle;
  await act(async () => root.render(<ImagesTab app={app} />));
  const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text && !b.closest("[hidden]"))!;
  const click = (text: string) => act(async () => button(text).click());
  const address = host.querySelector<HTMLInputElement>('[aria-label="Image address"]')!;
  const fill = (field: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const inputs = () => [...host.querySelectorAll<HTMLInputElement>(".foss-earth-photo-fields input")];
  return { host, registry, button, click, address, fill, inputs, inspect, openDocument, openUrl, place };
}

describe("the Images tab", () => {
  it("keeps an entered URL while switching between all three sources and opens it without placing it", async () => {
    const p = await setup();
    expect(p.button("Open in tab").disabled).toBe(true);
    await p.fill(p.address, "bridge.jpg");
    await p.click("Google 360°");
    expect(p.host.textContent).toContain("Maps / Earth 360°");
    await p.click("Prepared panorama");
    expect(p.host.textContent).toContain("Prepared fragment");
    await p.click("Flat image");
    expect(p.address.value).toBe("bridge.jpg");
    await p.click("Open in tab");
    expect(p.openUrl).toHaveBeenCalledWith("bridge.jpg");
    expect(p.place).not.toHaveBeenCalled();
    expect(p.address.value).toBe("");
  });

  it("offers GPS and map coordinates, accepts a corrected direction and waits for confirmation", async () => {
    const image = { ...description, location: { latitudeDeg: 48.5, longitudeDeg: -60.125, headingDeg: 84 } };
    const p = await setup(image);
    await p.fill(p.address, "bridge.jpg");
    await p.click("Place on globe…");
    expect(p.inspect).toHaveBeenCalledWith("bridge.jpg");
    expect(p.inputs().map(field => field.value)).toEqual(["48.5", "-60.125", "8", "84", "0", "60"]);
    await p.click("Use map center");
    expect(p.inputs()[0].value).toBe("44.9751235");
    await p.click("Use photo GPS");
    await p.fill(p.inputs()[3], "119");
    expect(p.place).not.toHaveBeenCalled();
    await p.click("Place on globe");
    expect(p.place).toHaveBeenCalledWith(image, {
      latitudeDeg: 48.5, longitudeDeg: -60.125, headingDeg: 119, pitchDeg: 0, fovDeg: 60, heightReference: "ground", heightMeters: 8,
    });
    expect(p.openDocument).not.toHaveBeenCalled();
  });

  it("lets a local file open in a tab even without GPS and places an already open document", async () => {
    const p = await setup();
    const input = p.host.querySelector('input[type="file"]')!;
    const file = new File(["data"], "Bridge.jpg", { type: "image/jpeg" });
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(p.inspect).toHaveBeenCalledWith(file);
    expect(p.button("Use photo GPS")).toBeUndefined();
    await p.click("Open in tab");
    expect(p.openDocument).toHaveBeenCalledWith(description);
    expect(p.place).not.toHaveBeenCalled();
    await p.click("Cancel");
    await act(async () => { p.registry.open(description); });
    const item = p.host.querySelector<HTMLButtonElement>(".foss-earth-photo-item button")!;
    await act(async () => item.click());
    await p.click("Place on globe");
    expect(p.inspect).toHaveBeenCalledOnce();
    expect(p.place).toHaveBeenCalledWith(expect.objectContaining({ assetKey: "bridge" }),
      expect.objectContaining({ latitudeDeg: 44.9751235, longitudeDeg: -93.235 }));
  });
});
