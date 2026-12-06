/**
 * Access policy for remote agent control: approve, deny, and repeat-deny blocking.
 *
 * - Approvals live for the active visibility session only (revoked when turning visibility off,
 *   disconnecting, or rotating the pairing code).
 * - Denials are tracked per clientId AND per observed remote address (IP), so if either the same
 *   client or the same address requests control again after being denied once, the approval dialog
 *   offers a Block button.
 * - Blocks persist in storage (when provided) and silently drop subsequent requests from that
 *   clientId or address with no popup, preventing abuse and prompt flooding.
 */

export const AGENT_BLOCKED_STORAGE_KEY = "foss-earth.agent.blocked";

export interface AgentClientIdentity {
  readonly clientId: string;
  readonly label: string;
  /** Remote IP/address from WebRTC ICE stats when available, otherwise null. */
  readonly address: string | null;
}

export interface BlockedAgentEntry {
  readonly clientId: string | null;
  readonly address: string | null;
  readonly label: string;
  readonly blockedAt: number;
}

export interface ApprovedAgentEntry {
  readonly clientId: string;
  readonly label: string;
  readonly address: string | null;
  readonly approvedAt: number;
}

export type AccessEvaluation =
  | { decision: "approved" }
  | { decision: "blocked" }
  | { decision: "prompt"; priorDenials: number; canBlock: boolean };

export interface AgentAccessPolicy {
  evaluate(identity: AgentClientIdentity): AccessEvaluation;
  approve(identity: AgentClientIdentity): void;
  deny(identity: AgentClientIdentity): number;
  block(identity: AgentClientIdentity): void;
  revokeAll(): void;
  clearBlocked(): void;
  approvedClients(): readonly ApprovedAgentEntry[];
  blockedEntries(): readonly BlockedAgentEntry[];
  blockedCount(): number;
}

function normalizeAddress(address: string | null | undefined): string | null {
  if (typeof address !== "string") return null;
  const trimmed = address.trim().toLowerCase();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : null;
}

function readBlocked(storage: Pick<Storage, "getItem"> | null | undefined): BlockedAgentEntry[] {
  if (!storage) return [];
  try {
    const raw: unknown = JSON.parse(storage.getItem(AGENT_BLOCKED_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const entries: BlockedAgentEntry[] = [];
    for (const item of raw.slice(0, 100)) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const clientId = typeof record.clientId === "string" && record.clientId.trim() ? record.clientId.trim() : null;
      const address = normalizeAddress(typeof record.address === "string" ? record.address : null);
      if (!clientId && !address) continue;
      entries.push({
        clientId,
        address,
        label: typeof record.label === "string" && record.label.trim() ? record.label.trim().slice(0, 80) : "Remote agent",
        blockedAt: typeof record.blockedAt === "number" && Number.isFinite(record.blockedAt) ? record.blockedAt : 0,
      });
    }
    return entries;
  } catch {
    return [];
  }
}

export function createAgentAccessPolicy(options: {
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  now?: () => number;
} = {}): AgentAccessPolicy {
  const storage = options.storage ?? null;
  const now = options.now ?? (() => Date.now());
  const approved = new Map<string, ApprovedAgentEntry>();
  const deniedByClient = new Map<string, number>();
  const deniedByAddress = new Map<string, number>();
  let blocked: BlockedAgentEntry[] = readBlocked(storage);

  const persistBlocked = (): void => {
    if (!storage) return;
    try {
      if (blocked.length === 0) storage.removeItem(AGENT_BLOCKED_STORAGE_KEY);
      else storage.setItem(AGENT_BLOCKED_STORAGE_KEY, JSON.stringify(blocked));
    } catch { /* Best effort persistence. */ }
  };

  const isBlocked = (clientId: string, address: string | null): boolean =>
    blocked.some(entry =>
      (entry.clientId !== null && entry.clientId === clientId)
      || (address !== null && entry.address !== null && entry.address === address));

  return {
    evaluate(identity) {
      const address = normalizeAddress(identity.address);
      if (isBlocked(identity.clientId, address)) return { decision: "blocked" };
      if (approved.has(identity.clientId)) return { decision: "approved" };
      const clientDenials = deniedByClient.get(identity.clientId) ?? 0;
      const addressDenials = address ? (deniedByAddress.get(address) ?? 0) : 0;
      const priorDenials = Math.max(clientDenials, addressDenials);
      return { decision: "prompt", priorDenials, canBlock: priorDenials > 0 };
    },
    approve(identity) {
      const address = normalizeAddress(identity.address);
      approved.set(identity.clientId, {
        clientId: identity.clientId,
        label: identity.label,
        address,
        approvedAt: now(),
      });
    },
    deny(identity) {
      const address = normalizeAddress(identity.address);
      const nextClient = (deniedByClient.get(identity.clientId) ?? 0) + 1;
      deniedByClient.set(identity.clientId, nextClient);
      let nextAddress = 0;
      if (address) {
        nextAddress = (deniedByAddress.get(address) ?? 0) + 1;
        deniedByAddress.set(address, nextAddress);
      }
      return Math.max(nextClient, nextAddress);
    },
    block(identity) {
      const address = normalizeAddress(identity.address);
      approved.delete(identity.clientId);
      if (!isBlocked(identity.clientId, address)) {
        blocked = [
          ...blocked.slice(-99),
          { clientId: identity.clientId, address, label: identity.label, blockedAt: now() },
        ];
        persistBlocked();
      }
    },
    revokeAll() {
      approved.clear();
    },
    clearBlocked() {
      blocked = [];
      deniedByClient.clear();
      deniedByAddress.clear();
      persistBlocked();
    },
    approvedClients: () => [...approved.values()],
    blockedEntries: () => [...blocked],
    blockedCount: () => blocked.length,
  };
}
