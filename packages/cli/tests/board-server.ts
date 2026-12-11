// The board example's WebSocket server serves the board to the app's own page and refuses a
// page from another origin, so a hostile page cannot read or change the board.
//   npm test

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "..", "..", "examples", "board", "server.mjs");

const server = spawn(process.execPath, [SERVER], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"],
});
const port = await new Promise<number>((resolvePort, reject) => {
  let seen = "";
  server.stdout!.setEncoding("utf8");
  server.stdout!.on("data", (chunk: string) => {
    seen += chunk;
    const match = /:(\d+)/.exec(seen);
    if (match !== null) resolvePort(Number(match[1]));
  });
  server.on("exit", () => reject(new Error("the server exited before it listened")));
});

/** One HTTP request on a fresh socket; everything the server wrote back. `host` is the Host
 *  header, which a DNS-rebinding page has set to its own name, not the loopback one, and `extra`
 *  adds headers a proxy chain might put on the request. */
function fetch(path: string, host = "127.0.0.1:" + port, extra: Record<string, string> = {}): Promise<string> {
  const lines = [`GET ${path} HTTP/1.1`, `Host: ${host}`, "Connection: close"];
  for (const [name, value] of Object.entries(extra)) lines.push(`${name}: ${value}`);
  return new Promise((resolveRequest) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(lines.join("\r\n") + "\r\n\r\n");
    });
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
    });
    socket.on("close", () => resolveRequest(received));
    socket.on("error", () => resolveRequest(received));
  });
}

/** A WebSocket upgrade with the Origin a page would send (none when it is undefined), the
 *  path it connects to and the Host header (a rebound page's own name, not the loopback one);
 *  what the server wrote back before the socket closed. */
function upgrade(origin?: string, path = "/", host = "127.0.0.1:" + port, extra: Record<string, string> = {}): Promise<string> {
  const headers = [
    "GET " + path + " HTTP/1.1",
    "Host: " + host,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: " + randomBytes(16).toString("base64"),
  ];
  if (origin !== undefined) headers.push("Origin: " + origin);
  for (const [name, value] of Object.entries(extra)) headers.push(`${name}: ${value}`);
  return new Promise((resolveRequest) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(headers.join("\r\n") + "\r\n\r\n");
    });
    let received = "";
    socket.setEncoding("utf8");
    const finish = (): void => {
      socket.destroy();
      resolveRequest(received);
    };
    socket.on("data", (chunk: string) => {
      received += chunk;
      if (received.includes("\r\n\r\n")) finish();
    });
    socket.on("close", () => resolveRequest(received));
    socket.on("error", () => resolveRequest(received));
  });
}

// DNS rebinding: a page at evil.example resolves that name to loopback and reaches this server
// with its own Host. The Host has to be the exact loopback host:port, or the page reads the
// token as same-origin and passes the opaque-origin check with it.
const reboundPage = await fetch("/", "evil.example:" + port);
ok("a rebound page's Host is refused the page", reboundPage.startsWith("HTTP/1.1 403"), reboundPage.split("\r\n")[0]);
ok("a refused Host never carries the token", !/<meta name="board-token"/.test(reboundPage), reboundPage.slice(0, 120));
const lookalike = await fetch("/", "127.0.0.1.nip.io:" + port);
ok("a lookalike loopback Host is refused too", lookalike.startsWith("HTTP/1.1 403"), lookalike.split("\r\n")[0]);
const reboundUpgrade = await upgrade(undefined, "/", "evil.example:" + port);
ok("a rebound page's upgrade is refused", reboundUpgrade.startsWith("HTTP/1.1 403"), reboundUpgrade.split("\r\n")[0]);
const reboundOrigin = await upgrade("http://evil.example:" + port, "/", "evil.example:" + port);
ok("a rebound page's upgrade with its own Origin is refused", reboundOrigin.startsWith("HTTP/1.1 403"), reboundOrigin.split("\r\n")[0]);

// A proxy-style request can disagree with its Host header: an absolute-form target names the
// authority in the request line, and a forwarding header names the host the proxy saw. The
// board's own authority is the only one it serves, so another one gets no page and no token.
const absolute = await fetch("http://evil.example:" + port + "/", "127.0.0.1:" + port);
ok("an absolute-form target for another host is refused", absolute.startsWith("HTTP/1.1 403"), absolute.split("\r\n")[0]);
ok("an absolute-form refusal never carries the token", !/<meta name="board-token"/.test(absolute), absolute.slice(0, 120));
const absoluteOwn = await fetch("http://127.0.0.1:" + port + "/", "127.0.0.1:" + port);
ok("an absolute-form target for this server is served", absoluteOwn.startsWith("HTTP/1.1 200") && /<meta name="board-token"/.test(absoluteOwn), absoluteOwn.split("\r\n")[0]);
const forwardedHost = await fetch("/", "127.0.0.1:" + port, { "X-Forwarded-Host": "evil.example" });
ok("an X-Forwarded-Host naming another host is refused", forwardedHost.startsWith("HTTP/1.1 403"), forwardedHost.split("\r\n")[0]);
ok("a forwarded-host refusal never carries the token", !/<meta name="board-token"/.test(forwardedHost), forwardedHost.slice(0, 120));
const forwarded = await fetch("/", "127.0.0.1:" + port, { "Forwarded": "for=192.0.2.1;host=evil.example" });
ok("a Forwarded header naming another host is refused", forwarded.startsWith("HTTP/1.1 403"), forwarded.split("\r\n")[0]);
const forwardedOwn = await fetch("/", "127.0.0.1:" + port, { "X-Forwarded-Host": "127.0.0.1:" + port });
ok("a forwarding header naming this server is still served", forwardedOwn.startsWith("HTTP/1.1 200"), forwardedOwn.split("\r\n")[0]);
const forwardedUpgrade = await upgrade(undefined, "/", "127.0.0.1:" + port, { "X-Forwarded-Host": "evil.example" });
ok("a forwarded-host upgrade is refused", forwardedUpgrade.startsWith("HTTP/1.1 403"), forwardedUpgrade.split("\r\n")[0]);

const refused = await upgrade("http://evil.example");
ok("a page from another origin is refused", refused.startsWith("HTTP/1.1 403"), refused.split("\r\n")[0]);
const refusedSecure = await upgrade("https://evil.example");
ok("another origin is refused over https too", refusedSecure.startsWith("HTTP/1.1 403"), refusedSecure.split("\r\n")[0]);
const app = await upgrade();
ok("the app's own client, which sends no Origin, is served", app.startsWith("HTTP/1.1 101"), app.split("\r\n")[0]);
const own = await upgrade("http://127.0.0.1:" + port);
ok("a page this server serves is served", own.startsWith("HTTP/1.1 101"), own.split("\r\n")[0]);

// An opaque origin can be forged by any page, so it needs the token the served page carries.
const page = await fetch("/");
const match = /<meta name="board-token" content="([^"]+)">/.exec(page);
ok("the page this server serves carries this run's token", match !== null, page.slice(0, 120));
const token = match === null ? "" : match[1];
const anonymous = await upgrade("null");
ok("an opaque origin without the token is refused", anonymous.startsWith("HTTP/1.1 403"), anonymous.split("\r\n")[0]);
const wrong = await upgrade("null", "/?token=not-this-run");
ok("an opaque origin with the wrong token is refused", wrong.startsWith("HTTP/1.1 403"), wrong.split("\r\n")[0]);
const carrying = await upgrade("null", "/?token=" + encodeURIComponent(token));
ok("an opaque origin carrying the token is served", carrying.startsWith("HTTP/1.1 101"), carrying.split("\r\n")[0]);

server.kill();
process.exitCode = failed > 0 ? 1 : 0;
if (failed > 0) console.error(`${failed} check(s) failed`);
