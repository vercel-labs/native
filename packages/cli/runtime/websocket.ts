// WebSocket: the client side of RFC 6455, over the runtime's HTTP client. A ws: URL is a request
// over http: and a wss: one over https:, each asking the server to switch protocols; from the 101
// response's socket on, the two sides speak WebSocket frames. TLS is the platform's, through the
// same client fetch() uses, so a wss: connection checks the server's certificate as a browser's
// does.
//
// The connection runs on the app's own event loop: the socket's data events feed a frame parser,
// and a message, a ping or a close reaches the page as it arrives. The API follows the WebSocket
// standard: opening, open, message, error and close events; text and binary frames, split into
// fragments by the sender or not; ping answered with pong; close codes and reasons; subprotocols;
// bufferedAmount; and binaryType choosing a Blob or an ArrayBuffer for binary messages.

import { createHash, randomBytes } from "node:crypto";
import { registerNetwork } from "./net-registry.ts";
import { request as httpRequest } from "node:http";
import type { ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Blob, Event, MessageEvent } from "./dom.ts";
import { plainBytes } from "./bytes.ts";
import { WebSocketReceiver } from "./websocket-receiver.ts";

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/** The GUID the handshake's Sec-WebSocket-Accept hashes the key with (RFC 6455 §1.3). */
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** How long a close handshake waits for the server before the socket is dropped, in ms. */
const CLOSE_TIMEOUT = 10000;

/** How long a socket this side failed may take to finish the exchange before it is destroyed. */
const END_GRACE = 250;

/** A URL the page gave the constructor, split into the pieces the request needs. */
interface Endpoint {
  secure: boolean;
  host: string;
  port: number;
  /** The path and query the request asks for, starting with "/". */
  path: string;
  /** The URL as the WebSocket object reports it. */
  url: string;
  /** scheme://host[:port], the message events' origin. */
  origin: string;
}

/** Parses a ws: or wss: URL; null when it isn't one WebSocket can open. */
function parseEndpoint(input: string): Endpoint | null {
  let text = input.trim();
  const hash = text.indexOf("#");
  // A URL with a fragment is refused, as the WebSocket standard says.
  if (hash >= 0) return null;
  const m = /^(wss?):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?$/i.exec(text);
  if (m === null) return null;
  const secure = m[1].toLowerCase() === "wss";
  const authority = m[2];
  if (authority === "") return null;
  // A user name or password in the URL isn't part of a WebSocket connection.
  if (authority.indexOf("@") >= 0) return null;
  let host = authority;
  let port = secure ? 443 : 80;
  if (authority.startsWith("[")) {
    // An IPv6 literal: [addr] or [addr]:port.
    const close = authority.indexOf("]");
    if (close < 0) return null;
    host = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      const n = Number(rest.slice(1));
      if (rest.length < 2 || !isFinite(n) || n <= 0 || n > 65535) return null;
      port = n;
    }
  } else {
    const colon = authority.lastIndexOf(":");
    if (colon >= 0) {
      const n = Number(authority.slice(colon + 1));
      if (colon === authority.length - 1 || !isFinite(n) || n <= 0 || n > 65535) return null;
      host = authority.slice(0, colon);
      port = n;
    }
    if (host === "") return null;
  }
  const path = (m[3] === "" ? "/" : m[3]) + (m[4] === undefined ? "" : m[4]);
  const shownHost = host.indexOf(":") >= 0 && !host.startsWith("[") ? "[" + host + "]" : host;
  const defaultPort = secure ? 443 : 80;
  const shownPort = port === defaultPort ? "" : ":" + port;
  const origin = (secure ? "wss://" : "ws://") + shownHost + shownPort;
  return { secure, host: host.startsWith("[") ? host.slice(1, host.length - 1) : host, port, path, url: origin + path, origin };
}

/** A subprotocol must be an HTTP token, as the standard's grammar has it. */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The bytes of a string in UTF-8. */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Bytes as base64. */
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Four bytes of mask for a client frame. */
function maskBytes(): Uint8Array {
  const buf = randomBytes(4);
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) out[i] = buf[i];
  return out;
}

/** One frame: its header and payload, masked as a client's frames must be. */
function encodeFrame(opcode: number, payload: Uint8Array, fin: boolean): Uint8Array {
  const len = payload.length;
  const headLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const frame = new Uint8Array(headLen + 4 + len);
  frame[0] = (fin ? 0x80 : 0x00) | opcode;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame[2] = (len >>> 8) & 0xff;
    frame[3] = len & 0xff;
  } else {
    frame[1] = 0x80 | 127;
    let n = len;
    for (let i = 0; i < 8; i++) {
      frame[9 - i] = n % 256;
      n = Math.floor(n / 256);
    }
  }
  const mask = maskBytes();
  for (let i = 0; i < 4; i++) frame[headLen + i] = mask[i];
  for (let i = 0; i < len; i++) frame[headLen + 4 + i] = payload[i] ^ mask[i & 3];
  return frame;
}

/** The close event a connection dispatches. */
export class CloseEvent extends Event {
  get [Symbol.toStringTag](): string { return "CloseEvent"; }
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
  constructor(...args: any[]) {
    super(args[0] === undefined ? "" : args[0]);
    const init = (args[1] === undefined ? {} : args[1]) as { code?: number; reason?: string; wasClean?: boolean };
    this.code = init.code === undefined ? 0 : init.code;
    this.reason = init.reason === undefined ? "" : init.reason;
    this.wasClean = init.wasClean === true;
  }
}

/** One piece of work a send queued: bytes ready to write, or a Blob still being read. */
interface SendTask {
  bytes: Uint8Array | null;
  blob: any;
  size: number;
  opcode: number;
}

/** Whether a close code may be sent by an application (RFC 6455 §7.4.1 and the WebSocket API). */
function validCloseCode(code: number): boolean {
  if (code === 1000 || (code >= 3000 && code <= 4999)) return true;
  return false;
}

/** A close frame's payload: the code, then the reason; empty for 1005, which carries no code. */
function closePayload(code: number, reason: string): Uint8Array {
  if (code === 1005) return new Uint8Array(0);
  const why = utf8(reason);
  const payload = new Uint8Array(2 + why.length);
  payload[0] = (code >>> 8) & 0xff;
  payload[1] = code & 0xff;
  for (let i = 0; i < why.length; i++) payload[2 + i] = why[i];
  return payload;
}

export class WebSocket {
  get [Symbol.toStringTag](): string { return "WebSocket"; }
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;

  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;

  readonly url: string;
  protocol: string = "";
  readonly extensions: string = "";

  readyState: number = CONNECTING;

  onopen: ((event: any) => void) | null = null;
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onclose: ((event: any) => void) | null = null;

  private listeners: { type: string; fn: (event: any) => void }[] = [];
  /** The key the client sent, checked against the accept the server answers with. */
  private key: string = "";
  private endpoint: Endpoint | null;
  private protocols: string[] = [];
  private socket: any = null;
  /** The handshake request while the connection is still opening. */
  private req: any = null;

  /** Reassembles the server's frames into messages, from the socket's bytes and the upgrade's. */
  private receiver: WebSocketReceiver;
  /** Whether a frame this side refused has stopped message delivery. */
  private failing: boolean = false;
  /** The socket being ended with a close frame, which the fallback timer may destroy. */
  private ending: any = null;
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the connection has already reported its close. */
  private done: boolean = false;
  /** Sends waiting for their turn, so a Blob read doesn't reorder the frames after it. */
  private tasks: SendTask[] = [];
  private flushing: boolean = false;
  /** Whether this side's close frame has been written: no data frame may follow it. */
  private closeSent: boolean = false;
  /** Payload bytes queued but not yet written. */
  private queued: number = 0;
  private binary: string = "blob";

  constructor(url: string, protocols?: any) {
    const source = String(url);
    this.url = source;
    this.endpoint = parseEndpoint(source);
    if (this.endpoint === null) {
      throw new Error("SyntaxError: Failed to construct 'WebSocket': The URL '" + source + "' is invalid.");
    }
    this.url = this.endpoint.url;
    if (protocols !== undefined && protocols !== null) {
      if (typeof protocols === "string") {
        this.protocols.push(protocols);
      } else if (typeof protocols === "object" && typeof (protocols as any).length === "number") {
        const list = protocols as any[];
        for (let i = 0; i < list.length; i++) this.protocols.push(String(list[i]));
      }
    }
    for (let i = 0; i < this.protocols.length; i++) {
      const p = this.protocols[i];
      if (!TOKEN.test(p)) {
        throw new Error("SyntaxError: Failed to construct 'WebSocket': The subprotocol '" + p + "' is invalid.");
      }
      for (let j = 0; j < i; j++) {
        if (this.protocols[j] === p) {
          throw new Error("SyntaxError: Failed to construct 'WebSocket': The subprotocol '" + p + "' is duplicated.");
        }
      }
    }
    this.receiver = new WebSocketReceiver({
      text: (value: string): void => { this.deliverText(value); },
      binary: (payload: Uint8Array): void => { this.deliverBinary(payload); },
      ping: (payload: Uint8Array): void => { this.replyPing(payload); },
      pong: (payload: Uint8Array): void => { void payload; },
      close: (code: number, reason: string): void => { this.closeFromServer(code, reason); },
      fail: (code: number): void => { this.receiveFailure(code); },
    });
    this.connect();
  }

  get bufferedAmount(): number {
    return this.queued;
  }

  get binaryType(): string {
    return this.binary;
  }

  set binaryType(value: string) {
    if (value === "blob" || value === "arraybuffer") this.binary = value;
  }

  addEventListener(type: string, listener: any): void {
    if (listener === null || listener === undefined) return;
    if (typeof listener === "function") this.listeners.push({ type, fn: listener });
    else if (typeof listener.handleEvent === "function") this.listeners.push({ type, fn: (e: any) => listener.handleEvent(e) });
  }

  removeEventListener(type: string, listener: any): void {
    for (let i = this.listeners.length - 1; i >= 0; i--) {
      if (this.listeners[i].type === type && this.listeners[i].fn === listener) this.listeners.splice(i, 1);
    }
  }

  dispatchEvent(event: any): boolean {
    const handler = (this as any)["on" + event.type];
    if (typeof handler === "function") {
      try { handler.call(this, event); } catch (e) { console.error("Uncaught " + String(e)); }
    }
    for (const l of this.listeners.slice()) {
      if (l.type !== event.type) continue;
      try { l.fn.call(this, event); } catch (e) { console.error("Uncaught " + String(e)); }
    }
    return true;
  }

  send(data: any): void {
    if (this.readyState === CONNECTING) {
      throw new Error("InvalidStateError: Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.");
    }
    if (this.readyState !== OPEN) return;
    if (typeof data === "string") {
      const bytes = utf8(data);
      this.enqueue(0x1, bytes, null, bytes.length);
    } else if (data instanceof Blob) {
      this.enqueue(0x2, null, data, data.size);
    } else if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      this.enqueue(0x2, bytes, null, bytes.length);
    } else if (data !== null && data !== undefined && typeof (data as any).byteLength === "number"
      && typeof (data as any).buffer === "object") {
      // A typed array or DataView: its bytes, without the rest of the buffer it sits in.
      const view = data as ArrayBufferView;
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const copy = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) copy[i] = bytes[i];
      this.enqueue(0x2, copy, null, copy.length);
    } else {
      // Anything else is sent as its text, as a browser's send() does.
      const bytes = utf8(String(data));
      this.enqueue(0x1, bytes, null, bytes.length);
    }
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && !validCloseCode(code)) {
      throw new Error("InvalidAccessError: Failed to execute 'close' on 'WebSocket': The close code must be "
        + "1000 or in the range 3000 to 4999.");
    }
    const why = reason === undefined ? "" : String(reason);
    if (utf8(why).length > 123) {
      throw new Error("SyntaxError: Failed to execute 'close' on 'WebSocket': The close reason must not be "
        + "longer than 123 bytes of UTF-8.");
    }
    if (this.readyState === CLOSING || this.readyState === CLOSED) return;
    if (this.readyState === CONNECTING) {
      // A connection that never opened has no close handshake to run: its request is dropped and it
      // fails, as a browser's does.
      if (this.req !== null) {
        try { this.req.destroy(); } catch (e) { void e; }
        this.req = null;
      }
      this.fail("", 1006);
      return;
    }
    // CLOSING refuses a send from here on, while the close frame queues behind the sends already
    // accepted: a frame whose Blob is still being read is written before it, not dropped after it.
    this.readyState = CLOSING;
    this.enqueueClose(code === undefined ? 1005 : code, why);
    this.armCloseTimer();
  }

  // -------------------------------------------------------------------------
  // Connecting

  private connect(): void {
    const ep = this.endpoint;
    if (ep === null) return;
    this.key = base64(new Uint8Array(randomBytes(16)));
    const headers: { [name: string]: string } = {
      "Connection": "Upgrade",
      "Upgrade": "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": this.key,
    };
    if (this.protocols.length > 0) headers["Sec-WebSocket-Protocol"] = this.protocols.join(", ");
    const options = { host: ep.host, port: ep.port, path: ep.path, headers };
    let req: ClientRequest;
    try {
      req = ep.secure ? httpsRequest(options) : httpRequest(options);
    } catch (e) {
      this.fail("", 1006);
      return;
    }
    this.req = req;
    req.on("upgrade", (res: any, socket: any, head: any) => this.upgraded(res, socket, head));    req.on("response", (res: any) => {
      // A server that doesn't switch protocols answers with an ordinary response.
      void res;
      this.fail("", 1006);
    });
    req.on("error", (e: any) => {
      void e;
      if (!this.done) this.fail("", 1006);
    });
    req.end();
  }

  private upgraded(res: any, socket: any, head: any): void {
    this.req = null;
    if (this.done) {
      // The connection was closed while the handshake was in flight.
      try { socket.destroy(); } catch (e) { void e; }
      return;
    }
    const headers = res !== null && res.headers !== null && res.headers !== undefined ? res.headers : {};
    const accept = headers["sec-websocket-accept"];
    const expected = createHash("sha1").update(this.key + GUID).digest("base64");
    const upgrade = String(headers["upgrade"] === undefined ? "" : headers["upgrade"]).toLowerCase();
    const connection = String(headers["connection"] === undefined ? "" : headers["connection"]).toLowerCase();
    const picked = headers["sec-websocket-protocol"];
    let protocolOk = true;
    if (picked !== undefined) {
      protocolOk = this.protocols.indexOf(String(picked)) >= 0;
    }
    if (res.statusCode !== 101 || upgrade !== "websocket" || connection.indexOf("upgrade") < 0
      || accept !== expected || !protocolOk) {
      try { socket.destroy(); } catch (e) { void e; }
      this.fail("", 1006);
      return;
    }
    if (picked !== undefined) this.protocol = String(picked);
    this.socket = socket;
    this.readyState = OPEN;
    socket.on("data", (chunk: Uint8Array) => this.received(chunk));
    socket.on("error", (e: any) => {
      void e;
      if (!this.done) this.abnormal("", 1006);
    });
    socket.on("close", () => {
      if (!this.done) this.abnormal("", 1006);
    });
    this.dispatchEvent(new Event("open"));
    // Bytes that arrived with the 101 are the first frames.
    if (head !== null && head !== undefined && head.length > 0) this.received(head);
    this.flush();
  }

  // -------------------------------------------------------------------------
  // Sending

  private enqueue(opcode: number, bytes: Uint8Array | null, blob: any, size: number): void {
    this.tasks.push({ bytes, blob, size, opcode });
    this.queued += size;
    this.flush();
  }

  /** Queues this side's close frame behind the sends already accepted, so they drain before it. */
  private enqueueClose(code: number, reason: string): void {
    this.tasks.push({ bytes: closePayload(code, reason), blob: null, size: 0, opcode: 0x8 });
    this.flush();
  }

  private flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    while (this.tasks.length > 0) {
      const task = this.tasks[0];
      if (task.bytes === null) {
        // Its Blob's read is already in flight: the callback below resumes the queue.
        if (task.blob === null) {
          this.flushing = false;
          return;
        }
        // A Blob is read first, and the frames behind it wait so the order is the page's.
        const blob = task.blob;
        task.blob = null;
        this.flushing = false;
        blob.arrayBuffer().then((ab: ArrayBuffer) => {
          const bytes = new Uint8Array(ab);
          task.bytes = bytes;
          this.flush();
        }).catch((e: any) => {
          void e;
          this.tasks.shift();
          this.flushing = false;
          this.flush();
        });
        return;
      }
      this.tasks.shift();
      this.writeFrame(task.opcode, task.bytes);
      this.queued -= task.size;
      if (this.queued < 0) this.queued = 0;
    }
    this.flushing = false;
  }

  private writeFrame(opcode: number, payload: Uint8Array): void {
    const socket = this.socket;
    if (socket === null || this.readyState === CLOSED) return;
    // Once the close frame has gone out only a control frame is still written: a send queued behind
    // an asynchronous Blob read must not put a data frame after it.
    if (this.closeSent && opcode !== 0x8 && opcode !== 0xA) return;
    if (opcode === 0x8) this.closeSent = true;
    try {
      socket.write(encodeFrame(opcode, payload, true));
    } catch (e) {
      void e;
    }
  }

  private sendCloseFrame(code: number, reason: string): void {
    this.writeFrame(0x8, closePayload(code, reason));
  }

  // -------------------------------------------------------------------------
  // Receiving

  private received(chunk: Uint8Array): void {
    if (this.done || this.failing) return;
    this.receiver.feed(chunk);
  }

  private deliverText(value: string): void {
    if (this.done || this.failing || this.readyState !== OPEN) return;
    this.dispatchEvent(new MessageEvent("message", { data: value, origin: this.endpoint === null ? "" : this.endpoint.origin }));
  }

  private deliverBinary(payload: Uint8Array): void {
    if (this.done || this.failing || this.readyState !== OPEN) return;
    // Each arm keeps its own concrete type: a union of an ArrayBuffer and a Blob would hold the
    // value as a checked-dynamic local.
    if (this.binary === "arraybuffer") {
      const data = plainArrayBuffer(payload);
      this.dispatchEvent(new MessageEvent("message", { data, origin: this.endpoint === null ? "" : this.endpoint.origin }));
      return;
    }
    const data = new Blob([plainBytes(payload)], { type: "" });
    this.dispatchEvent(new MessageEvent("message", { data, origin: this.endpoint === null ? "" : this.endpoint.origin }));
  }

  private replyPing(payload: Uint8Array): void {
    // A ping is answered until the peer's close frame arrives, as the close handshake expects.
    if (this.readyState === OPEN || this.readyState === CLOSING) this.writeFrame(0xA, payload);
  }

  /** A frame the receiver refused: stop reading, tell the server why, and report one close. */
  private receiveFailure(code: number): void {
    if (this.done) return;
    this.failing = true;
    this.receiver.reset();
    const socket = this.socket;
    if (socket !== null && this.readyState === OPEN) {
      this.readyState = CLOSING;
      this.endWithClose(socket, code);
    }
    this.abnormal("", 1006);
  }

  /**
   * Ends a socket this side failed: the masked close frame goes out with the FIN, and a bounded
   * timer, cleared when the socket closes, destroys it if the peer never finishes the exchange.
   */
  private endWithClose(socket: any, code: number): void {
    // A negative code ends the socket with no close frame; 1005 is the empty close a peer that sent
    // no code is answered with.
    let frame: Uint8Array;
    if (code < 0) {
      frame = new Uint8Array(0);
    } else if (code === 1005) {
      frame = encodeFrame(0x8, new Uint8Array(0), true);
    } else {
      const payload = new Uint8Array(2);
      payload[0] = (code >>> 8) & 0xff;
      payload[1] = code & 0xff;
      frame = encodeFrame(0x8, payload, true);
    }
    try {
      socket.end(frame);
    } catch (e) {
      void e;
      return;
    }
    this.closeSent = true;
    this.ending = socket;
    const timer = setTimeout(() => {
      if (this.endTimer === timer) this.endTimer = null;
      try { socket.destroy(); } catch (e) { void e; }
    }, END_GRACE);
    this.endTimer = timer;
    socket.on("close", () => {
      if (this.ending === socket) this.ending = null;
      if (this.endTimer === timer) {
        clearTimeout(timer);
        this.endTimer = null;
      }
    });
  }

  // -------------------------------------------------------------------------
  // Closing

  /** The server sent a close frame, already checked by the receiver: reply in order, then report. */
  private closeFromServer(code: number, reason: string): void {
    if (this.done) return;
    const socket = this.socket;
    if (socket !== null && (this.readyState === OPEN || this.readyState === CLOSING)) {
      this.readyState = CLOSING;
      // A close frame this side only queued, behind a Blob still being read, has not gone out: the
      // reply is a close frame, and the FIN follows it. Once one has gone out, only the FIN is left.
      this.endWithClose(socket, this.closeSent ? -1 : code);
    }
    this.finish(code, reason, true);
  }

  private armCloseTimer(): void {
    if (this.closeTimer !== null) return;
    this.closeTimer = setTimeout(() => {
      this.closeTimer = null;
      // A server that never answers the close handshake leaves an abnormal closure.
      this.abnormal("", 1006);
    }, CLOSE_TIMEOUT);
  }

  /** Commits the terminal state once: no byte stays staged and no send stays queued after it. */
  private settle(): void {
    this.done = true;
    this.readyState = CLOSED;
    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
    this.receiver.reset();
    const socket = this.socket;
    this.socket = null;
    // A socket already ended with its close frame flushes on its own; the fallback timer destroys
    // it if the peer never answers.
    if (socket !== null && socket !== this.ending) {
      try { socket.destroy(); } catch (e) { void e; }
    }
    this.req = null;
    this.queued = 0;
    this.tasks = [];
  }

  /**
   * Reports an event with no close handshake. The terminal state is committed before the handlers
   * run, so a handler that closes the connection again finds it already closed.
   */
  private abnormal(message: string, code: number): void {
    if (this.done) return;
    this.settle();
    this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new CloseEvent("close", { code, reason: message, wasClean: false }));
  }

  /** Fails the connection now: a close frame naming the protocol problem for the server, then an
   *  error and a 1006 close, as a browser reports a connection it failed itself. */
  private fail(message: string, code: number): void {
    if (this.done) return;
    if (this.socket !== null && this.readyState === OPEN && code !== 1006) this.sendCloseFrame(code, "");
    if (this.socket !== null) {
      try { this.socket.destroy(); } catch (e) { void e; }
    }
    this.abnormal(message, 1006);
  }

  /**
   * Reports the close once. A connection that never opened reports it a turn later, as a browser
   * does, so a listener added just after the constructor still hears it.
   */
  private finish(code: number, reason: string, wasClean: boolean): void {
    if (this.done) return;
    this.settle();
    this.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }));
  }
}

/** The bytes of a typed array as an ArrayBuffer of their own. */
function plainArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.length);
  const out = new Uint8Array(copy);
  for (let i = 0; i < bytes.length; i++) out[i] = bytes[i];
  return copy;
}

registerNetwork("WebSocket", WebSocket);
