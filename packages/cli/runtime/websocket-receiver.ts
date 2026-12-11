// A server's WebSocket frames, reassembled into whole messages. The receiver is transport-free: the
// socket hands it the bytes that arrived, in whatever pieces they did, and it reports the messages,
// control frames and protocol failures it finds.
//
// A frame is staged once. Its header sits in a fixed ten-byte buffer until its length is known, a
// control frame's payload sits in one 125-byte buffer, and a message's bytes are appended into one
// buffer that grows geometrically from the bytes actually received. Nothing a frame advertises sizes
// an allocation: a declared length is checked against the caps here, at the header, before a payload
// byte is copied, and an over-cap frame fails with 1009 there.
//
// The caps are the largest frame and the largest whole message this runtime carries, 128 MiB each:
// room for the large payloads a browser's WebSocket delivers (a 100 MiB message among them), while
// one peer's staging stays within a few hundred MiB rather than growing to gigabytes. A header that
// advertises more than the caps, or a saturated 64-bit length, still fails from the header alone,
// before anything is allocated; staging for an unfinished message grows only with the bytes that
// actually arrived and never past the caps.

export const MAX_FRAME_BYTES = 128 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 128 * 1024 * 1024;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xA;

/** The largest value a 64-bit length field can hold, as a number, for a length that saturates. */
const LENGTH_SATURATED = 9007199254740991;

/** What a receiver reports as it reads. */
export interface WebSocketReceiverSink {
  /** A whole text message, already checked as UTF-8. */
  text(value: string): void;
  /** A whole binary message, in a buffer of its own. */
  binary(payload: Uint8Array): void;
  ping(payload: Uint8Array): void;
  pong(payload: Uint8Array): void;
  /** The peer's close frame: 1005 when it carried no code. */
  close(code: number, reason: string): void;
  /** The connection failed locally, with the close code the failure would be reported as. */
  fail(code: number): void;
}

/** Whether a close code may appear in a close frame a peer sends (RFC 6455 §7.4.1). */
function receivableCloseCode(code: number): boolean {
  if (code >= 1000 && code <= 1003) return true;
  if (code >= 1007 && code <= 1014) return true;
  if (code >= 3000 && code <= 4999) return true;
  return false;
}

/** The UTF-8 text of bytes, or null when they aren't valid UTF-8. */
function decodeExact(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (e) {
    return null;
  }
}

export class WebSocketReceiver {
  private sink: WebSocketReceiverSink;
  private maxFrameBytes: number;
  private maxMessageBytes: number;

  /** The header being staged; a frame's header is 2, 4 or 10 bytes. */
  private header: Uint8Array = new Uint8Array(10);
  private headerLen: number = 0;

  /** The frame whose payload is being read. */
  private frameFin: boolean = false;
  private frameOpcode: number = 0;
  private payloadRemaining: number = 0;
  private payloadIsControl: boolean = false;
  private controlBuf: Uint8Array = new Uint8Array(125);
  private controlLen: number = 0;

  /** The fragmented message being assembled. */
  private message: Uint8Array = new Uint8Array(0);
  private messageLen: number = 0;
  private messageOpcode: number = 0;
  private messageActive: boolean = false;

  /** Every byte copied into a staging buffer or re-copied by a growth, for a test to read. */
  bytesCopied: number = 0;

  /** Whether a protocol failure has stopped the connection until reset(). */
  private failed: boolean = false;
  /** Whether the peer's close frame has ended the stream. */
  private stopped: boolean = false;

  constructor(sink: WebSocketReceiverSink, maxFrameBytes: number = MAX_FRAME_BYTES,
    maxMessageBytes: number = MAX_MESSAGE_BYTES) {
    this.sink = sink;
    this.maxFrameBytes = maxFrameBytes;
    this.maxMessageBytes = maxMessageBytes;
  }

  /** The room the assembled message has, so a test can see an empty fragment add none. */
  get messageCapacity(): number {
    return this.message.length;
  }

  /** Feeds the bytes a socket delivered, in whatever pieces it delivered them. */
  feed(bytes: Uint8Array): void {
    if (this.failed || this.stopped) return;
    let at = 0;
    while (at < bytes.length) {
      if (this.payloadRemaining > 0) {
        const next = this.takePayload(bytes, at);
        if (next < 0) return;
        at = next;
        continue;
      }
      // Stage the header: two bytes say how long it is, then it is copied to that length.
      while (this.headerLen < 2 && at < bytes.length) this.header[this.headerLen++] = bytes[at++];
      if (this.headerLen < 2) return;
      const need = this.headerLength();
      while (this.headerLen < need && at < bytes.length) this.header[this.headerLen++] = bytes[at++];
      if (this.headerLen < need) return;
      this.bytesCopied += this.headerLen;
      const started = this.startFrame();
      this.headerLen = 0;
      if (!started) return;
      if (this.payloadRemaining === 0 && !this.finishFrame()) return;
    }
  }

  /** Forgets every staged byte and buffer, leaving the receiver ready for a new connection. */
  reset(): void {
    this.headerLen = 0;
    this.frameFin = false;
    this.frameOpcode = 0;
    this.payloadRemaining = 0;
    this.payloadIsControl = false;
    this.controlLen = 0;
    this.message = new Uint8Array(0);
    this.messageLen = 0;
    this.messageOpcode = 0;
    this.messageActive = false;
    this.failed = false;
    this.stopped = false;
  }

  /** How many bytes this header takes, from the second byte's length field. */
  private headerLength(): number {
    const len7 = this.header[1] & 0x7f;
    if (len7 === 126) return 4;
    if (len7 === 127) return 10;
    return 2;
  }

  /** Validates the staged header and prepares the frame's payload; false when it failed. */
  private startFrame(): boolean {
    const b0 = this.header[0];
    const b1 = this.header[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    if (rsv !== 0) return this.reject(1002);
    if (masked) return this.reject(1002);
    if (length === 126) {
      length = (this.header[2] << 8) | this.header[3];
      // The shortest form has to be used, so a value a 7-bit field could carry is malformed.
      if (length < 126) return this.reject(1002);
    } else if (length === 127) {
      if ((this.header[2] & 0x80) !== 0) return this.reject(1002);
      if (this.header[2] !== 0 || this.header[3] !== 0) {
        // Past 2^48 the value is far beyond every cap; it saturates rather than losing precision.
        length = LENGTH_SATURATED;
      } else {
        length = 0;
        for (let i = 4; i < 10; i++) length = length * 256 + this.header[i];
      }
      if (length < 65536) return this.reject(1002);
    }
    const control = opcode >= 0x8;
    if (control) {
      if (opcode !== OP_CLOSE && opcode !== OP_PING && opcode !== OP_PONG) return this.reject(1002);
      // A control frame is never fragmented and never carries more than 125 bytes.
      if (!fin || length > 125) return this.reject(1002);
    } else {
      if (opcode !== OP_CONTINUATION && opcode !== OP_TEXT && opcode !== OP_BINARY) return this.reject(1002);
      if (opcode === OP_CONTINUATION && !this.messageActive) return this.reject(1002);
      if (opcode !== OP_CONTINUATION && this.messageActive) return this.reject(1002);
      if (length > this.maxFrameBytes) return this.reject(1009);
      if (length > this.maxMessageBytes - this.messageLen) return this.reject(1009);
      if (opcode !== OP_CONTINUATION) {
        this.messageActive = true;
        this.messageOpcode = opcode;
      }
    }
    this.frameFin = fin;
    this.frameOpcode = opcode;
    this.payloadIsControl = control;
    this.payloadRemaining = length;
    this.controlLen = 0;
    return true;
  }

  /** Copies as much of the frame's payload as the bytes hold; -1 once the connection failed. */
  private takePayload(bytes: Uint8Array, at: number): number {
    const take = Math.min(this.payloadRemaining, bytes.length - at);
    if (take > 0) {
      if (this.payloadIsControl) {
        for (let i = 0; i < take; i++) this.controlBuf[this.controlLen + i] = bytes[at + i];
        this.controlLen += take;
      } else {
        this.grow(this.messageLen + take);
        for (let i = 0; i < take; i++) this.message[this.messageLen + i] = bytes[at + i];
        this.messageLen += take;
      }
      this.bytesCopied += take;
      this.payloadRemaining -= take;
      at += take;
    }
    if (this.payloadRemaining === 0 && !this.finishFrame()) return -1;
    return at;
  }

  /** Sizes the message buffer for `needed` bytes, doubling and never past the message cap. */
  private grow(needed: number): void {
    const capacity = this.message.length;
    if (needed <= capacity) return;
    let next = capacity === 0 ? 4096 : capacity;
    while (next < needed) next = next * 2;
    if (next > this.maxMessageBytes) next = this.maxMessageBytes;
    const grown = new Uint8Array(next);
    for (let i = 0; i < this.messageLen; i++) grown[i] = this.message[i];
    this.bytesCopied += this.messageLen;
    this.message = grown;
  }

  /** Reports the frame whose payload just ended; false when it failed the connection. */
  private finishFrame(): boolean {
    if (this.payloadIsControl) {
      const opcode = this.frameOpcode;
      this.payloadIsControl = false;
      this.frameOpcode = 0;
      if (opcode === OP_CLOSE) return this.finishClose();
      if (opcode === OP_PING) {
        this.sink.ping(this.controlCopy());
        return true;
      }
      this.sink.pong(this.controlCopy());
      return true;
    }
    if (!this.frameFin) return true;
    const kind = this.messageOpcode;
    const length = this.messageLen;
    // The message is handed over in a buffer of exactly its own bytes: no spare capacity and no
    // storage the next message will reuse.
    const exact = new Uint8Array(length);
    for (let i = 0; i < length; i++) exact[i] = this.message[i];
    this.bytesCopied += length;
    this.messageActive = false;
    this.messageOpcode = 0;
    this.messageLen = 0;
    if (kind === OP_TEXT) {
      const value = decodeExact(exact);
      if (value === null) return this.reject(1007);
      this.sink.text(value);
    } else {
      this.sink.binary(exact);
    }
    // A single large message does not leave its room behind on an idle connection.
    if (this.message.length > 65536) this.message = new Uint8Array(0);
    return true;
  }

  /** A control frame's payload, in a buffer of its own. */
  private controlCopy(): Uint8Array {
    const bytes = new Uint8Array(this.controlLen);
    for (let i = 0; i < this.controlLen; i++) bytes[i] = this.controlBuf[i];
    this.controlLen = 0;
    return bytes;
  }

  /** The peer's close frame: its code and reason, both checked. The stream ends there, so bytes
   *  behind it in the same chunk are never read. */
  private finishClose(): boolean {
    const length = this.controlLen;
    this.controlLen = 0;
    if (length === 0) {
      this.stopped = true;
      this.sink.close(1005, "");
      return false;
    }
    if (length === 1) return this.reject(1002);
    const code = (this.controlBuf[0] << 8) | this.controlBuf[1];
    if (!receivableCloseCode(code)) return this.reject(1002);
    const why = new Uint8Array(length - 2);
    for (let i = 2; i < length; i++) why[i - 2] = this.controlBuf[i];
    const reason = decodeExact(why);
    if (reason === null) return this.reject(1007);
    this.stopped = true;
    this.sink.close(code, reason);
    return false;
  }

  /** Stops the connection with the close code its failure is reported as; false for a chain. */
  private reject(code: number): boolean {
    if (this.failed) return false;
    this.failed = true;
    this.headerLen = 0;
    this.payloadRemaining = 0;
    this.payloadIsControl = false;
    this.controlLen = 0;
    this.message = new Uint8Array(0);
    this.messageLen = 0;
    this.messageOpcode = 0;
    this.messageActive = false;
    this.sink.fail(code);
    return false;
  }
}
