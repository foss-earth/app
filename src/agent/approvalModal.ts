/**
 * Accessible popup dialog asking the user to Approve, Deny, or (after a prior denial from the
 * same client or address) Block an incoming remote agent control request.
 *
 * Uses the shared `.modal-overlay` / `.modal-card` classes so it inherits dark/light themes and
 * renders inside VR headsets via `sceneHost.ts`.
 */

export type ApprovalOutcome = "approve" | "deny" | "block";

export interface ApprovalPromptRequest {
  readonly clientId: string;
  readonly label: string;
  readonly address: string | null;
  readonly priorDenials: number;
  readonly canBlock: boolean;
}

export interface AgentApprovalModal {
  /** Shows the dialog and resolves with the user's choice. Calling `cancel()` resolves as "deny". */
  prompt(request: ApprovalPromptRequest): { promise: Promise<ApprovalOutcome>; cancel(): void };
  destroy(): void;
}

let modalCounter = 0;

function shortClientId(clientId: string): string {
  return clientId.length > 16 ? `${clientId.slice(0, 8)}…${clientId.slice(-4)}` : clientId;
}

export interface AgentApprovalModalOptions {
  container?: HTMLElement;
  /** Visible app name shown in the confirmation prompt (defaults to "FOSS Earth"). */
  appName?: string;
}

export function createAgentApprovalModal(
  document: Document,
  containerOrOptions?: HTMLElement | AgentApprovalModalOptions,
): AgentApprovalModal {
  const options = containerOrOptions && "nodeType" in containerOrOptions
    ? { container: containerOrOptions }
    : (containerOrOptions ?? {});
  const host = options.container ?? document.body;
  const appName = options.appName?.trim() || "FOSS Earth";
  const instanceId = ++modalCounter;
  const titleId = `fossEarthAgentModalTitle-${instanceId}`;
  const bodyId = `fossEarthAgentModalBody-${instanceId}`;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay foss-earth-agent-modal";
  overlay.hidden = true;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", titleId);
  overlay.setAttribute("aria-describedby", bodyId);

  const card = document.createElement("div");
  card.className = "modal-card foss-earth-agent-modal__card";

  const title = document.createElement("h2");
  title.id = titleId;
  title.className = "modal-title";
  title.textContent = "Allow remote agent control?";

  const summary = document.createElement("p");
  summary.id = bodyId;
  summary.className = "foss-earth-agent-modal__summary";
  summary.textContent = `An agent is requesting to inspect and control this ${appName} tab.`;

  const details = document.createElement("dl");
  details.className = "foss-earth-agent-modal__details";

  const makeRow = (labelText: string) => {
    const dt = document.createElement("dt");
    dt.textContent = labelText;
    const dd = document.createElement("dd");
    details.append(dt, dd);
    return { dt, dd };
  };

  const agentRow = makeRow("Agent");
  const addressRow = makeRow("Address");
  const historyRow = makeRow("History");

  const actions = document.createElement("div");
  actions.className = "foss-earth-agent-modal__actions";

  const approveBtn = document.createElement("button");
  approveBtn.type = "button";
  approveBtn.className = "modal-dismiss foss-earth-agent-modal__approve";
  approveBtn.textContent = "Approve";

  const denyBtn = document.createElement("button");
  denyBtn.type = "button";
  denyBtn.className = "modal-dismiss foss-earth-agent-modal__deny";
  denyBtn.textContent = "Deny";

  const blockBtn = document.createElement("button");
  blockBtn.type = "button";
  blockBtn.className = "modal-dismiss foss-earth-agent-modal__block";
  blockBtn.textContent = "Block";
  blockBtn.hidden = true;

  actions.append(approveBtn, denyBtn, blockBtn);
  card.append(title, summary, details, actions);
  overlay.append(card);
  host.append(overlay);

  let activeResolve: ((outcome: ApprovalOutcome) => void) | null = null;
  let previousFocus: HTMLElement | null = null;
  let destroyed = false;

  const finish = (outcome: ApprovalOutcome): void => {
    if (!activeResolve) return;
    const resolve = activeResolve;
    activeResolve = null;
    overlay.hidden = true;
    const restore = previousFocus;
    previousFocus = null;
    if (restore && restore.isConnected && typeof restore.focus === "function") {
      try { restore.focus(); } catch { /* ignore */ }
    }
    resolve(outcome);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!activeResolve) return;
    if (event.key === "Escape") {
      event.preventDefault();
      finish("deny");
    }
  };
  // A click that brings a window back to the front can land on the backdrop.
  // Require an explicit decision, and keep the prompt inside the fullscreen tree.
  const placePrompt = (): void => {
    const parent = document.fullscreenElement ?? host;
    if (overlay.parentElement !== parent) parent.append(overlay);
  };
  const showPending = (): void => {
    if (overlay.hidden || document.visibilityState === "hidden") return;
    placePrompt();
    if (!overlay.contains(document.activeElement)) {
      try { denyBtn.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  };
  const onApprove = (): void => finish("approve");
  const onDeny = (): void => finish("deny");
  const onBlock = (): void => finish("block");

  approveBtn.addEventListener("click", onApprove);
  denyBtn.addEventListener("click", onDeny);
  blockBtn.addEventListener("click", onBlock);
  document.addEventListener("fullscreenchange", showPending);
  document.addEventListener("visibilitychange", showPending);
  document.addEventListener("keydown", onKeyDown);

  return {
    prompt(request) {
      if (destroyed) {
        return { promise: Promise.resolve("deny"), cancel() {} };
      }
      if (activeResolve) finish("deny");

      agentRow.dd.textContent = `${request.label} (${shortClientId(request.clientId)})`;
      addressRow.dd.textContent = request.address ?? "Peer-to-peer (address hidden by browser)";
      const showBlock = request.canBlock;
      historyRow.dt.hidden = !showBlock;
      historyRow.dd.hidden = !showBlock;
      if (showBlock) {
        historyRow.dd.textContent = request.priorDenials === 1
          ? "Previously denied once. You can block future requests from this client or address."
          : `Previously denied ${request.priorDenials} times. You can block future requests from this client or address.`;
      }
      blockBtn.hidden = !showBlock;

      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      overlay.hidden = false;
      showPending();

      let settled = false;
      const promise = new Promise<ApprovalOutcome>(resolve => {
        activeResolve = outcome => {
          if (settled) return;
          settled = true;
          resolve(outcome);
        };
      });
      return {
        promise,
        cancel() {
          if (!settled) finish("deny");
        },
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      finish("deny");
      approveBtn.removeEventListener("click", onApprove);
      denyBtn.removeEventListener("click", onDeny);
      blockBtn.removeEventListener("click", onBlock);
      document.removeEventListener("fullscreenchange", showPending);
      document.removeEventListener("visibilitychange", showPending);
      document.removeEventListener("keydown", onKeyDown);
      overlay.remove();
    },
  };
}
