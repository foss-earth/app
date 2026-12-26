// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createAgentApprovalModal } from "./approvalModal";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("createAgentApprovalModal", () => {
  it("shows Approve and Deny (hiding Block) on first request and focuses Deny", async () => {
    const modal = createAgentApprovalModal(document);
    const handle = modal.prompt({
      clientId: "client-123456",
      label: "foss-earth-cli (macbook)",
      address: "203.0.113.42",
      priorDenials: 0,
      canBlock: false,
    });

    const overlay = document.querySelector<HTMLElement>(".foss-earth-agent-modal");
    expect(overlay?.hidden).toBe(false);
    expect(overlay?.textContent).toContain("foss-earth-cli (macbook)");
    expect(overlay?.textContent).toContain("203.0.113.42");
    expect(overlay?.textContent).toContain("client-123456");

    const blockBtn = document.querySelector<HTMLButtonElement>(".foss-earth-agent-modal__block");
    const denyBtn = document.querySelector<HTMLButtonElement>(".foss-earth-agent-modal__deny");
    const approveBtn = document.querySelector<HTMLButtonElement>(".foss-earth-agent-modal__approve");
    expect(blockBtn?.hidden).toBe(true);
    expect(document.activeElement).toBe(denyBtn);

    approveBtn?.click();
    expect(await handle.promise).toBe("approve");
    expect(overlay?.hidden).toBe(true);
    modal.destroy();
  });

  it("shows Block button after a prior denial and resolves block", async () => {
    const modal = createAgentApprovalModal(document);
    const handle = modal.prompt({
      clientId: "client-repeat",
      label: "Repeat Agent",
      address: "198.51.100.7",
      priorDenials: 2,
      canBlock: true,
    });

    const overlay = document.querySelector<HTMLElement>(".foss-earth-agent-modal");
    const blockBtn = document.querySelector<HTMLButtonElement>(".foss-earth-agent-modal__block");
    expect(blockBtn?.hidden).toBe(false);
    expect(overlay?.textContent).toContain("Previously denied 2 times");

    blockBtn?.click();
    expect(await handle.promise).toBe("block");
    expect(overlay?.hidden).toBe(true);
    modal.destroy();
  });

  it("stays pending across a focus change and a backdrop click, but denies on Escape or cancel", async () => {
    const modal = createAgentApprovalModal(document);

    const first = modal.prompt({
      clientId: "client-esc",
      label: "Agent Esc",
      address: null,
      priorDenials: 0,
      canBlock: false,
    });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(await first.promise).toBe("deny");

    const second = modal.prompt({
      clientId: "client-backdrop",
      label: "Agent Backdrop",
      address: null,
      priorDenials: 0,
      canBlock: false,
    });
    const overlay = document.querySelector<HTMLElement>(".foss-earth-agent-modal")!;
    overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(overlay.hidden).toBe(false);
    overlay.querySelector<HTMLButtonElement>(".foss-earth-agent-modal__approve")!.click();
    expect(await second.promise).toBe("approve");

    const third = modal.prompt({
      clientId: "client-cancel",
      label: "Agent Cancel",
      address: null,
      priorDenials: 0,
      canBlock: false,
    });
    third.cancel();
    expect(await third.promise).toBe("deny");
    modal.destroy();
  });

  it("uses custom appName in the confirmation prompt when supplied", async () => {
    const modal = createAgentApprovalModal(document, { appName: "0SFS" });
    const handle = modal.prompt({
      clientId: "client-0sfs",
      label: "0sfs-cli (macbook)",
      address: null,
      priorDenials: 0,
      canBlock: false,
    });
    const overlay = document.querySelector<HTMLElement>(".foss-earth-agent-modal");
    expect(overlay?.textContent).toContain("this 0SFS tab");
    handle.cancel();
    expect(await handle.promise).toBe("deny");
    modal.destroy();
  });
});
