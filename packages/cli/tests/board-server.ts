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

/** A WebSocket upgrade with the Origin a page would send (none when it is undefined); what the
 *  server wrote back before the socket closed. */
function upgrade(origin?: string): Promise<string> {
  const headers = [
    "GET / HTTP/1.1",
    "Host: 127.0.0.1:" + port,
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: " + randomBytes(16).toString("base64"),
  ];
  if (origin !== undefined) headers.push("Origin: " + origin);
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

const refused = await upgrade("http://evil.example");
ok("a page from another origin is refused", refused.startsWith("HTTP/1.1 403"), refused.split("\r\n")[0]);
const refusedSecure = await upgrade("https://evil.example");
ok("another origin is refused over https too", refusedSecure.startsWith("HTTP/1.1 403"), refusedSecure.split("\r\n")[0]);
const app = await upgrade();
ok("the app's own client, which sends no Origin, is served", app.startsWith("HTTP/1.1 101"), app.split("\r\n")[0]);
const built = await upgrade("null");
ok("the built app's page (an opaque origin) is served", built.startsWith("HTTP/1.1 101"), built.split("\r\n")[0]);
const own = await upgrade("http://127.0.0.1:" + port);
ok("a page this server serves is served", own.startsWith("HTTP/1.1 101"), own.split("\r\n")[0]);

server.kill();
process.exitCode = failed > 0 ? 1 : 0;
if (failed > 0) console.error(`${failed} check(s) failed`);
