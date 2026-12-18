// The board's server: an RFC 6455 WebSocket server over node:http with no dependencies, holding the
// cards and broadcasting them to every client. Run it beside the page: node server.mjs.

import http from "node:http";
import { createHash, randomBytes } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PORT = Number(process.env.PORT ?? 8787);
// A fresh token for this run: a page this server serves carries it, and a page with an opaque
// origin must present it to connect. Pages from other sites never see it.
const TOKEN = randomBytes(16).toString("base64url");

let cards = [
  { id: 1, text: "Sketch the launch page", column: 0 },
  { id: 2, text: "Wire the live board", column: 1 },
];
let nextId = 3;
const clients = new Set();

function frame(opcode, payload) {
  const body = Buffer.from(payload);
  const length = body.length;
  const head = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (length < 126) head[1] = length;
  else if (length < 65536) {
    head[1] = 126;
    head.writeUInt16BE(length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([head, body]);
}

function readFrame(buffer, start) {
  if (buffer.length - start < 2) return null;
  const b0 = buffer[start];
  const b1 = buffer[start + 1];
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let length = b1 & 0x7f;
  let at = start + 2;
  if (length === 126) {
    if (buffer.length - at < 2) return null;
    length = buffer.readUInt16BE(at);
    at += 2;
  } else if (length === 127) {
    if (buffer.length - at < 8) return null;
    length = Number(buffer.readBigUInt64BE(at));
    at += 8;
  }
  const maskAt = at;
  if (masked) at += 4;
  if (buffer.length - at < length) return null;
  const payload = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    payload[i] = masked ? buffer[at + i] ^ buffer[maskAt + (i % 4)] : buffer[at + i];
  }
  return { opcode, payload, end: at + length };
}

function broadcast() {
  const message = frame(1, JSON.stringify({ type: "state", cards, peers: clients.size }));
  for (const client of clients) {
    // A client can close between a broadcast and its write; that is not the server's to crash on.
    if (client.destroyed || !client.writable) {
      clients.delete(client);
      continue;
    }
    client.write(message);
  }
}

function handleMessage(text) {
  let message = null;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message === null || typeof message.type !== "string") return;
  if (message.type === "add" && typeof message.text === "string") {
    const value = message.text.trim();
    if (value === "") return;
    cards.push({ id: nextId++, text: value, column: 0 });
  } else if (message.type === "move" && typeof message.id === "number") {
    for (const card of cards) {
      if (card.id === message.id) card.column = (card.column + 1) % 3;
    }
  } else {
    return;
  }
  broadcast();
}

/** Whether a request's Host is this server's own loopback address and port. A DNS-rebound page
 *  reaches loopback under its own name, so the browser sends that name as the Host; refusing any
 *  other Host keeps the token out of a page an outside site served. */
function ownHost(host) {
  if (typeof host !== "string") return false;
  const at = host.lastIndexOf(":");
  if (at < 0) return false;
  const name = host.slice(0, at).toLowerCase();
  const port = host.slice(at + 1);
  return port === String(boundPort) && (name === "127.0.0.1" || name === "localhost");
}

/** Whether a request target names another authority: a proxy can put the site's own name in an
 *  absolute-form request line (`GET http://evil.example/`) while the Host header names loopback,
 *  so the two are checked apart. Every browser request is origin-form (a path), which this allows. */
function ownTarget(target) {
  if (typeof target !== "string" || !/^https?:\/\//i.test(target)) return true;
  try {
    return ownHost(new URL(target).host);
  } catch {
    return false;
  }
}

/** Whether a forwarding header names a host other than this server's. A local dev server does
 *  not sit behind a proxy: a request that claims one names the client the proxy saw, which can be
 *  another site, and the board does not answer it. */
function forwardedElsewhere(request) {
  const named = [];
  const forwardedHost = request.headers["x-forwarded-host"];
  if (typeof forwardedHost === "string") for (const value of forwardedHost.split(",")) named.push(value.trim());
  const forwarded = request.headers["forwarded"];
  if (typeof forwarded === "string") {
    for (const element of forwarded.split(",")) {
      for (const param of element.split(";")) {
        const eq = param.indexOf("=");
        if (eq < 0 || param.slice(0, eq).trim().toLowerCase() !== "host") continue;
        let value = param.slice(eq + 1).trim();
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
        named.push(value.trim());
      }
    }
  }
  return named.some((value) => !ownHost(value));
}

/** The 403 a request from any other Host gets, with nothing of the board in it. */
function forbidden(response) {
  response.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end("forbidden\n");
}

const server = http.createServer((request, response) => {
  // The token is in the page this server serves, which only this origin can read: a page at
  // another origin, or one with an opaque origin, cannot fetch it. A DNS-rebinding page reaches
  // loopback under its own name, so its Host is not this server's and it gets no page at all.
  if (!ownHost(request.headers.host) || !ownTarget(request.url) || forwardedElsewhere(request)) {
    forbidden(response);
    return;
  }
  response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  response.end(
    '<!doctype html><meta charset="utf-8"><title>Board</title>' +
      '<meta name="board-token" content="' + TOKEN + '">' +
      "<p>Board is running: open the page, then add cards.</p>\n",
  );
});

/** Whether an Origin is the page this board belongs to: the built app's own opaque origin, or
 *  the page this server serves. */
function ownOrigin(origin, port) {
  return origin === "null"
    || origin === "http://127.0.0.1:" + port
    || origin === "http://localhost:" + port;
}

let boundPort = PORT;

server.on("upgrade", (request, socket) => {
  // A rebound page's upgrade carries its own Host; it is refused before any token is examined,
  // so the token it read from nowhere cannot open the board.
  if (!ownHost(request.headers.host) || !ownTarget(request.url) || forwardedElsewhere(request)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  const origin = request.headers.origin;
  // A browser always sends Origin, and one from another site is not this board's to read or
  // change. The app's own client sends none, so a missing header is the app, not a browser.
  // An opaque origin ("null", a sandboxed or data: page) can be forged by any site, so it is
  // trusted only when it carries this run's token, which only the page this server serves has.
  let allowed = origin === undefined || (origin !== "null" && ownOrigin(origin, boundPort));
  if (origin === "null") {
    let token = null;
    try {
      token = new URL(request.url, "http://127.0.0.1").searchParams.get("token");
    } catch {
      token = null;
    }
    allowed = token === TOKEN;
  }
  if (!allowed) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    socket.destroy();
    return;
  }
  const key = request.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " + accept + "\r\n\r\n",
  );
  clients.add(socket);
  socket.on("error", () => clients.delete(socket));
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      const read = readFrame(pending, 0);
      if (read === null) break;
      pending = pending.subarray(read.end);
      if (read.opcode === 1) handleMessage(read.payload.toString("utf8"));
      else if (read.opcode === 8) {
        clients.delete(socket);
        socket.end();
        broadcast();
        return;
      } else if (read.opcode === 9) socket.write(frame(10, read.payload));
    }
  });
  socket.on("close", () => {
    clients.delete(socket);
    broadcast();
  });
  broadcast();
});

server.listen(PORT, "127.0.0.1", () => {
  boundPort = server.address().port;
  console.log("board: listening on ws://127.0.0.1:" + boundPort + " (and http://127.0.0.1:" + boundPort + ")");
});
