/**
 * The Share tab (docs/docs/proposals/live-sharing.html). Hosting: start and stop, the link to send,
 * whether API keys go along, and where the link points. Following: what is happening, and Leave.
 */
import { checkChoice, createChoiceGroup, createHelpTooltip, createIconButton } from "@g-ai/3d-ui/browser";
import type { ShareController, ShareState } from "./controller";
import { isLocalAddress, normalizeAppAddress } from "./link";
import "./share.css";

export interface SharePanel {
  render(): void;
  destroy(): void;
}

const KEYS_NAME = "foss-earth-share-keys";

function paragraph(document: Document, text: string, className = "foss-earth-choices__note"): HTMLParagraphElement {
  const element = document.createElement("p");
  element.className = className;
  element.textContent = text;
  return element;
}

function help(document: Document, label: string, ...lines: string[]) {
  const content = document.createElement("div");
  content.append(...lines.map(line => paragraph(document, line, "")));
  return createHelpTooltip({ label, content });
}

function actionButton(document: Document, text: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "foss-earth-parameter__action";
  button.textContent = text;
  return button;
}

/** What the host's line says. */
export function hostLine(state: ShareState): string {
  if (state.starting) return "Starting…";
  const status = state.host;
  if (!status) return state.error ?? "Show what you see here to someone far away, live.";
  if (status.conflict) return "Another page is sharing with this link too. Stop one of them.";
  if (status.connection === "waiting") return `Reconnecting. ${status.problem ?? ""}`.trim();
  if (status.connection !== "open") return "Connecting…";
  if (status.others === 0) return "Sharing. Nobody is watching yet.";
  return status.others === 1 ? "Sharing with 1 person." : `Sharing with ${status.others} people.`;
}

/** What the guest's line says. */
export function guestLine(state: ShareState): string {
  if (state.starting) return "Joining…";
  const status = state.guest;
  if (!status) return state.error ?? (state.invite ? "You left the share. Your own settings and tabs are back." : "");
  if (status.incompatible) return "The sharer's app is a different version. Ask them to update, then reload.";
  if (status.host === "ended") return "The sharer stopped sharing. This stays as they left it.";
  if (status.connection === "waiting") {
    if (status.host === "unknown" && status.problem === "Waiting for the sharer.") return status.problem;
    return `Reconnecting. ${status.problem ?? ""}`.trim();
  }
  if (status.connection !== "open") return "Connecting…";
  if (status.host === "unknown") return "Waiting for the sharer.";
  return status.otherBuild ? "Following the sharer. Their app is a different version, so some things may differ." : "Following the sharer.";
}

export function createSharePanel(document: Document, element: HTMLElement, controller: ShareController): SharePanel {
  element.replaceChildren();
  element.classList.add("foss-earth-share");
  const disposers: (() => void)[] = [];
  const on = <K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, listener: (event: HTMLElementEventMap[K]) => void): void => {
    target.addEventListener(type, listener);
    disposers.push(() => target.removeEventListener(type, listener));
  };

  // Following: "[Leave] Following the sharer. [?]"
  const guest = document.createElement("div");
  guest.className = "foss-earth-choices foss-earth-share__row";
  const leave = actionButton(document, "Leave");
  const guestStatus = paragraph(document, "", "foss-earth-choices__note foss-earth-share__status");
  guestStatus.setAttribute("role", "status");
  const guestHelp = help(document, "Explain following a share",
    "Someone is sharing their screen with you. Everything moves by itself: you don't need to touch anything.",
    "Your settings and tabs follow theirs only while you follow. Leave gives yours back.");
  guest.append(leave, guestStatus, guestHelp.element);

  // Hosting: "[Start sharing] Sharing with 1 person. [?]"
  const host = document.createElement("div");
  host.className = "foss-earth-share__host";
  const top = document.createElement("div");
  top.className = "foss-earth-choices foss-earth-share__row";
  const start = actionButton(document, "Start sharing");
  const hostStatus = paragraph(document, "", "foss-earth-choices__note foss-earth-share__status");
  hostStatus.setAttribute("role", "status");
  const hostHelp = help(document, "Explain sharing",
    "Whoever opens the link sees what you see, as it happens: the globe, 360° photographs, scenes, open tabs and settings. Their device draws it, so it stays sharp.",
    "They follow and can't change anything of yours. What they follow is theirs only while they follow.",
    "The link is the only way in: what is shared is encrypted end to end with a key in the link and sent directly between browsers. Send it only to the people you want to watch.");
  top.append(start, hostStatus, hostHelp.element);

  // "[https://…#sharekey=…] [⧉]"
  const linkRow = document.createElement("div");
  linkRow.className = "foss-earth-choices foss-earth-share__row";
  const link = document.createElement("input");
  link.type = "text";
  link.readOnly = true;
  link.className = "foss-earth-parameter__field foss-earth-share__link";
  link.setAttribute("aria-label", "Link to watch");
  const copy = createIconButton(document, { icon: "copy", label: "Copy the link" });
  linkRow.append(link, copy);
  const where = paragraph(document, "");

  const keys = createChoiceGroup(KEYS_NAME, "API keys", [{ id: "share", label: "Share" }, { id: "keep", label: "Keep" }], document, {
    help: "Share: the people watching use your API keys while they watch, so they see the same map, such as Google's 3D tiles. Their device does not keep them. Keep: they use their own, and may see a different map.",
    helpLabel: "Explain sharing API keys",
  });

  // Connection: where the link points, and an optional WebSocket relay if a firewall blocks WebRTC.
  const connection = document.createElement("details");
  connection.className = "foss-earth-share__connection";
  const summary = document.createElement("summary");
  summary.textContent = "Connection";
  const field = (label: string, placeholder: string, explain: string) => {
    const row = document.createElement("label");
    row.className = "foss-earth-choices foss-earth-share__field";
    const name = document.createElement("span");
    name.className = "foss-earth-choices__heading";
    name.textContent = label;
    const input = document.createElement("input");
    input.type = "url";
    input.className = "foss-earth-parameter__field";
    input.placeholder = placeholder;
    input.spellcheck = false;
    input.autocomplete = "off";
    const tip = help(document, `Explain ${label.toLowerCase()}`, explain);
    row.append(name, input, tip.element);
    disposers.push(() => tip.destroy());
    return { row, input };
  };
  const address = field("Address", "This page's address",
    "The address the people watching open. Leave it empty to use this page's. When this page is on your own computer, open the published site or put a public address here (such as https://foss-earth.github.io/app/).");
  const relay = field("Relay", "Direct (peer-to-peer)",
    "Optional WebSocket relay for encrypted share messages. Leave it empty to connect directly peer-to-peer (works on GitHub Pages with no server). Set a relay only if a firewall blocks direct connections.");
  const fresh = actionButton(document, "New link");
  const freshRow = document.createElement("div");
  freshRow.className = "foss-earth-choices foss-earth-share__row";
  const freshNote = paragraph(document, "The current link stops working.");
  freshRow.append(fresh, freshNote);
  connection.append(summary, address.row, relay.row, freshRow);
  host.append(top, linkRow, where, keys, connection);
  element.append(guest, host);

  disposers.push(() => { guestHelp.destroy(); hostHelp.destroy(); });

  on(start, "click", () => {
    const { role, starting } = controller.state();
    if (role === "host" || starting) controller.stop();
    else void controller.host();
  });
  on(leave, "click", () => {
    const state = controller.state();
    if (state.role === "guest") controller.leave();
    else if (state.invite) void controller.join(state.invite);
  });
  on(copy, "click", () => {
    const text = controller.link();
    if (!text) return;
    const clipboard = document.defaultView?.navigator.clipboard;
    const done = (): void => { where.textContent = "Copied. Send it to the people you want to watch."; };
    if (clipboard) void clipboard.writeText(text).then(done, () => { link.select(); });
    else link.select();
  });
  on(link, "focus", () => link.select());
  on(keys, "change", event => {
    const target = event.target as HTMLInputElement;
    if (target.name === KEYS_NAME) controller.setPreferences({ keys: target.value === "share" });
  });
  const commitAddress = (): void => {
    const text = address.input.value.trim();
    const normal = text ? normalizeAppAddress(text) : "";
    address.input.setCustomValidity(normal === null ? "Enter a web address, such as https://example.com/app/" : "");
    if (normal === null) { address.input.reportValidity(); return; }
    controller.setPreferences({ address: normal });
  };
  on(address.input, "change", commitAddress);
  on(relay.input, "change", () => controller.setPreferences({ relay: relay.input.value.trim() }));
  on(fresh, "click", () => { void controller.newLink(); });

  const render = (): void => {
    const state = controller.state();
    const preferences = controller.preferences();
    const following = state.role === "guest" || (state.role === "idle" && state.invite !== null && !state.starting) || (state.starting && state.invite !== null && state.role !== "host");
    guest.hidden = !following;
    host.hidden = following;
    leave.textContent = state.role === "guest" ? "Leave" : "Rejoin";
    leave.disabled = state.starting;
    guestStatus.textContent = guestLine(state);

    const hosting = state.role === "host";
    start.textContent = hosting ? "Stop sharing" : state.starting ? "Cancel" : "Start sharing";
    hostStatus.textContent = hostLine(state);
    const text = controller.link();
    linkRow.hidden = text === null;
    if (text !== null && link.value !== text) link.value = text;
    const local = isLocalAddress(controller.appAddress());
    where.hidden = text === null;
    if (text !== null && !where.textContent?.startsWith("Copied")) {
      where.textContent = local
        ? "This address only opens on this computer or network. To share with someone far away, open the published site or set a public address under Connection."
        : "Send this link to the people you want to watch.";
    }
    checkChoice(keys, KEYS_NAME, preferences.keys ? "share" : "keep");
    if (document.activeElement !== address.input) address.input.value = preferences.address;
    if (document.activeElement !== relay.input) relay.input.value = preferences.relay;
    fresh.disabled = state.starting || preferences.key === null;
  };
  const off = controller.subscribe(render);
  render();
  return {
    render,
    destroy() {
      off();
      for (const dispose of disposers.splice(0)) dispose();
    },
  };
}
