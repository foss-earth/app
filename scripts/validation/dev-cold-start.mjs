#!/usr/bin/env node
/**
 * Cold-start dev-server browser check for FOSS Earth.
 * Launches headless Chrome first, starts Vite with an empty optimizer cache
 * (`--force`) on an ephemeral loopback port, navigates to /app/ immediately
 * while Vite is still scanning/bundling dependencies, and asserts:
 * - the boot terminal appears promptly (no multi-second blank white screen),
 * - the boot terminal surfaces live dev-server startup status + loading bar,
 * - the app loads cleanly on the first navigation without 504 Outdated Optimize Dep
 *   responses, boot-terminal failures, or automatic Vite re-optimization reloads.
 * With --bridge=blocked, one import of the optional agent bridge must fail
 * and the page must open its Log tab with a single error.
 */
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createLogger, createServer } from 'vite';
import { openHeadlessChrome } from '@foss-earth/browser-testing/chrome';
import { agentBridgeTag } from '../../vite/agentBridge.ts';

const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAC_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const DEFAULT_TIMEOUT_MS = 45_000;
export const DEFAULT_SETTLE_MS = 2_500;
export const MAX_BOOT_VISIBLE_MS = 1_000;

function utcStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function parseOptions(argv, env = process.env, exists = existsSync) {
  const values = new Map();
  const names = new Set(['binary', 'output', 'timeout', 'settle', 'bridge']);
  for (const arg of argv) {
    const match = /^--([^=]+)=(.+)$/.exec(arg);
    if (!match || !names.has(match[1])) throw new Error(`Unknown or malformed option: ${arg}`);
    if (values.has(match[1])) throw new Error(`Repeated option: --${match[1]}`);
    values.set(match[1], match[2]);
  }
  const binary = values.get('binary') ?? env.CHROME_BINARY ?? env.CHROME_BIN ?? (process.platform === 'darwin' && exists(MAC_CHROME) ? MAC_CHROME : '');
  if (!binary) throw new Error('No Chrome binary found; pass --binary=<path> or set CHROME_BINARY.');
  if (values.has('bridge') && values.get('bridge') !== 'blocked') throw new Error('Expected --bridge=blocked.');
  const output = path.resolve(APP_ROOT, values.get('output') ?? path.join('build', 'cold-start', utcStamp()));
  const buildRoot = path.join(APP_ROOT, 'build') + path.sep;
  if (!output.startsWith(buildRoot)) throw new Error('Output directory must stay under app/build/.');
  const parseMs = (name, fallback) => {
    const raw = values.get(name);
    if (raw === undefined) return fallback;
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Invalid --${name} milliseconds: ${raw}`);
    return ms;
  };
  return {
    binary,
    output,
    blockBridge: values.has('bridge'),
    timeoutMs: parseMs('timeout', DEFAULT_TIMEOUT_MS),
    settleMs: parseMs('settle', DEFAULT_SETTLE_MS),
  };
}

/** Pure acceptance check over the observed cold-start telemetry. */
export function assertColdStartClean(observed) {
  const problems = [];
  if (!observed?.ready) problems.push('App did not reach ready state (first frame drawn, globe and overlay visible).');
  if (observed?.navigations !== 1) problems.push(`Expected 1 navigation on cold start, observed ${observed?.navigations ?? 0}.`);
  if ((observed?.http504s?.length ?? 0) > 0) problems.push(`Observed ${observed.http504s.length} HTTP 504 Outdated Optimize Dep response(s).`);
  if ((observed?.httpErrors?.length ?? 0) > 0) problems.push(`Observed ${observed.httpErrors.length} dev-server HTTP >= 400 error(s).`);
  if ((observed?.bootFailures?.length ?? 0) > 0) problems.push(`Boot terminal entered failed state: ${observed.bootFailures[0]}`);
  if (observed?.bootError) problems.push(`Application rendered .boot-error: ${observed.bootError}`);
  if ((observed?.viteReoptimizations?.length ?? 0) > 0) problems.push(`Vite re-optimized dependencies mid-load (${observed.viteReoptimizations.length} time(s)): ${observed.viteReoptimizations.join(' | ')}`);
  if ((observed?.vitePreTransformErrors?.length ?? 0) > 0) problems.push(`Vite logged ${observed.vitePreTransformErrors.length} missing optimized dep pre-transform error(s).`);
  if ((observed?.pageExceptions?.length ?? 0) > 0) problems.push(`Observed ${observed.pageExceptions.length} uncaught page exception(s): ${observed.pageExceptions[0]}`);
  if (observed?.blockBridge) {
    if (observed.scriptErrors?.length !== 1 || !observed.scriptErrors[0].includes('agentBridgeClient.ts')) {
      problems.push('Expected only the agent bridge script to fail.');
    }
    if (observed.visibleBridgeErrors !== 1) problems.push('Expected one visible agent bridge error in the Log tab after startup.');
  } else if (observed?.scriptErrors?.length) {
    problems.push(`Unexpected script failure: ${observed.scriptErrors[0]}`);
  }
  if (observed?.requireDevStatus && !observed?.devStartupObserved) {
    problems.push('Boot terminal did not display dev-server startup status and active loading bar while Vite optimized dependencies.');
  }
  const maxBootVisibleMs = observed?.maxBootVisibleMs ?? MAX_BOOT_VISIBLE_MS;
  if (typeof observed?.bootVisibleMs === 'number' && observed.bootVisibleMs > maxBootVisibleMs) {
    problems.push(`Boot terminal took ${observed.bootVisibleMs} ms to appear (expected <= ${maxBootVisibleMs} ms; HTML TTFB ${observed?.htmlTtfbMs ?? 'unknown'} ms).`);
  }
  if (problems.length > 0) throw new Error(`Cold start failed:\n- ${problems.join('\n- ')}`);
}

const BOOT_OBSERVER_SCRIPT = `(() => {
  let reportedFail = false;
  let reportedVisible = false;
  let lastDevSig = "";
  const check = () => {
    const boot = document.getElementById("foss-earth-boot");
    if (!boot) return;
    if (!reportedVisible) {
      reportedVisible = true;
      const nav = performance.getEntriesByType("navigation")[0];
      const ttfbMs = nav ? Math.round(nav.responseStart - nav.requestStart) : null;
      console.info("[COLD-START-BOOT-VISIBLE]", JSON.stringify({ ttfbMs }));
    }
    if (!reportedFail && boot.hasAttribute("data-failed")) {
      reportedFail = true;
      const lines = [...boot.querySelectorAll("li")].map(li => li.textContent?.trim() ?? "");
      console.error("[COLD-START-BOOT-FAILED]", JSON.stringify(lines));
    }
    const devLine = boot.querySelector('li[data-id="dev"]')?.textContent?.trim() ?? "";
    const bar = boot.querySelector(".fe-boot__bar");
    const busy = Boolean(bar?.hasAttribute("data-busy"));
    const progress = Number(bar?.getAttribute("aria-valuenow") ?? 0);
    const note = boot.querySelector(".fe-boot__note")?.textContent?.trim() ?? "";
    if (devLine) {
      const sig = JSON.stringify({ devLine, busy, progress, note });
      if (sig !== lastDevSig) {
        lastDevSig = sig;
        console.info("[COLD-START-DEV-STATUS]", sig);
      }
    }
  };
  new MutationObserver(check).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
    attributeFilter: ["data-failed", "data-busy", "aria-valuenow"],
  });
  window.addEventListener("error", (event) => {
    if (event.target instanceof HTMLScriptElement) {
      console.error("[COLD-START-SCRIPT-ERROR]", event.target.src || event.target.type || "script");
    }
  }, true);
})();`;

export async function runColdStartCheck(options) {
  // Keep /node_modules/ in cacheDir so localSource treats optimized deps like app/node_modules/.vite.
  const cacheDir = path.join(options.output, 'node_modules', '.vite');
  const profileDir = path.join(options.output, 'profile');
  await mkdir(cacheDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const envKeys = ['FOSS_EARTH_DEV_HTTPS', 'FOSS_EARTH_DEV_QR', 'FOSS_EARTH_DEV_GKEY', 'FOSS_EARTH_AGENT_BRIDGE'];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  process.env.FOSS_EARTH_DEV_HTTPS = 'off';
  process.env.FOSS_EARTH_DEV_QR = 'off';
  process.env.FOSS_EARTH_DEV_GKEY = 'off';
  process.env.FOSS_EARTH_AGENT_BRIDGE = 'off';

  const viteReoptimizations = [];
  const vitePreTransformErrors = [];
  const viteErrors = [];
  const baseLogger = createLogger('info');
  const customLogger = {
    ...baseLogger,
    info(message) {
      if (message.includes('optimized dependencies changed') || message.includes('new dependencies optimized')) {
        viteReoptimizations.push(message.trim());
      }
    },
    warn() { /* keep output focused on cold-start signals */ },
    warnOnce() { /* keep output focused on cold-start signals */ },
    error(message) {
      const line = message.trim();
      if (line.includes('which is in the optimize deps directory')) vitePreTransformErrors.push(line);
      else viteErrors.push(line);
    },
  };

  let server = null;
  let chrome = null;
  let startedAt = Date.now();
  let navStartedAt = Date.now();
  const observed = {
    ready: false,
    readyMs: null,
    bootVisibleMs: null,
    htmlTtfbMs: null,
    navigations: 0,
    http504s: [],
    httpErrors: [],
    bootFailures: [],
    scriptErrors: [],
    blockBridge: options.blockBridge,
    bootError: null,
    pageExceptions: [],
    devStartupObserved: false,
    devStartupSnapshots: [],
    requireDevStatus: true,
    viteReoptimizations,
    vitePreTransformErrors,
    viteErrors,
    finalOptimizedDeps: [],
  };

  try {
    // Launch Chrome BEFORE Vite starts so the first navigation hits Vite right in the middle of cold-start optimization.
    chrome = await openHeadlessChrome(profileDir, options.binary, [
      '--window-size=1200,800',
      '--proxy-server=http://127.0.0.1:9',
      '--proxy-bypass-list=127.0.0.1;localhost',
    ], {
      timeouts: { startupMs: 30_000, commandMs: 15_000, closeMs: 10_000, exitMs: 5_000 },
    });

    const { targetId } = await chrome.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
    await chrome.send('Page.enable', {}, sessionId);
    await chrome.send('Network.enable', {}, sessionId);
    if (options.blockBridge) await chrome.send('Network.setBlockedURLs', { urls: ['*/dev/agentBridgeHost.ts*'] }, sessionId);
    await chrome.send('Runtime.enable', {}, sessionId);
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: BOOT_OBSERVER_SCRIPT }, sessionId);

    startedAt = Date.now();
    server = await createServer({
      configFile: path.join(APP_ROOT, 'vite.config.ts'),
      configLoader: 'native',
      root: APP_ROOT,
      cacheDir,
      customLogger,
      // Exercise the real tag without starting a relay or replacing a developer's session.
      plugins: options.blockBridge ? [{
        name: 'cold-start-bridge',
        transformIndexHtml: () => [agentBridgeTag('/app/')],
      }] : [],
      optimizeDeps: { force: true },
      server: { host: '127.0.0.1', port: 0, strictPort: false },
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Vite server did not bind to an IPv4 port.');
    const origin = `http://127.0.0.1:${address.port}`;
    const appUrl = `${origin}/app/`;

    chrome.onEvent(message => {
      if (message.sessionId !== sessionId) return;
      const { method, params } = message;
      if (method === 'Page.frameNavigated' && !params.frame.parentId && params.frame.url.startsWith(origin)) {
        observed.navigations += 1;
      } else if (method === 'Network.responseReceived') {
        const { status, statusText, url } = params.response;
        if (url.startsWith(origin) && status >= 400) {
          const entry = `${status} ${statusText} ${url.slice(origin.length)}`;
          if (status === 504) observed.http504s.push(entry);
          else observed.httpErrors.push(entry);
        }
      } else if (method === 'Runtime.consoleAPICalled') {
        const text = params.args.map(arg => arg.value ?? arg.description ?? '').join(' ');
        if (text.includes('[COLD-START-BOOT-VISIBLE]') && observed.bootVisibleMs === null) {
          observed.bootVisibleMs = Date.now() - navStartedAt;
          try {
            const payload = JSON.parse(text.replace('[COLD-START-BOOT-VISIBLE]', '').trim());
            if (typeof payload.ttfbMs === 'number') observed.htmlTtfbMs = payload.ttfbMs;
          } catch { /* ignore malformed diagnostic line */ }
        } else if (text.includes('[COLD-START-BOOT-FAILED]')) observed.bootFailures.push(text.replace('[COLD-START-BOOT-FAILED]', '').trim());
        else if (text.includes('[COLD-START-SCRIPT-ERROR]')) observed.scriptErrors.push(text.replace('[COLD-START-SCRIPT-ERROR]', '').trim());
        else if (text.includes('[COLD-START-DEV-STATUS]')) {
          try {
            const snap = JSON.parse(text.replace('[COLD-START-DEV-STATUS]', '').trim());
            observed.devStartupSnapshots.push(snap);
            if (snap.devLine?.includes('Waiting for dev server') && snap.busy && snap.progress > 0 && snap.note) {
              observed.devStartupObserved = true;
            }
          } catch { /* ignore malformed diagnostic line */ }
        }
      } else if (method === 'Runtime.exceptionThrown') {
        const desc = params.exceptionDetails.exception?.description ?? params.exceptionDetails.text ?? 'Unknown exception';
        observed.pageExceptions.push(desc.split('\n')[0]);
      }
    });

    navStartedAt = Date.now();
    await chrome.send('Page.navigate', { url: appUrl }, sessionId);

    const deadline = Date.now() + options.timeoutMs;
    while (Date.now() < deadline) {
      try {
        const evalResult = await chrome.send('Runtime.evaluate', {
          expression: `(() => {
            const canvas = document.querySelector("#globeCanvas");
            const rect = canvas?.getBoundingClientRect();
            const bootError = document.querySelector(".boot-error")?.textContent?.trim() ?? null;
            return {
              overlay: Boolean(document.querySelector(".foss-earth-overlay-root")),
              firstFrame: performance.getEntriesByName("boot:first-frame").length > 0,
              canvasVisible: Boolean(rect && rect.width > 100 && rect.height > 100 && getComputedStyle(canvas).visibility === "visible"),
              bootError,
            };
          })()`,
          returnByValue: true,
        }, sessionId);
        const state = evalResult.result?.value;
        if (state?.bootError) observed.bootError = state.bootError;
        if (state?.overlay && state?.canvasVisible && state?.firstFrame) {
          observed.ready = true;
          observed.readyMs = Date.now() - startedAt;
          break;
        }
      } catch {
        // Page may be mid-navigation during a failed cold-start reload.
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    // Wait briefly after readiness to catch any delayed lazy-import re-optimization reload.
    await new Promise(resolve => setTimeout(resolve, options.settleMs));

    if (options.blockBridge) {
      const result = await chrome.send('Runtime.evaluate', {
        expression: `document.getElementById('foss-earth-boot') ? 0 :
          [...document.querySelectorAll('.foss-earth-log-tab #app-log .game-log__line[data-tone="error"]')]
            .filter(line => line.offsetHeight > 0 && line.textContent.includes('Agent bridge')).length`,
        returnByValue: true,
      }, sessionId);
      observed.visibleBridgeErrors = result.result?.value;
    }

    const optimizer = server.environments.client.depsOptimizer;
    if (optimizer) {
      observed.finalOptimizedDeps = Object.keys(optimizer.metadata.optimized).sort();
    }
  } finally {
    if (chrome) await chrome.close();
    if (server) await server.close();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await rm(cacheDir, { recursive: true, force: true });
    await rm(path.join(options.output, 'node_modules'), { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  }

  let status = 'passed';
  let failure = null;
  try {
    assertColdStartClean(observed);
  } catch (error) {
    status = 'failed';
    failure = error instanceof Error ? error.message : String(error);
  }

  const report = { status, failure, observed, finishedAt: new Date().toISOString() };
  await writeFile(path.join(options.output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const options = parseOptions(process.argv.slice(2));
  const report = await runColdStartCheck(options);
  console.log(JSON.stringify({
    status: report.status,
    htmlTtfbMs: report.observed.htmlTtfbMs,
    bootVisibleMs: report.observed.bootVisibleMs,
    readyMs: report.observed.readyMs,
    navigations: report.observed.navigations,
    devStartupObserved: report.observed.devStartupObserved,
    http504s: report.observed.http504s.length,
    httpErrors: report.observed.httpErrors.length,
    bootFailures: report.observed.bootFailures.length,
    visibleBridgeErrors: report.observed.visibleBridgeErrors,
    viteReoptimizations: report.observed.viteReoptimizations.length,
    vitePreTransformErrors: report.observed.vitePreTransformErrors.length,
    optimizedDepsCount: report.observed.finalOptimizedDeps.length,
    reportPath: path.relative(APP_ROOT, path.join(options.output, 'report.json')),
  }, null, 2));
  if (report.status !== 'passed') {
    console.error(report.failure);
    process.exitCode = 1;
  }
}
