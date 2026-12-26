// @vitest-environment jsdom

import { afterEach, expect, it } from "vitest";
import { resetAgentConsoleTap } from "./agentBridgeHost.ts";
import { startAgentBridge } from "./agentBridgeClient.ts";

const KEY = "AIzaSyA1234567890123456789012";

afterEach(() => { resetAgentConsoleTap(); });

it("registers without the page key, answers an RPC, and does not retry after stop", async () => {
  const storage = new Map<string, string>();
  const calls: { url: string; body: string }[] = [];
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, body });
    if (url.endsWith("/hello")) {
      const sent = JSON.parse(body) as { clientId: string };
      return Response.json({ ok: true, clientId: sent.clientId, reconnectToken: "r".repeat(64), heartbeatMs: 60_000 });
    }
    if (url.includes("/events")) {
      const stream = new ReadableStream<Uint8Array>({
        start(control) {
          controller = control;
          init?.signal?.addEventListener("abort", () => { try { control.error(new DOMException("aborted", "AbortError")); } catch { /* already closed */ } });
        },
      });
      return new Response(stream, { status: 200 });
    }
    return Response.json({ ok: true });
  };
  const control = startAgentBridge({
    pageToken: "page-token",
    fetch: fetchImpl,
    heartbeatMs: 60_000,
    retryMs: 20,
    page: {
      href: () => `https://localhost:3600/app/?gkey=${KEY}&set.map.ocean=off`,
      userAgent: "Test",
      platform: "test",
      language: "en",
      touch: false,
      viewport: () => ({ width: 800, height: 600, devicePixelRatio: 2 }),
      visibility: () => "visible",
      focused: () => true,
      storage: {
        getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => { storage.set(key, value); },
        removeItem: key => { storage.delete(key); },
      },
      setInterval: () => 1,
      clearInterval: () => {},
      onVisibility: () => () => {},
    },
  });
  await waitFor(() => calls.some(call => call.url.includes("/events")));
  const hello = calls.find(call => call.url.endsWith("/hello"));
  expect(hello?.body).toContain("set.map.ocean=off");
  expect(decodeURIComponent(hello?.body ?? "")).toContain("[redacted]");
  expect(hello?.body).not.toContain(KEY);
  controller?.enqueue(new TextEncoder().encode(`event: rpc\ndata: ${JSON.stringify({ requestId: crypto.randomUUID(), method: "state", params: {} })}\n\n`));
  await waitFor(() => calls.some(call => call.url.endsWith("/reply")));
  const reply = calls.find(call => call.url.endsWith("/reply"));
  expect(reply?.body).toContain("\"ok\":false");
  expect(reply?.body).not.toContain(KEY);
  const permission = { requestId: crypto.randomUUID(), method: "approve-connection", params: { address: "192.168.0.10" } };
  controller?.enqueue(new TextEncoder().encode("event: rpc\ndata: " + JSON.stringify(permission) + "\n\n"));
  await waitFor(() => Boolean(document.querySelector(".foss-earth-agent-modal__approve")));
  expect(document.querySelector(".foss-earth-agent-modal")?.textContent).toContain("192.168.0.10");
  expect(calls.filter(call => call.url.endsWith("/reply"))).toHaveLength(1);
  document.querySelector<HTMLButtonElement>(".foss-earth-agent-modal__approve")!.click();
  await waitFor(() => calls.some(call => call.body.includes(permission.requestId)));
  expect(JSON.parse(calls.find(call => call.body.includes(permission.requestId))!.body).result).toBe(true);
  expect(document.querySelector(".foss-earth-agent-modal")).toBeNull();
  const count = calls.length;
  control.stop();
  await new Promise(resolve => { setTimeout(resolve, 70); });
  expect(calls.length).toBe(count);
});

async function waitFor(ready: () => boolean): Promise<void> {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 2_000) throw new Error("The page client did not reach the dev server.");
    await new Promise(resolve => { setTimeout(resolve, 10); });
  }
}
