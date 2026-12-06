#!/usr/bin/env node
/**
 * The live-sharing relay on its own (docs/docs/proposals/live-sharing.html), for an app served by a
 * host that has none, such as GitHub Pages. `npm run dev` and `npm run preview` already serve it.
 *
 *   node scripts/share-relay.mjs [--port 3601] [--host 127.0.0.1] [--origin https://example.org]…
 *
 * It speaks plain ws://, so put https in front of it (a tunnel or a proxy) for a secure page to
 * reach it, and give the Share tab that address as its relay. Without --origin a page from any
 * site may use it; the pages seal every message, so it passes on what it cannot read.
 */
import { createServer } from "node:http";
import { createShareRelay, SHARE_RELAY_PATH } from "../vite/shareRelay.ts";

function parse(argv) {
  const options = { port: 3601, host: "127.0.0.1", origins: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index], value = argv[index + 1];
    if (name === "--help" || name === "-h") return null;
    if (value === undefined) throw new Error(`${name} needs a value.`);
    index += 1;
    if (name === "--port") options.port = Number(value);
    else if (name === "--host") options.host = value;
    else if (name === "--origin") options.origins.push(new URL(value).origin);
    else throw new Error(`Unknown option ${name}.`);
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error("--port must be a port number.");
  return options;
}

let options;
try { options = parse(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exit(2); }
if (!options) {
  console.log("node scripts/share-relay.mjs [--port 3601] [--host 127.0.0.1] [--origin https://example.org]…");
  process.exit(0);
}

const relay = createShareRelay({
  allowOrigin: origin => options.origins.length === 0 || origin === undefined || options.origins.includes(origin),
});
const server = createServer((request, response) => {
  response.writeHead(request.url === "/" ? 200 : 404, { "content-type": "text/plain; charset=utf-8" });
  response.end(request.url === "/" ? `FOSS Earth share relay: connect to ${SHARE_RELAY_PATH}\n` : "Not found\n");
});
server.on("upgrade", (request, socket, head) => {
  if (!relay.handleUpgrade(request, socket, head)) socket.destroy();
});
server.listen(options.port, options.host, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : options.port;
  console.log(`Share relay on ws://${options.host}:${port}${SHARE_RELAY_PATH}`);
  console.log(options.origins.length ? `Pages from ${options.origins.join(", ")} may connect.` : "Pages from any site may connect; --origin limits them.");
});
const stop = () => { relay.close(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
