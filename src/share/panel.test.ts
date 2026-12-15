// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteAgentController, RemoteAgentState } from "../agent/remoteHost";
import type { ShareController, SharePreferences, ShareState } from "./controller";
import { agentLine, createSharePanel } from "./panel";

afterEach(() => {
  document.body.innerHTML = "";
});

function fakeShareController(): ShareController {
  const listeners = new Set<() => void>();
  const state: ShareState = {
    role: "idle",
    starting: false,
    host: null,
    guest: null,
    error: null,
    invite: null,
    warning: null,
  };
  const prefs: SharePreferences = {
    key: null,
    keys: false,
    address: "",
    relay: "",
  };
  return {
    state: () => state,
    preferences: () => prefs,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    host: async () => {},
    stop: () => {},
    join: async () => {},
    leave: () => {},
    newLink: async () => {},
    link: () => null,
    appAddress: () => "https://foss-earth.github.io/app/",
    setPreferences: () => {},
    dispose: () => {},
  } as unknown as ShareController;
}

function fakeAgentController(): RemoteAgentController & { setState(patch: Partial<RemoteAgentState>): void } {
  const listeners = new Set<() => void>();
  let state: RemoteAgentState = {
    enabled: false,
    connection: "off",
    pairingCode: null,
    problem: null,
    connectedAgents: [],
    pendingCount: 0,
    blockedCount: 0,
  };
  const emit = () => { for (const fn of [...listeners]) fn(); };
  return {
    state: () => state,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    setState(patch) { state = { ...state, ...patch }; emit(); },
    enable: vi.fn(async () => {
      state = { ...state, enabled: true, connection: "open", pairingCode: "ABCDE-23456-789AB-CDEFG" };
      emit();
    }),
    disable: vi.fn(() => {
      state = { ...state, enabled: false, connection: "off", pairingCode: null, connectedAgents: [] };
      emit();
    }),
    newCode: vi.fn(async () => {
      state = { ...state, pairingCode: "ZZZZZ-23456-789AB-CDEFG" };
      emit();
    }),
    disconnectAll: vi.fn(() => {
      state = { ...state, connectedAgents: [] };
      emit();
    }),
    clearBlocked: vi.fn(() => {
      state = { ...state, blockedCount: 0 };
      emit();
    }),
    setRelay: vi.fn(),
    dispose: vi.fn(),
  };
}

describe("createSharePanel agent control UI", () => {
  it("renders Agent control Off by default, toggles Visible to show pairing code, and wires actions", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const share = fakeShareController();
    const agent = fakeAgentController();
    const panel = createSharePanel(document, container, share, agent);

    const status = container.querySelectorAll<HTMLElement>(".foss-earth-share__status")[2]!;
    const codeInput = container.querySelector<HTMLInputElement>("input[aria-label='Agent pairing code']")!;
    const codeRow = codeInput.parentElement!;
    expect(status.textContent).toBe("Hidden. Agents cannot see or control this tab.");
    expect(codeRow.hidden).toBe(true);

    // Toggle Visible.
    const visibleRadio = container.querySelector<HTMLInputElement>("input[name='foss-earth-share-agent-visibility'][value='visible']")!;
    visibleRadio.checked = true;
    visibleRadio.dispatchEvent(new Event("change", { bubbles: true }));
    expect(agent.enable).toHaveBeenCalledTimes(1);
    expect(codeRow.hidden).toBe(false);
    expect(codeInput.value).toBe("ABCDE-23456-789AB-CDEFG");
    expect(status.textContent).toBe("Visible. Give this pairing code to an agent.");

    // Connected agent + blocked client reveal Disconnect & Clear blocked buttons.
    agent.setState({
      connectedAgents: [{ peerKey: "p1", clientId: "c1", label: "My CLI", address: "1.2.3.4" }],
      blockedCount: 2,
    });
    expect(status.textContent).toBe("Connected to My CLI.");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    const disconnectBtn = buttons.find(b => b.textContent === "Disconnect")!;
    const clearBlockedBtn = buttons.find(b => b.textContent === "Clear blocked")!;
    const newCodeBtn = buttons.find(b => b.textContent === "New code")!;
    expect(disconnectBtn.hidden).toBe(false);
    expect(clearBlockedBtn.hidden).toBe(false);

    newCodeBtn.click();
    expect(agent.newCode).toHaveBeenCalledTimes(1);
    expect(codeInput.value).toBe("ZZZZZ-23456-789AB-CDEFG");

    disconnectBtn.click();
    expect(agent.disconnectAll).toHaveBeenCalledTimes(1);
    clearBlockedBtn.click();
    expect(agent.clearBlocked).toHaveBeenCalledTimes(1);

    // Toggle back Off.
    const offRadio = container.querySelector<HTMLInputElement>("input[name='foss-earth-share-agent-visibility'][value='off']")!;
    offRadio.checked = true;
    offRadio.dispatchEvent(new Event("change", { bubbles: true }));
    expect(agent.disable).toHaveBeenCalledTimes(1);
    expect(codeRow.hidden).toBe(true);

    expect(agentLine({
      enabled: true,
      connection: "open",
      pairingCode: "X",
      problem: null,
      connectedAgents: [],
      pendingCount: 1,
      blockedCount: 0,
    })).toBe("Approval requested. Check the popup.");

    panel.destroy();
  });

  it("supports agent-only mode without live sharing while keeping Relay under Connection", () => {
    const container = document.createElement("div");
    document.body.append(container);
    const agent = fakeAgentController();
    let savedRelay = "wss://relay.example.org/__foss-earth/share";
    const panel = createSharePanel(document, container, null, agent, {
      relay: {
        get: () => savedRelay,
        set: next => { savedRelay = next; },
      },
    });

    expect(container.classList.contains("foss-earth-share--agent-only")).toBe(true);
    expect(container.querySelector(".foss-earth-share__host")).toBeNull();
    const relayInput = container.querySelector<HTMLInputElement>("input[type='url']")!;
    expect(relayInput.value).toBe("wss://relay.example.org/__foss-earth/share");

    relayInput.value = "wss://custom.example.org/__foss-earth/share";
    relayInput.dispatchEvent(new Event("change", { bubbles: true }));
    expect(savedRelay).toBe("wss://custom.example.org/__foss-earth/share");
    expect(agent.setRelay).toHaveBeenCalledWith("wss://custom.example.org/__foss-earth/share");

    const visibleRadio = container.querySelector<HTMLInputElement>("input[name='foss-earth-share-agent-visibility'][value='visible']")!;
    visibleRadio.checked = true;
    visibleRadio.dispatchEvent(new Event("change", { bubbles: true }));
    expect(agent.enable).toHaveBeenCalledTimes(1);

    panel.destroy();
  });
});
