// The rollout example's server answers a request target its URL parser refuses with 400, and
// keeps serving: one malformed target from any client must not end the stream server.
//   npm test

import { spawn } from "node:child_process";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "..", "..", "examples", "rollout", "server.mjs");

const server = spawn(process.execPath, [SERVER], {
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"],
});
const port = await new Promise<number>((resolvePort, reject) => {
  let seen = "";
  server.stdout!.setEncoding("utf8");
  server.stdout!.on("data", (chunk: string) => {
    seen += chunk;
    const match = /:(\d+)\s*$/.exec(seen.trim());
    if (match !== null) resolvePort(Number(match[1]));
  });
  server.on("exit", () => reject(new Error("the server exited before it listened")));
});

/** One request with a raw target, answered by the server; what it wrote back. */
function request(target: string): Promise<string> {
  return new Promise((resolveRequest) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let received = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
    });
    // A server that stopped leaves no response; the empty answer is the failure it names.
    socket.on("close", () => resolveRequest(received));
    socket.on("error", () => resolveRequest(received));
  });
}

const malformed = await request("//[");
const status = malformed.split("\r\n")[0];
ok("a request target the URL parser refuses is answered with 400", status === "HTTP/1.1 400 Bad Request", status);

const after = await request("/");
ok("the server answers the next request", after.startsWith("HTTP/1.1 200"), after.split("\r\n")[0]);

server.kill();
process.exitCode = failed > 0 ? 1 : 0;
if (failed > 0) console.error(`${failed} check(s) failed`);
