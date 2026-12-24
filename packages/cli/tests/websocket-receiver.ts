// The WebSocket receiver (runtime/websocket-receiver.ts) on its own: the bytes a server's frames
// arrive in, from one-byte headers to coalesced frames, the caps that fail a connection from the
// header alone, and the UTF-8 and close-payload checks that go with them. Pure Node, no socket.
//   npm test

import { MAX_FRAME_BYTES, MAX_MESSAGE_BYTES, WebSocketReceiver } from "../runtime/websocket-receiver.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** One event a receiver reported, flattened so a check can compare it. */
interface Reported {
  kind: string;
  size: number;
  text: string;
  bytes: Uint8Array | null;
}

function sinkFor(log: Reported[]): any {
  const push = (kind: string, size: number, text: string, bytes: Uint8Array | null): void => {
    log.push({ kind, size, text, bytes });
  };
  return {
    text: (value: string): void => { push("text", value.length, value, null); },
    binary: (payload: Uint8Array): void => { push("binary", payload.length, "", payload); },
    ping: (payload: Uint8Array): void => { push("ping", payload.length, "", payload); },
    pong: (payload: Uint8Array): void => { push("pong", payload.length, "", payload); },
    close: (code: number, reason: string): void => { push("close", code, reason, null); },
    fail: (code: number): void => { push("fail", code, "", null); },
  };
}

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i];
  for (let i = 0; i < b.length; i++) out[a.length + i] = b[i];
  return out;
}

function same(a: Uint8Array | null, b: Uint8Array): boolean {
  if (a === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A server frame: unmasked, with the shortest length form. */
function frame(opcode: number, payload: Uint8Array, fin: boolean = true): Uint8Array {
  const len = payload.length;
  const headLen = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = new Uint8Array(headLen + len);
  out[0] = (fin ? 0x80 : 0x00) | opcode;
  if (len < 126) {
    out[1] = len;
  } else if (len < 65536) {
    out[1] = 126;
    out[2] = (len >>> 8) & 0xff;
    out[3] = len & 0xff;
  } else {
    out[1] = 127;
    let n = len;
    for (let i = 0; i < 8; i++) {
      out[9 - i] = n % 256;
      n = Math.floor(n / 256);
    }
  }
  for (let i = 0; i < len; i++) out[headLen + i] = payload[i];
  return out;
}

/** A header written by hand, so a malformed one can be fed. */
function header(b0: number, b1: number, ext: number[] = []): Uint8Array {
  const out = new Uint8Array(2 + ext.length);
  out[0] = b0;
  out[1] = b1;
  for (let i = 0; i < ext.length; i++) out[2 + i] = ext[i];
  return out;
}

/** A 64-bit length header for `value`. */
function header64(b0: number, value: number): Uint8Array {
  const ext: number[] = [];
  let n = value;
  for (let i = 0; i < 8; i++) {
    ext.unshift(n % 256);
    n = Math.floor(n / 256);
  }
  return header(b0, 127, ext);
}

function fail(receiver: WebSocketReceiver, code: number, log: Reported[], name: string): void {
  check(name, log.length === 1 && log[0].kind === "fail" && log[0].size === code,
    log.map((e) => e.kind + ":" + e.size).join(","));
  void receiver;
}

// A frame whose header arrives one byte at a time, and two frames that arrive together.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  const wire = frame(0x1, utf8("hello"));
  for (let i = 0; i < wire.length; i++) r.feed(wire.subarray(i, i + 1));
  check("a header split byte by byte still delivers the message",
    log.length === 1 && log[0].kind === "text" && log[0].text === "hello", JSON.stringify(log));
}

{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(concat(concat(frame(0x1, utf8("one")), frame(0x2, new Uint8Array([1, 2]))), frame(0x1, utf8("two"))));
  check("coalesced frames arrive in order",
    log.length === 3 && log[0].text === "one" && log[1].kind === "binary" && log[1].size === 2 && log[2].text === "two",
    JSON.stringify(log));
}

// A large message in two fragments, fed in small pieces: exact bytes, and linear copying.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  const size = 200000;
  const payload = new Uint8Array(size);
  for (let i = 0; i < size; i++) payload[i] = i & 0xff;
  const wire = concat(frame(0x2, payload.subarray(0, 100000), false), frame(0x0, payload.subarray(100000), true));
  for (let at = 0; at < wire.length; at += 777) r.feed(wire.subarray(at, Math.min(at + 777, wire.length)));
  check("a fragmented message arrives whole",
    log.length === 1 && log[0].kind === "binary" && log[0].size === size && same(log[0].bytes, payload),
    JSON.stringify(log.map((e) => e.kind + ":" + e.size)));
  check("the bytes copied stay linear", r.bytesCopied <= 4 * wire.length, r.bytesCopied + " for " + wire.length);
}

// Empty continuations add no room to the message being assembled.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x1, utf8("ab"), false));
  const capacity = r.messageCapacity;
  r.feed(frame(0x0, new Uint8Array(0), false));
  r.feed(frame(0x0, new Uint8Array(0), false));
  check("an empty continuation keeps the assembled buffer", r.messageCapacity === capacity, capacity + " -> " + r.messageCapacity);
  r.feed(frame(0x0, utf8("c"), true));
  check("the message still completes after empty continuations", log.length === 1 && log[0].text === "abc", JSON.stringify(log));
}

// The caps, at the frame and the message, with small limits so the boundary is exact.
{
  const exact: Reported[] = [];
  const a = new WebSocketReceiver(sinkFor(exact), 64, 128);
  a.feed(frame(0x2, new Uint8Array(64)));
  check("a frame of exactly the cap passes", exact.length === 1 && exact[0].kind === "binary" && exact[0].size === 64,
    JSON.stringify(exact.map((e) => e.kind + ":" + e.size)));

  const over: Reported[] = [];
  const b = new WebSocketReceiver(sinkFor(over), 64, 128);
  b.feed(header(0x82, 65));
  check("a frame one byte over the cap fails with 1009", over.length === 1 && over[0].kind === "fail" && over[0].size === 1009,
    JSON.stringify(over));
  check("an over-cap frame stages no payload", b.bytesCopied === 2, String(b.bytesCopied));

  const whole: Reported[] = [];
  const c = new WebSocketReceiver(sinkFor(whole), 64, 128);
  c.feed(frame(0x2, new Uint8Array(64), false));
  c.feed(frame(0x0, new Uint8Array(64), true));
  check("a message of exactly the cap passes", whole.length === 1 && whole[0].kind === "binary" && whole[0].size === 128,
    JSON.stringify(whole.map((e) => e.kind + ":" + e.size)));

  // A second fragment that is a valid frame but pushes the message past its cap.
  const tooBig: Reported[] = [];
  const d = new WebSocketReceiver(sinkFor(tooBig), 100, 150);
  d.feed(frame(0x2, new Uint8Array(100), false));
  const beforeSecond = d.bytesCopied;
  d.feed(header(0x80, 51));
  check("a message one byte over the cap fails with 1009",
    tooBig.length === 1 && tooBig[0].kind === "fail" && tooBig[0].size === 1009, JSON.stringify(tooBig));
  check("an over-cap continuation stages no payload", d.bytesCopied === beforeSecond + 2,
    String(d.bytesCopied - beforeSecond));
}

// The documented limits: the frame and message caps the receiver ships with are 128 MiB each, so a
// change to either constant shows up here instead of only in the documentation.
{
  const cap = 128 * 1024 * 1024;
  check("the frame cap is the documented 128 MiB", MAX_FRAME_BYTES === cap, String(MAX_FRAME_BYTES));
  check("the message cap is the documented 128 MiB", MAX_MESSAGE_BYTES === cap, String(MAX_MESSAGE_BYTES));
}

// The default caps answer from the header, with no body behind it.
{
  const overFrame: Reported[] = [];
  const a = new WebSocketReceiver(sinkFor(overFrame));
  a.feed(header64(0x82, MAX_FRAME_BYTES + 1));
  check("a header one byte over the frame cap fails with 1009",
    overFrame.length === 1 && overFrame[0].kind === "fail" && overFrame[0].size === 1009, JSON.stringify(overFrame));
  check("the frame cap failure stages only the header", a.bytesCopied === 10, String(a.bytesCopied));

  const overMessage: Reported[] = [];
  const b = new WebSocketReceiver(sinkFor(overMessage));
  b.feed(header64(0x82, MAX_MESSAGE_BYTES + 1));
  check("a header one byte over the message cap fails with 1009",
    overMessage.length === 1 && overMessage[0].kind === "fail" && overMessage[0].size === 1009, JSON.stringify(overMessage));

  // The cap is inclusive: a length of exactly the cap is read, whatever comes past it does not.
  const atCap: Reported[] = [];
  const c = new WebSocketReceiver(sinkFor(atCap));
  c.feed(header64(0x82, MAX_MESSAGE_BYTES));
  check("a header of exactly the message cap is accepted",
    atCap.length === 0 && c.bytesCopied === 10, JSON.stringify(atCap) + " " + c.bytesCopied);
}

// A 20 MiB message, the size a browser's WebSocket carries, passes the default caps intact.
{
  const size = 20 * 1024 * 1024;
  const payload = new Uint8Array(size);
  for (let i = 0; i < size; i++) payload[i] = i & 0xff;

  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  const wire = frame(0x2, payload);
  for (let at = 0; at < wire.length; at += 1 << 20) r.feed(wire.subarray(at, Math.min(at + (1 << 20), wire.length)));
  check("a 20 MiB message passes the default caps whole",
    log.length === 1 && log[0].kind === "binary" && log[0].size === size && same(log[0].bytes, payload),
    JSON.stringify(log.map((e) => e.kind + ":" + e.size)));
  check("the 20 MiB message's copying stays linear", r.bytesCopied <= 4 * wire.length, r.bytesCopied + " for " + wire.length);
}

// The same 20 MiB message in two fragments, fed in pieces that split its headers as well.
{
  const size = 20 * 1024 * 1024;
  const payload = new Uint8Array(size);
  for (let i = 0; i < size; i++) payload[i] = (i * 7) & 0xff;
  const half = size / 2;

  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  const wire = concat(frame(0x2, payload.subarray(0, half), false), frame(0x0, payload.subarray(half), true));
  for (let at = 0; at < wire.length; at += 65521) r.feed(wire.subarray(at, Math.min(at + 65521, wire.length)));
  check("a fragmented 20 MiB message passes the default caps whole",
    log.length === 1 && log[0].kind === "binary" && log[0].size === size && same(log[0].bytes, payload),
    JSON.stringify(log.map((e) => e.kind + ":" + e.size)));
  check("the fragmented 20 MiB message's copying stays linear", r.bytesCopied <= 4 * wire.length,
    r.bytesCopied + " for " + wire.length);
}

// A 100 MiB message, the size Chrome delivers intact, passes the default caps. The receiver's caps
// were 64 MiB, which closed such a message with 1009.
{
  const size = 100 * 1024 * 1024;
  const step = 1 << 20;
  // Every chunk's bytes carry its ordinal, so a chunk read twice, substituted or out of order lands
  // wrong in the assembled payload.
  const byteAt = (pos: number): number => (pos + Math.floor(pos / step)) & 0xff;
  const chunk = new Uint8Array(step);
  const chunkAt = (at: number, len: number): Uint8Array => {
    for (let i = 0; i < len; i++) chunk[i] = byteAt(at + i);
    return chunk.subarray(0, len);
  };

  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header64(0x82, size));
  for (let at = 0; at < size; at += step) r.feed(chunkAt(at, Math.min(step, size - at)));
  const got = log.length === 1 && log[0].kind === "binary" ? log[0].bytes : null;
  let whole = got !== null && got.length === size;
  for (let at = 0; whole && at < size; at += step) {
    for (let i = 0; i < step && at + i < size; i++) {
      if (got![at + i] !== byteAt(at + i)) {
        whole = false;
        break;
      }
    }
  }
  check("a 100 MiB message passes the default caps whole", whole,
    JSON.stringify(log.map((e) => e.kind + ":" + e.size)));
  check("the 100 MiB message's copying stays linear", r.bytesCopied <= 4 * (size + 10),
    r.bytesCopied + " for " + (size + 10));
}

// Malformed lengths, reserved bits, masks and opcodes.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x81, 126, [0, 100]));
  fail(r, 1002, log, "a 16-bit length that could be 7-bit is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header64(0x81, 1000));
  fail(r, 1002, log, "a 64-bit length that could be 16-bit is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x81, 127, [0x80, 0, 0, 0, 0, 0, 0, 0]));
  fail(r, 1002, log, "a 64-bit length with its high bit set is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0xC1, 0));
  fail(r, 1002, log, "a reserved bit is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x81, 0x80));
  fail(r, 1002, log, "a masked server frame is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x83, 0));
  fail(r, 1002, log, "an unknown data opcode is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x8B, 0));
  fail(r, 1002, log, "an unknown control opcode is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x09, 0));
  fail(r, 1002, log, "a fragmented ping is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x89, 126, [0, 126]));
  fail(r, 1002, log, "a control frame over 125 bytes is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0x80, 0));
  fail(r, 1002, log, "a continuation with nothing to continue is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x1, utf8("a"), false));
  const before = log.length;
  r.feed(header(0x81, 1, []));
  check("a new data frame during fragmentation is rejected",
    log.length === before + 1 && log[log.length - 1].kind === "fail" && log[log.length - 1].size === 1002,
    JSON.stringify(log));
}

// A ping between fragments leaves the message being assembled alone, and a code point split across
// fragments still decodes.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  const emoji = utf8("😀");
  r.feed(frame(0x1, emoji.subarray(0, 2), false));
  r.feed(frame(0x9, utf8("p")));
  r.feed(frame(0x0, emoji.subarray(2), true));
  check("a ping between fragments does not disturb the message",
    log.length === 2 && log[0].kind === "ping" && log[1].kind === "text" && log[1].text === "😀", JSON.stringify(log));
}

// The text and close payloads are checked where they complete.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x1, new Uint8Array([0xff, 0xfe])));
  fail(r, 1007, log, "invalid UTF-8 in a text message is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x8, new Uint8Array([0x03])));
  fail(r, 1002, log, "a one-byte close payload is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x8, new Uint8Array([0x03, 0xed])));
  fail(r, 1002, log, "a close code the wire may not carry is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x8, new Uint8Array([0x03, 0xed, 0xff])));
  fail(r, 1002, log, "a close code the wire may not carry with a reason is rejected");
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x8, new Uint8Array([0x0f, 0xa0, 0x62, 0x79, 0x65])));
  check("a close frame reports its code and reason",
    log.length === 1 && log[0].kind === "close" && log[0].size === 4000 && log[0].text === "bye", JSON.stringify(log));
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x8, new Uint8Array(0)));
  check("an empty close frame reports 1005",
    log.length === 1 && log[0].kind === "close" && log[0].size === 1005, JSON.stringify(log));
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x8, new Uint8Array([0x03, 0xe8, 0xff])));
  fail(r, 1007, log, "invalid UTF-8 in a close reason is rejected");
}

// A failed receiver stops reading until it is reset.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(header(0xC1, 0));
  r.feed(frame(0x1, utf8("later")));
  check("a failed receiver reads nothing more", log.length === 1 && log[0].kind === "fail", JSON.stringify(log));
  r.reset();
  r.feed(frame(0x1, utf8("fresh")));
  check("a reset receiver reads again", log.length === 2 && log[1].kind === "text" && log[1].text === "fresh", JSON.stringify(log));
}

// A close frame ends the stream: bytes behind it in the same chunk are never read, and the room the
// message buffer had is released once a large message has been handed over.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(concat(frame(0x8, new Uint8Array([0x03, 0xe8])), frame(0x1, utf8("after"))));
  check("bytes after a close frame are not read",
    log.length === 1 && log[0].kind === "close" && log[0].size === 1000, JSON.stringify(log));
  check("the bytes after a close frame are not copied", r.bytesCopied === 4, String(r.bytesCopied));
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  const size = 70000;
  r.feed(frame(0x2, new Uint8Array(size)));
  check("a large message is delivered whole", log.length === 1 && log[0].kind === "binary" && log[0].size === size,
    JSON.stringify(log.map((e) => e.kind + ":" + e.size)));
  check("a large message leaves no buffer behind", r.messageCapacity === 0, String(r.messageCapacity));
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(frame(0x1, utf8("half"), false));
  r.reset();
  check("a reset drops the assembled buffer", r.messageCapacity === 0, String(r.messageCapacity));
}

// The upgrade's head bytes are fed like any other chunk, so a frame that fails the connection can
// arrive with the handshake itself.
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(concat(frame(0x1, utf8("hi")), header64(0x82, MAX_FRAME_BYTES + 1)));
  check("a head carrying a frame and an over-cap header fails with 1009",
    log.length === 2 && log[0].kind === "text" && log[1].kind === "fail" && log[1].size === 1009, JSON.stringify(log));
}
{
  const log: Reported[] = [];
  const r = new WebSocketReceiver(sinkFor(log));
  r.feed(concat(frame(0x1, utf8("hi")), header(0xC1, 0)));
  check("a head carrying a reserved bit fails with 1002",
    log.length === 2 && log[0].kind === "text" && log[1].kind === "fail" && log[1].size === 1002, JSON.stringify(log));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
