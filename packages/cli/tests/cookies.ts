// The per-app cookie jar: a server sets cookies and the next request carries the ones its URL
// matches, following RFC 6265bis the way Chrome does — domain, path, Secure, the __Secure- and
// __Host- prefixes, SameSite on a cross-site redirect, and session cookies that don't outlive the
// app. A response hides Set-Cookie from the page's headers, `credentials: "omit"` keeps a request
// out of the jar, and two apps with different bundle identifiers never share a cookie. The jar is
// a file the user alone can read (0600).
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><style>body { margin: 0; }</style></head><body>
<script src="app.ts"></script>
</body></html>`;

/** One server's reply. `headers` may set cookies; `/echo` answers with the Cookie header it saw. */
function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
  const path = (req.url ?? "/").split("?")[0];
  const echo = (extra: Record<string, string | string[]> = {}): void => {
    res.writeHead(200, { "Content-Type": "application/json", ...extra });
    res.end(JSON.stringify({
      cookie: req.headers.cookie ?? "",
      host: req.headers.host ?? "",
      authorization: req.headers.authorization ?? "",
    }));
  };
  switch (path) {
    case "/set": echo({ "Set-Cookie": "sid=abc123; Path=/", "Set-Cookie2": "legacy=1" }); return;
    case "/persist": echo({ "Set-Cookie": "p=1; Max-Age=3600; Path=/" }); return;
    case "//persist": echo(); return;
    case "/bad-domain": echo({ "Set-Cookie": "x=1; Domain=example.com; Path=/" }); return;
    case "/bad-secure-prefix": echo({ "Set-Cookie": "__Secure-bad=1; Path=/" }); return;
    case "/bad-host-prefix": echo({ "Set-Cookie": "__Host-bad=1; Path=/foo" }); return;
    case "/good-host-prefix": echo({ "Set-Cookie": "__Host-ok=1; Secure; Path=/" }); return;
    case "/same-site-none-insecure": echo({ "Set-Cookie": "n=1; SameSite=None; Path=/" }); return;
    case "/samesite-strict": echo({ "Set-Cookie": "st=1; SameSite=Strict; Path=/" }); return;
    case "/samesite-lax": echo({ "Set-Cookie": "lx=1; SameSite=Lax; Path=/" }); return;
    case "/samesite-none": echo({ "Set-Cookie": "n=1; SameSite=None; Secure; Path=/" }); return;
    case "/setpath": echo({ "Set-Cookie": "d=1; Path=/deep" }); return;
    case "/deep/echo": echo(); return;
    case "/redirect-set": {
      res.writeHead(302, { Location: "/echo", "Set-Cookie": "r=1; Path=/" });
      res.end();
      return;
    }
    case "/expire": echo({ "Set-Cookie": "sid=; Max-Age=0; Path=/" }); return;
    case "/expire-epoch": echo({ "Set-Cookie": "sid=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/" }); return;
    case "/pending": {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ closed: pendingClosed }));
      return;
    }
    case "/ws-seen": {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ cookie: wsSeen }));
      return;
    }
    case "/echo": echo(); return;
    default:
      // A URL whose path carries an @ (the backslash test) still reaches the echo.
      if (path.endsWith("/echo")) { echo(); return; }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("nope");
  }
}

/** The Cookie header the last WebSocket handshake carried, for the app to read back. */
let wsSeen = "";
/** Whether a server that never answered a handshake saw its socket close. */
let pendingClosed = false;

const serverA = http.createServer(handler);
const serverB = http.createServer(handler);
// A WebSocket handshake: answer with the accept the RFC computes, record the Cookie it carried,
// and set a cookie in the 101 response. The socket closes once the client has its open event.
function handleUpgrade(req: http.IncomingMessage, socket: any, cookie: string): void {
  wsSeen = req.headers.cookie ?? "";
  const key = String(req.headers["sec-websocket-key"] ?? "");
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: " + accept + "\r\nSet-Cookie: " + cookie + "\r\n\r\n");
  setTimeout(() => { try { socket.end(); } catch (e) { void e; } }, 20);
}
serverA.on("upgrade", (req, socket) => handleUpgrade(req, socket, "ws=1; Path=/"));
// An IPv6 listener: the handshake must connect to the bare address, not the bracketed hostname a
// URL keeps. Skipped where the machine has no IPv6 loopback.
const serverC = http.createServer(handler);
serverC.on("upgrade", (req, socket) => handleUpgrade(req, socket, "v6=1; Path=/"));
let port6 = 0;
try {
  await new Promise<void>((resolve, reject) => {
    serverC.once("error", reject);
    serverC.listen(0, "::1", () => resolve());
  });
  port6 = (serverC.address() as { port: number } | null)?.port ?? 0;
} catch (e) {
  port6 = 0;
}
await new Promise<void>((resolve) => serverA.listen(0, "127.0.0.1", () => resolve()));
await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", () => resolve()));
// A listener that accepts the socket and never answers the handshake: a close() while the
// connection is still opening must destroy the request rather than leave it, and the socket,
// alive after the page let the connection go.
const serverD = http.createServer();
serverD.on("connection", (socket: any) => socket.on("close", () => { pendingClosed = true; }));
await new Promise<void>((resolve) => serverD.listen(0, "127.0.0.1", () => resolve()));
const portD = (serverD.address() as { port: number }).port;
const portA = (serverA.address() as { port: number }).port;
const portB = (serverB.address() as { port: number }).port;
const BASE = `http://127.0.0.1:${portA}`;
// The same host under another name is another site, so a redirect through it is cross-site (a
// port alone would still be one site).
const OTHER = `http://localhost:${portB}`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const BASE = ${JSON.stringify(BASE)};
const OTHER = ${JSON.stringify(OTHER)};
const V6 = ${JSON.stringify(port6 === 0 ? "" : `http://[::1]:${port6}`)} as string;
const PENDING = ${JSON.stringify(`ws://127.0.0.1:${portD}/`)};
const PHASE = process.env["PHASE"] ?? "1";

/** The cookie names a Cookie header carries, sorted, so the test doesn't depend on their order. */
function names(cookie: string): string {
  if (cookie === "") return "";
  const out: string[] = [];
  const parts = cookie.split("; ");
  for (let i = 0; i < parts.length; i++) out.push(parts[i].split("=")[0]);
  out.sort();
  return out.join(",");
}
async function seen(url: string, init?: any): Promise<string> {
  const response = await fetch(url + "/echo", init);
  const body = await response.json();
  return names(String(body.cookie));
}

async function main(): Promise<void> {
  if (PHASE === "2") {
    log("persisted [" + (await seen(BASE)) + "]");
    log("phase done");
    return;
  }
  // The window's shape is Chrome's once the jar's installer is part of the program.
  log("window " + (window.fetch === fetch) + " " + (window.WebSocket === WebSocket) + " " + (window.Headers === Headers));
  log("start [" + (await seen(BASE)) + "]");
  const set = await fetch(BASE + "/set");
  log("hidden " + set.headers.get("set-cookie") + " " + set.headers.getSetCookie().length + " " + set.headers.has("set-cookie")
    + " " + set.headers.get("set-cookie2"));
  let iterated = 0;
  set.headers.forEach((value: string, name: string) => { void value; if (name === "set-cookie") iterated++; });
  log("iterated " + iterated);
  log("sent [" + (await seen(BASE)) + "]");
  // The jar and the client parse a URL the same way: a userinfo, a backslash and a mixed-case
  // URL all reach the same local server and carry the cookie for its host.
  const tricky = async (url: string, label: string): Promise<void> => {
    const body = await (await fetch(url)).json();
    log("tricky " + label + " [" + names(String(body.cookie)) + "] "
      + (String(body.host).startsWith("127.0.0.1") ? "local" : String(body.host)));
  };
  // A URL with credentials is refused by the client before it is sent: the jar never answers for
  // it, so a userinfo URL cannot carry a victim's cookies anywhere.
  try {
    await fetch(BASE.replace("http://", "http://user:pass@") + "/echo");
    log("tricky userinfo sent");
  } catch (e) {
    log("tricky userinfo rejected " + (e instanceof TypeError));
  }
  await tricky(BASE + "\\\\@evil.example/echo", "backslash");
  await tricky("HTTP://" + BASE.slice("http://".length) + "/echo", "case");
  log("omit [" + (await seen(BASE, { credentials: "omit" })) + "]");
  log("include [" + (await seen(BASE, { credentials: "include" })) + "]");

  await fetch(BASE + "/persist");
  log("persist [" + (await seen(BASE)) + "]");

  await fetch(BASE + "/bad-domain");
  await fetch(BASE + "/bad-secure-prefix");
  await fetch(BASE + "/bad-host-prefix");
  await fetch(BASE + "/same-site-none-insecure");
  log("bad [" + (await seen(BASE)) + "]");
  await fetch(BASE + "/good-host-prefix");
  log("hostprefix [" + (await seen(BASE)) + "]");

  await fetch(BASE + "/setpath");
  log("path root [" + (await seen(BASE)) + "]");
  log("path deep [" + (await seen(BASE + "/deep")) + "]");

  await fetch(BASE + "/redirect-set");
  log("redirect [" + (await seen(BASE)) + "]");

  await fetch(BASE + "/expire");
  log("expired [" + (await seen(BASE)) + "]");
  // A deletion cookie with an epoch Expires (the form servers have written for years) deletes the
  // cookie at once; an expiry of 0 would otherwise read as "session cookie" and keep it alive.
  await fetch(BASE + "/set");
  log("epoch set [" + (await seen(BASE)) + "]");
  await fetch(BASE + "/expire-epoch");
  log("epoch gone [" + (await seen(BASE)) + "]");

  await fetch(BASE + "/samesite-strict");
  await fetch(BASE + "/samesite-lax");
  await fetch(BASE + "/samesite-none");
  log("samesite direct [" + (await seen(BASE)) + "]");
  // A hop to another site and back: the final request is cross-site, so Strict and Lax are both
  // withheld — a script's request is no top-level navigation, whatever its method.
  log("crosssite [" + (await crossSeen()) + "]");
  // A port change is a new origin but the same site: Fetch drops Authorization, SameSite still
  // sees a first-party request.
  const hopPort = await (await fetch(BASE + "/hop-port", { headers: { authorization: "Bearer secret" } })).json();
  log("hop-port auth [" + String(hopPort.authorization) + "] cookie [" + names(String(hopPort.cookie)) + "]");

  // The WebSocket handshake carries the jar's cookies and stores what the 101 sets.
  const socket = new WebSocket(BASE.replace("http", "ws") + "/ws");
  const opened = await new Promise<boolean>((resolve) => { socket.onopen = () => resolve(true); socket.onerror = () => resolve(false); });
  log("ws open " + opened);
  log("ws sent [" + names(String((await (await fetch(BASE + "/ws-seen")).json()).cookie)) + "]");
  log("ws stored [" + (await seen(BASE)) + "]");
  socket.close();

  // An IPv6 literal: the handshake and the fetch both reach the bare address if and only if the
  // brackets URL.hostname keeps are kept out of the connection's host.
  if (V6 !== "") {
    await fetch(V6 + "/set");
    log("ws6 set [" + (await seen(V6)) + "]");
    const socket6 = new WebSocket(V6.replace("http", "ws") + "/ws");
    const opened6 = await new Promise<boolean>((resolve) => { socket6.onopen = () => resolve(true); socket6.onerror = () => resolve(false); });
    log("ws6 open " + opened6);
    log("ws6 sent [" + names(String((await (await fetch(V6 + "/ws-seen")).json()).cookie)) + "]");
    log("ws6 stored [" + (await seen(V6)) + "]");
    socket6.close();
  }

  // A close before the server ever answers: the connection's request is destroyed, so the socket
  // doesn't stay open behind a page that let the connection go.
  const pending = new WebSocket(PENDING);
  pending.close();
  await new Promise<void>((resolve) => setTimeout(resolve, 500));
  const pendingState = await (await fetch(BASE + "/pending")).json();
  log("pending close " + String(pendingState.closed));

  log("document.cookie [" + document.cookie + "] " + navigator.cookieEnabled);
  log("phase done");
}

async function crossSeen(): Promise<string> {
  // The redirect chain the servers agree on: A /hop -> B /hop-back -> A /echo, which the app
  // reads itself (the final response's body is the Cookie header A saw).
  const response = await fetch(BASE + "/hop");
  const body = await response.json();
  return names(String(body.cookie));
}
main();
`;

// The redirect chain: A /hop -> B /hop-back -> A /echo. Server B answers /hop-back with a
// Location back to A's /echo.
// The second server, reached by IP on its own port: the same host and site as the first, a
// different origin.
const SAMEHOST = `http://127.0.0.1:${portB}`;
for (const [server, other] of [[serverA, OTHER], [serverB, BASE]] as const) {
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/hop-port" && server === serverA) {
      res.writeHead(302, { Location: `${SAMEHOST}/echo` });
      res.end();
      return;
    }
    if (path === "/hop") {
      res.writeHead(302, { Location: `${other}/hop-back` });
      res.end();
      return;
    }
    if (path === "/hop-back") {
      res.writeHead(302, { Location: `${other}/echo` });
      res.end();
      return;
    }
    handler(req, res);
  });
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cookies-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

/** Runs the built app, answering its requests on this process's loop; returns its stdout lines. */
async function runApp(environment: NodeJS.ProcessEnv): Promise<string> {
  let stdout = "";
  const child = spawn(exe, [], { env: { ...process.env, NATIVE_STEPS: "wait 2500", ...environment } });
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on("data", () => { /* the assertions read stdout only */ });
  const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  if (status !== 0) throw new Error(`run failed (exit ${status})`);
  return stdout;
}

const jar = join(dir, "cookies.sqlite");
const phase1 = (await runApp({ PHASE: "1", NATIVE_COOKIES: jar })).split("\n").filter((line) => line !== "");
const EXPECTED = [
  "window true true true",
  "start []",
  "hidden null 0 false null",
  "iterated 0",
  "sent [sid]",
  "tricky userinfo rejected true",
  "tricky backslash [sid] local",
  "tricky case [sid] local",
  "omit []",
  "include [sid]",
  "persist [p,sid]",
  "bad [p,sid]",
  "hostprefix [__Host-ok,p,sid]",
  "path root [__Host-ok,p,sid]",
  "path deep [__Host-ok,d,p,sid]",
  "redirect [__Host-ok,p,r,sid]",
  "expired [__Host-ok,p,r]",
  "epoch set [__Host-ok,p,r,sid]",
  "epoch gone [__Host-ok,p,r]",
  "samesite direct [__Host-ok,lx,n,p,r,st]",
  "crosssite [n]",
  "hop-port auth [] cookie [__Host-ok,lx,n,p,r,st]",
  "ws open true",
  "ws sent [__Host-ok,lx,n,p,r,st]",
  "ws stored [__Host-ok,lx,n,p,r,st,ws]",
  ...(port6 === 0 ? [] : [
    "ws6 set [sid]",
    "ws6 open true",
    "ws6 sent [sid]",
    "ws6 stored [sid,v6]",
  ]),
  "pending close true",
  "document.cookie [] true",
  "phase done",
];
check(`phase 1 logs (${EXPECTED.length})`, phase1.length === EXPECTED.length, `got ${phase1.length}: ${JSON.stringify(phase1)}`);
for (let i = 0; i < Math.min(phase1.length, EXPECTED.length); i++) {
  check(EXPECTED[i], phase1[i] === EXPECTED[i], `got ${JSON.stringify(phase1[i])}`);
}

// The file is readable by its owner alone.
const mode = statSync(jar).mode & 0o777;
check("the cookie database is 0600", mode === 0o600, mode.toString(8));

// A second run sees the persistent cookie and not the session ones.
const phase2 = (await runApp({ PHASE: "2", NATIVE_COOKIES: jar })).split("\n").filter((line) => line !== "");
check("a session cookie ends with the app, a persistent one stays", phase2[0] === "persisted [p]", phase2[0] ?? "");
check("phase 2 completes", phase2.includes("phase done"), JSON.stringify(phase2));

// --- Two apps, one data directory, never one jar: the bundle identifier keys the directory.
const resources = join(dir, "app.resources");
const appB = join(dir, "appb");
cpSync(exe, appB);
const resourcesB = join(dir, "appb.resources");
mkdirSync(resourcesB);
cpSync(resources, resourcesB, { recursive: true });
const infoB = join(resourcesB, ".native", "app.json");
const facts = JSON.parse(readFileSync(infoB, "utf8"));
const idB = "dev.native-sdk.tests.other-app";
facts.id = idB;
writeFileSync(infoB, JSON.stringify(facts));

async function runExe(path: string, environment: NodeJS.ProcessEnv): Promise<string[]> {
  let stdout = "";
  const child = spawn(path, [], { env: { ...process.env, NATIVE_STEPS: "wait 2500", ...environment } });
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
  const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  if (status !== 0) throw new Error(`${path} failed (exit ${status})`);
  return stdout.split("\n").filter((line) => line !== "");
}

// One XDG data directory serves both apps; each keys its own directory by its identifier.
const dataHome = mkdtempSync(join(tmpdir(), "native-cookies-home-"));
const shared: NodeJS.ProcessEnv = { NATIVE_COOKIES: "", XDG_DATA_HOME: dataHome, HOME: dataHome };
check("app A sets its cookie", (await runExe(exe, { ...shared, PHASE: "1" })).includes("persist [p,sid]"));
check("app B sees no cookie from app A", (await runExe(appB, { ...shared, PHASE: "2" }))[0] === "persisted []");
check("app A still sees its own", (await runExe(exe, { ...shared, PHASE: "2" }))[0] === "persisted [p]");
const dirs = readdirSync(join(dataHome, "native"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
check("each app has its own directory, named from its identifier",
  dirs.length === 2 && dirs.every((entry) => statSync(join(dataHome, "native", entry.name, "cookies.sqlite")).isFile()),
  dirs.map((entry) => entry.name).join(","));
check("a sanitized identifier keeps a hash so it can't collide",
  dirs.some((entry) => entry.name.startsWith("dev-native-sdk-tests-other-app-")),
  dirs.map((entry) => entry.name).join(","));

serverA.close();
serverB.close();
serverD.close();
if (port6 !== 0) serverC.close();

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
