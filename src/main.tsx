import { mountGlobeApp } from "./app/mountGlobeApp";
import { startupFailure } from "./app/startupFailure";
import { GMOC_TAB_ID } from "./gmoc";
import { isBrowserRecoveryPage, markBrowserAppReady, reportBrowserAppFailure } from "@g-ai/tabs-ui/browser";

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error('Expected to find a root element with id "root".');
}

const params = new URLSearchParams(window.location.search);
const launchOcean = params.get("launch") === "gmoc";
// A direct launch gets its own layout for this visit. Preserve the visitor's
// regular workspace, including the choice to leave the GMOC tab closed.
if (!isBrowserRecoveryPage(document)) void mountGlobeApp(rootElement, launchOcean ? {
  storage: null,
  defaultWorkspace: {
    secondary: { tabs: [GMOC_TAB_ID], activeTab: GMOC_TAB_ID, collapsed: window.innerWidth < 720 },
  },
} : {}).then((globeApp) => {
  markBrowserAppReady(document);
  if (params.get("bench") === "1") {
    window.__fossEarthBench = globeApp;
  }
}).catch((error: unknown) => {
  const reason = startupFailure(error);
  console.error(`Earth application startup failed: ${reason}`);
  const message = document.createElement("div");
  message.className = "boot-error";
  message.textContent = `Earth application startup failed: ${reason}`;
  rootElement.replaceChildren(message);
  reportBrowserAppFailure(document, reason);
});
