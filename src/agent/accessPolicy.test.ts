// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AGENT_BLOCKED_STORAGE_KEY, createAgentAccessPolicy } from "./accessPolicy";

function memoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    dump: () => Object.fromEntries(store.entries()),
  };
}

describe("createAgentAccessPolicy", () => {
  it("prompts without Block on first request, enables Block after a denial for same client or IP, and blocks silently", () => {
    const storage = memoryStorage();
    const policy = createAgentAccessPolicy({ storage });

    const first = { clientId: "agent-alpha-01", label: "CLI A", address: "203.0.113.10" };
    expect(policy.evaluate(first)).toEqual({ decision: "prompt", priorDenials: 0, canBlock: false });

    policy.deny(first);

    // Same clientId from a new IP sees priorDenials = 1 and canBlock = true.
    expect(policy.evaluate({ clientId: "agent-alpha-01", label: "CLI A", address: "198.51.100.4" }))
      .toEqual({ decision: "prompt", priorDenials: 1, canBlock: true });

    // Different clientId from the SAME IP also sees priorDenials = 1 and canBlock = true.
    expect(policy.evaluate({ clientId: "agent-beta-02", label: "CLI B", address: "203.0.113.10" }))
      .toEqual({ decision: "prompt", priorDenials: 1, canBlock: true });

    // Unrelated client + unrelated IP still cannot be blocked on first attempt.
    expect(policy.evaluate({ clientId: "agent-gamma-03", label: "CLI C", address: "198.51.100.99" }))
      .toEqual({ decision: "prompt", priorDenials: 0, canBlock: false });

    // Blocking persists both clientId and IP as one blocked client entry.
    policy.block(first);
    expect(policy.blockedCount()).toBe(1);
    expect(policy.evaluate(first)).toEqual({ decision: "blocked" });
    expect(policy.evaluate({ clientId: "agent-other-09", label: "Other", address: "203.0.113.10" }))
      .toEqual({ decision: "blocked" });
    expect(policy.evaluate({ clientId: "agent-alpha-01", label: "CLI A", address: null }))
      .toEqual({ decision: "blocked" });

    // A fresh policy instance loads the persisted blocklist from storage.
    expect(storage.getItem(AGENT_BLOCKED_STORAGE_KEY)).toBeTruthy();
    const reloaded = createAgentAccessPolicy({ storage });
    expect(reloaded.blockedCount()).toBe(1);
    expect(reloaded.evaluate({ clientId: "agent-other-09", label: "Other", address: "203.0.113.10" }))
      .toEqual({ decision: "blocked" });

    // Clearing blocked removes persisted entries and restores normal prompting.
    reloaded.clearBlocked();
    expect(reloaded.blockedCount()).toBe(0);
    expect(storage.getItem(AGENT_BLOCKED_STORAGE_KEY)).toBeNull();
    expect(reloaded.evaluate(first)).toEqual({ decision: "prompt", priorDenials: 0, canBlock: false });
  });

  it("tracks session approvals and revokes them without losing blocks", () => {
    const storage = memoryStorage();
    const policy = createAgentAccessPolicy({ storage });
    const good = { clientId: "agent-good-01", label: "Good", address: "192.0.2.5" };
    const bad = { clientId: "agent-bad-01", label: "Bad", address: "192.0.2.9" };

    policy.approve(good);
    policy.block(bad);
    expect(policy.evaluate(good)).toEqual({ decision: "approved" });
    expect(policy.evaluate(bad)).toEqual({ decision: "blocked" });

    policy.revokeAll();
    expect(policy.evaluate(good)).toEqual({ decision: "prompt", priorDenials: 0, canBlock: false });
    expect(policy.evaluate(bad)).toEqual({ decision: "blocked" });
  });
});
