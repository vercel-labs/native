// The File System Access API: the pickers, the file and folder handles they return, and the
// writable stream a handle opens. Chrome is the reference for every member and its output.
//
// A handle is not a path a page holds: it is an entry as the operating system opens it. A folder
// handle keeps the identity (device and inode, or volume and file index) of the folder it was made
// for, and reaches every child from that folder: the picker's folder is opened by the path it
// answered, and a child is opened from its parent's descriptor without following a link at any
// step. Every enumeration, read, create, rename and removal goes through those descriptors, and an
// entry that is no longer the one the handle was made for is refused rather than used. A folder,
// or any ancestor of one, replaced by a link or another folder after the user chose it therefore
// cannot make an operation land in a folder nobody chose. The host calls behind this are
// host/fsa-dir.h.
//
// Nothing here runs until a page opens a picker or walks a handle: an app that does neither takes
// the path it took before the API existed.

import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { Blob, File, consumeUserActivation, hasTransientActivation } from "./dom.ts";
import { fileTypeNamed } from "./file-types.ts";
import { pickDirectory, pickFiles, pickSave } from "./file-picker.ts";

/**
 * The host calls a folder handle makes (host/fsa-dir.c). An opening answers the descriptor, or
 * -status when there is none, and reports the entry's identity through its callback; the calls
 * that work on an entry answer a status. They are declared here, not in runtime/host.ts, so an app
 * that never holds a folder handle doesn't reference them and the build doesn't link their host
 * code.
 */
export declare function hostFsaOpenDir(path: string, report: (id: string) => void): number;
export declare function hostFsaOpenEntry(dirfd: number, name: string, directory: number,
  report: (id: string) => void): number;
export declare function hostFsaStat(dirfd: number, name: string, report: (text: string) => void): number;
export declare function hostFsaCreate(dirfd: number, name: string, report: (id: string) => void): number;
export declare function hostFsaList(dirfd: number, report: (entry: string) => void): number;
export declare function hostFsaMkdir(dirfd: number, name: string): number;
export declare function hostFsaRemove(dirfd: number, name: string, recursive: number): number;
export declare function hostFsaRead(dirfd: number, name: string, identity: string,
  report: (bytes: Uint8Array) => void): number;
export declare function hostFsaWrite(dirfd: number, name: string, partial: string, identity: string,
  bytes: Uint8Array): number;
export declare function hostFsaClose(fd: number): void;

/** The entry was opened, or the operation finished (host/fsa-dir.h names the conditions). */
const OK = 0;
/** Nothing at the name. */
const NOT_FOUND = 1;
/** An entry of the other type. */
const TYPE = 2;
/** The entry is there and may not be made or removed. */
const EXISTS = 3;
/** The system refused the operation. */
const DENIED = 4;
/** The entry is no longer the one the handle was made for. */
const CHANGED = 5;

/** The owner a member call names in its error, as Chrome's errors name it. */
const DIRECTORY = "FileSystemDirectoryHandle";
const FILE = "FileSystemFileHandle";
const STREAM = "FileSystemWritableFileStream";

/** An error as Chrome raises it for a member: the DOMException's name first, then what failed. */
function domError(name: string, member: string, owner: string, text: string): Error {
  return new Error(name + ": Failed to execute '" + member + "' on '" + owner + "': " + text);
}

/** The DOMException name a host status reports, or `fallback` for a condition of this member's
 *  own: a name that is gone is not found, and a handle whose entry changed is refused as one. */
function statusName(status: number, fallback: string): string {
  if (status === NOT_FOUND || status === CHANGED) return "NotFoundError";
  if (status === TYPE) return "TypeMismatchError";
  if (status === EXISTS) return "InvalidModificationError";
  if (status === DENIED) return "NotAllowedError";
  return fallback;
}

/** The last segment of a path, "/" or "\\" separated: the file or folder's own name. */
function baseNameOf(path: string): string {
  let cut = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    const c = path[i];
    if (c === "/" || c === "\\") { cut = i; break; }
  }
  const name = cut < 0 ? path : path.slice(cut + 1);
  return name === "" ? path : name;
}

/** What the pickers' permission queries answer: a desktop app the user started has it. */
const GRANTED = "granted";

/** A browser's abort: a picker the user dismissed, or a handle that was closed. */
function abortError(message: string): Error {
  return new Error("AbortError: " + message);
}

/** A name an entry may have: one path segment, never one that walks up or names the folder. */
function entryName(value: any): string {
  const name = String(value);
  if (name === "" || name === "." || name === ".." || name.indexOf("/") >= 0 ||
    name.indexOf("\\") >= 0 || name.indexOf("\u0000") >= 0) {
    throw new Error("TypeError: A name must be a valid path segment: not empty, not '.' or '..', and without a slash.");
  }
  return name;
}

/** An entry a folder reported: what kind it is, the identity it was read as, and its own name. */
interface Entry {
  /** "f" for a regular file, "d" for a folder; a link ("l") or anything else is never handed on. */
  kind: string;
  identity: string;
  name: string;
}

/** One entry of a listing ("kind identity name"): the name may hold spaces, the two before the
 *  first one may not. */
function listedEntry(text: string): Entry | null {
  const cut = text.indexOf(" ");
  if (text.length < cut + 2 || cut < 2) return null;
  return { kind: text[0], identity: text.slice(1, cut), name: text.slice(cut + 1) };
}

/** What a folder reported about one entry ("kind identity size mtime"). */
interface EntryInfo {
  kind: string;
  identity: string;
  size: number;
  /** When it was written, in milliseconds since the epoch, as a File reports it. */
  modified: number;
}

function entryInfo(text: string): EntryInfo {
  const parts = text.split(" ");
  const size = Number(parts[2]);
  const modified = Number(parts[3]);
  return {
    kind: parts[0] === undefined ? "o" : parts[0],
    identity: parts[1] === undefined ? "" : parts[1],
    size: Number.isFinite(size) && size > 0 ? size : 0,
    modified: Number.isFinite(modified) ? modified : 0,
  };
}

/** The bytes of a write's chunk: text, a Blob, or a buffer. */
async function chunkBytes(chunk: any): Promise<Uint8Array> {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  if (chunk instanceof Blob) return new Uint8Array(await chunk.arrayBuffer());
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (chunk !== null && typeof chunk === "object" && typeof (chunk as any).byteLength === "number" &&
    (chunk as any).buffer !== undefined) {
    const view = chunk as any;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  throw new Error("TypeError: Failed to execute 'write' on 'FileSystemWritableFileStream': The chunk is not text, a Blob or a buffer.");
}

/** A file or a folder a page holds: the entry it names, and the identity it was made for. */
export class FileSystemHandle {
  get [Symbol.toStringTag](): string { return "FileSystemHandle"; }
  /** "file" or "directory". */
  readonly kind: string;
  /** The entry's own name. */
  readonly name: string;
  /** Where the entry is, for this runtime's own comparison between handles (isSameEntry, resolve)
   *  and for the source a File names; no operation resolves it. */
  protected path: string;
  /** The operating system's identity for the entry this handle was made for, as the host reports
   *  it ("device:inode", or a Windows file index), or "" when no entry was there when it was made. */
  protected identity: string;

  constructor(kind: string, name: string, path: string, identity: string) {
    this.kind = kind;
    this.name = name;
    this.path = path;
    this.identity = identity;
  }

  /** Whether two handles name the same entry. */
  isSameEntry(other: any): Promise<boolean> {
    return Promise.resolve(other instanceof FileSystemHandle && other.canonicalPath() === this.canonicalPath());
  }

  /** What this handle may do; a picked entry is granted what the picker asked for. */
  queryPermission(options?: any): Promise<string> {
    void options;
    return Promise.resolve(GRANTED);
  }

  /** Asks for permission; the user already chose the entry, so it is granted at once. */
  requestPermission(options?: any): Promise<string> {
    void options;
    return Promise.resolve(GRANTED);
  }

  /** The runtime's own comparison key. */
  canonicalPath(): string {
    return this.path;
  }
}

/**
 * A folder's handle: the entries in it, and the files and folders under it. A folder handle keeps
 * the identity of the folder it was made for and a way back to it — the path a picker answered, or
 * the parent handle and its own name — and every operation opens that folder from there, from its
 * parent's descriptor and without following a link, so the path a page holds is never resolved.
 */
export class FileSystemDirectoryHandle extends FileSystemHandle {
  get [Symbol.toStringTag](): string { return "FileSystemDirectoryHandle"; }
  /** The folder this one was made in, or null for the folder a picker answered. */
  private parent: FileSystemDirectoryHandle | null;

  constructor(name: string, path: string, identity: string, parent: FileSystemDirectoryHandle | null) {
    super("directory", name, path, identity);
    this.parent = parent;
  }

  /** The folder as the host opens it for one operation, which the caller closes. A folder reached
   *  through its parent is opened from the parent's descriptor, so a link or another folder put at
   *  its name since the handle was made is refused rather than followed; the folder a picker
   *  answered is opened by its own path, without following a link at its last segment, and checked
   *  against the identity recorded then, so a folder or an ancestor replaced since is refused. */
  descriptor(member: string): number {
    if (this.parent === null) {
      let id = "";
      const answer = hostFsaOpenDir(this.path, (found: string) => { id = found; });
      if (answer < 0) {
        throw domError(statusName(-answer, "NotFoundError"), member, DIRECTORY, "The folder could not be found.");
      }
      if (this.identity === "") {
        this.identity = id;
      } else if (id !== this.identity) {
        hostFsaClose(answer);
        throw this.changed(member);
      }
      return answer;
    }
    const parent = this.parent.descriptor(member);
    let id = "";
    const answer = hostFsaOpenEntry(parent, this.name, 1, (found: string) => { id = found; });
    hostFsaClose(parent);
    if (answer < 0) {
      throw domError(statusName(-answer, "NotFoundError"), member, DIRECTORY, "The folder could not be found.");
    }
    if (this.identity === "") {
      this.identity = id;
    } else if (id !== this.identity) {
      hostFsaClose(answer);
      throw this.changed(member);
    }
    return answer;
  }

  /** Records the identity of the folder at the name now, for the handle a picker answered. */
  adopt(member: string): void {
    hostFsaClose(this.descriptor(member));
  }

  /** The error a folder that was replaced under its handle raises. */
  changed(member: string): Error {
    return domError("NotFoundError", member, DIRECTORY, "The folder changed after it was opened.");
  }

  /** What the folder at `dir` reports about one entry, or an error when it has none. */
  private info(dir: number, entry: string, member: string): EntryInfo {
    let text = "";
    const status = hostFsaStat(dir, entry, (found: string) => { text = found; });
    if (status !== OK) {
      throw domError(statusName(status, "NotFoundError"), member, DIRECTORY, "The entry could not be found.");
    }
    return entryInfo(text);
  }

  /** The file handle for a child entry, made when `create` asks for a missing one. */
  async getFileHandle(name: any, options?: any): Promise<FileSystemFileHandle> {
    const entry = entryName(name);
    const create = options !== null && options !== undefined && options.create === true;
    const dir = this.descriptor("getFileHandle");
    try {
      for (let attempt = 0; ; attempt++) {
        let text = "";
        const status = hostFsaStat(dir, entry, (found: string) => { text = found; });
        if (status === OK) {
          const info = entryInfo(text);
          if (info.kind === "l") {
            throw domError("NotFoundError", "getFileHandle", DIRECTORY, "The entry is a link.");
          }
          if (info.kind === "d") {
            throw domError("TypeMismatchError", "getFileHandle", DIRECTORY, "The entry is a directory.");
          }
          if (info.kind !== "f") {
            throw domError("NotFoundError", "getFileHandle", DIRECTORY, "The file could not be found.");
          }
          return new FileSystemFileHandle(entry, join(this.path, entry), info.identity, this);
        }
        if (status !== NOT_FOUND || !create) {
          throw domError(statusName(status, "NotFoundError"), "getFileHandle", DIRECTORY,
            "The file could not be found.");
        }
        // The file is made exclusively and without following a link at the name: an entry that
        // appeared since the inspection fails the create instead of being opened and truncated,
        // and the next round then answers for whatever is really there.
        let id = "";
        const made = hostFsaCreate(dir, entry, (found: string) => { id = found; });
        if (made >= 0) {
          hostFsaClose(made);
          return new FileSystemFileHandle(entry, join(this.path, entry), id, this);
        }
        const missed = -made;
        if (missed !== EXISTS || attempt >= 1) {
          throw domError(statusName(missed, "NotAllowedError"), "getFileHandle", DIRECTORY,
            "The file could not be created.");
        }
      }
    } finally {
      hostFsaClose(dir);
    }
  }

  /** The folder handle for a child entry, made when `create` asks for a missing one. */
  async getDirectoryHandle(name: any, options?: any): Promise<FileSystemDirectoryHandle> {
    const entry = entryName(name);
    const create = options !== null && options !== undefined && options.create === true;
    const dir = this.descriptor("getDirectoryHandle");
    try {
      let text = "";
      const status = hostFsaStat(dir, entry, (found: string) => { text = found; });
      if (status === OK) {
        const info = entryInfo(text);
        if (info.kind === "l") {
          throw domError("NotFoundError", "getDirectoryHandle", DIRECTORY, "The entry is a link.");
        }
        if (info.kind === "d") {
          return new FileSystemDirectoryHandle(entry, join(this.path, entry), info.identity, this);
        }
        throw domError("TypeMismatchError", "getDirectoryHandle", DIRECTORY, "The entry is a file.");
      }
      if (status !== NOT_FOUND || !create) {
        throw domError(statusName(status, "NotFoundError"), "getDirectoryHandle", DIRECTORY,
          "The folder could not be found.");
      }
      const missed = hostFsaMkdir(dir, entry);
      if (missed !== OK) {
        throw domError(statusName(missed, "NotAllowedError"), "getDirectoryHandle", DIRECTORY,
          "The folder could not be created.");
      }
      // The made folder's identity is recorded now, from the folder that made it, so the handle
      // names that folder and not whatever a later operation finds at the name.
      let id = "";
      const opened = hostFsaOpenEntry(dir, entry, 1, (found: string) => { id = found; });
      if (opened < 0) {
        throw domError(statusName(-opened, "NotAllowedError"), "getDirectoryHandle", DIRECTORY,
          "The folder could not be created.");
      }
      hostFsaClose(opened);
      return new FileSystemDirectoryHandle(entry, join(this.path, entry), id, this);
    } finally {
      hostFsaClose(dir);
    }
  }

  /** Removes a child entry; a folder with anything in it needs `recursive: true`. */
  async removeEntry(name: any, options?: any): Promise<void> {
    const entry = entryName(name);
    const recursive = options !== null && options !== undefined && options.recursive === true;
    const dir = this.descriptor("removeEntry");
    try {
      const info = this.info(dir, entry, "removeEntry");
      if (info.kind === "l") {
        throw domError("NotFoundError", "removeEntry", DIRECTORY, "The entry is a link.");
      }
      const removed = hostFsaRemove(dir, entry, recursive ? 1 : 0);
      if (removed !== OK) {
        throw domError(statusName(removed, "InvalidModificationError"), "removeEntry", DIRECTORY,
          "The entry could not be removed.");
      }
    } finally {
      hostFsaClose(dir);
    }
  }

  /** The path from this folder to a handle under it, or null for one outside it. */
  resolve(possibleDescendant: any): Promise<string[] | null> {
    if (!(possibleDescendant instanceof FileSystemHandle)) {
      return Promise.reject(new Error("TypeError: Failed to execute 'resolve' on 'FileSystemDirectoryHandle': The argument is not a FileSystemHandle."));
    }
    // Windows hands paths with backslashes; the comparison and the answer use "/".
    const root = this.path.split("\\").join("/");
    const target = possibleDescendant.canonicalPath().split("\\").join("/");
    if (target === root) return Promise.resolve([]);
    const prefix = root.endsWith("/") ? root : root + "/";
    if (!target.startsWith(prefix)) return Promise.resolve(null);
    return Promise.resolve(target.slice(prefix.length).split("/"));
  }

  /** The entries' names, in order. */
  keys(): any {
    return new DirectoryIterator(this, 0);
  }

  /** The entries' handles, in order. */
  values(): any {
    return new DirectoryIterator(this, 1);
  }

  /** Each entry as [name, handle], in order. */
  entries(): any {
    return new DirectoryIterator(this, 2);
  }

  /** The same as entries(), which is what `for await` over a folder walks. */
  [Symbol.asyncIterator](): any {
    return new DirectoryIterator(this, 2);
  }
}

/**
 * The entries of a folder, one at a time: `mode` picks names (0), handles (1) or pairs (2). The
 * entries are read once, when the first one is asked for, through the folder's own descriptor, so
 * a walk sees the folder as it was when it started and can never list what a link put at an entry
 * names. It is its own async iterator, which is what `for await` over a folder walks.
 */
class DirectoryIterator {
  private dir: FileSystemDirectoryHandle;
  private mode: number;
  private found: Entry[] | null = null;
  private at = 0;

  constructor(dir: FileSystemDirectoryHandle, mode: number) {
    this.dir = dir;
    this.mode = mode;
  }

  [Symbol.asyncIterator](): DirectoryIterator {
    return this;
  }

  /** The member this walk is the iterator of, as a diagnostic names it. */
  private member(): string {
    return this.mode === 0 ? "keys" : this.mode === 1 ? "values" : "entries";
  }

  async next(): Promise<any> {
    if (this.found === null) {
      const member = this.member();
      const dir = this.dir.descriptor(member);
      const found: Entry[] = [];
      let status = OK;
      try {
        status = hostFsaList(dir, (entry: string) => {
          const parsed = listedEntry(entry);
          if (parsed !== null) found.push(parsed);
        });
      } finally {
        hostFsaClose(dir);
      }
      if (status !== OK) {
        throw domError(statusName(status, "NotFoundError"), member, DIRECTORY,
          "The folder's entries could not be read.");
      }
      found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      this.found = found;
    }
    const list = this.found;
    if (this.at >= list.length) return { value: undefined, done: true };
    const entry = list[this.at++];
    if (this.mode === 0) return { value: entry.name, done: false };
    const path = join(this.dir.canonicalPath(), entry.name);
    const handle = entry.kind === "d"
      ? new FileSystemDirectoryHandle(entry.name, path, entry.identity, this.dir)
      : new FileSystemFileHandle(entry.name, path, entry.identity, this.dir);
    if (this.mode === 1) return { value: handle, done: false };
    return { value: [entry.name, handle], done: false };
  }
}

/**
 * A file's handle: its File, and a stream that writes it atomically — the bytes go to a sibling
 * file and are renamed over the original when the stream closes, as Chrome's do. Every read and
 * write reaches the file from the folder it is in, and refuses an entry that is no longer the one
 * the handle was made for.
 */
export class FileSystemFileHandle extends FileSystemHandle {
  get [Symbol.toStringTag](): string { return "FileSystemFileHandle"; }
  /** The folder this file is in. */
  private dir: FileSystemDirectoryHandle;

  constructor(name: string, path: string, identity: string, dir: FileSystemDirectoryHandle) {
    super("file", name, path, identity);
    this.dir = dir;
  }

  /** Records the identity of the entry at the name now, for a handle a picker or a drop made:
   *  nothing is recorded when there is nothing there yet, as for a save target. */
  adopt(member: string): void {
    const dir = this.dir.descriptor(member);
    try {
      let text = "";
      const status = hostFsaStat(dir, this.name, (found: string) => { text = found; });
      if (status !== OK) return;
      const info = entryInfo(text);
      if (info.kind === "f") this.identity = info.identity;
    } finally {
      hostFsaClose(dir);
    }
  }

  /** The entry as the folder sees it now, refusing a file that is no longer this handle's. */
  private info(member: string): EntryInfo {
    const dir = this.dir.descriptor(member);
    try {
      let text = "";
      const status = hostFsaStat(dir, this.name, (found: string) => { text = found; });
      if (status !== OK) {
        throw domError(statusName(status, "NotFoundError"), member, FILE, "The file could not be read.");
      }
      const info = entryInfo(text);
      if (info.kind !== "f") {
        throw domError("TypeMismatchError", member, FILE, "The entry is not a regular file.");
      }
      if (this.identity !== "" && info.identity !== this.identity) {
        throw domError("NotFoundError", member, FILE, "The file changed after it was opened.");
      }
      this.identity = info.identity;
      return info;
    } finally {
      hostFsaClose(dir);
    }
  }

  /** The file's bytes, read from its folder's descriptor: a file swapped for a link, another file
   *  or a FIFO since the handle was made is a NotReadableError, never its new contents. A file that
   *  is not there yet has no bytes to keep, when `missingIsEmpty` asks for that. */
  private bytes(member: string, missingIsEmpty: boolean): Uint8Array {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const dir = this.dir.descriptor(member);
    let status = OK;
    try {
      status = hostFsaRead(dir, this.name, this.identity, (chunk: Uint8Array) => {
        // The host's buffer is the same one the next read fills: the bytes are copied out now.
        const held = new Uint8Array(chunk);
        chunks.push(held);
        total += held.length;
      });
    } finally {
      hostFsaClose(dir);
    }
    if (status === NOT_FOUND && missingIsEmpty && this.identity === "") return new Uint8Array(0);
    if (status === NOT_FOUND || status === CHANGED) {
      throw domError("NotReadableError", member, FILE, "The file changed after it was opened.");
    }
    if (status === TYPE) {
      throw domError("TypeMismatchError", member, FILE, "The entry is not a regular file.");
    }
    if (status !== OK) {
      throw domError("NotReadableError", member, FILE, "The file could not be read.");
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const held of chunks) {
      out.set(held, at);
      at += held.length;
    }
    return out;
  }

  /** The file as a File, read from disk when its bytes are asked for. */
  async getFile(): Promise<File> {
    const info = this.info("getFile");
    const file = File.fromPath(this.name, info.size, fileTypeNamed(this.name), Math.trunc(info.modified), this.path);
    // The File is backed by the entry the handle names, not by the path alone: every read opens it
    // again from its folder, without following a link, and refuses a file that changed since.
    const read = (): Uint8Array => this.bytes("getFile", false);
    (file as any).copyBytes = read;
    (file as any).arrayBuffer = async (): Promise<ArrayBuffer> => {
      const bytes = read();
      const buffer = new ArrayBuffer(bytes.length);
      const view = new Uint8Array(buffer);
      for (let i = 0; i < bytes.length; i++) view[i] = bytes[i];
      return buffer;
    };
    (file as any).bytes = async (): Promise<Uint8Array> => read();
    (file as any).text = async (): Promise<string> => new TextDecoder().decode(read());
    return file;
  }

  /** A stream that writes the file, from nothing or from its current bytes. */
  async createWritable(options?: any): Promise<FileSystemWritableFileStream> {
    const keep = options !== null && options !== undefined && options.keepExistingData === true;
    // A writer that keeps the file's data starts from its bytes; one that cannot read the entry it
    // writes fails here, instead of starting from nothing and saving that over what it was asked
    // to keep.
    const bytes = keep ? this.bytes("createWritable", true) : new Uint8Array(0);
    return new FileSystemWritableFileStream(this.dir, this.name, this.identity, bytes);
  }
}

/**
 * A file being written: writes land in memory until close(), which writes a sibling file and
 * renames it over the target. Until then the file on disk is untouched, so a failed write or an
 * abort leaves what was there.
 */
export class FileSystemWritableFileStream {
  get [Symbol.toStringTag](): string { return "FileSystemWritableFileStream"; }
  private dir: FileSystemDirectoryHandle;
  private name: string;
  /** The identity the file had when the stream was made: the entry it may replace. */
  private identity: string;
  private bytes: Uint8Array;
  private position = 0;
  private closed = false;
  private aborted = false;
  /** The promise a writer's `closed` settles when the stream closes or gives up. */
  private done: Promise<void>;
  private settle: (() => void) | null = null;
  private reject: ((error: Error) => void) | null = null;
  /** The writes submitted so far, in order; close() waits for all of them. */
  private queue: Promise<void> = Promise.resolve();

  constructor(dir: FileSystemDirectoryHandle, name: string, identity: string, bytes: Uint8Array) {
    this.dir = dir;
    this.name = name;
    this.identity = identity;
    this.bytes = bytes;
    this.done = new Promise<void>((resolve, reject) => {
      this.settle = resolve;
      this.reject = reject;
    });
    // A writer nobody awaits shouldn't report its abort as an unhandled rejection.
    this.done.catch(() => {});
  }

  /** Whether the stream has been closed or aborted. */
  get locked(): boolean {
    return this.closed || this.aborted;
  }

  /** Runs one operation after the operations submitted before it. */
  private enqueue(op: () => Promise<void> | void): Promise<void> {
    const run = this.queue.then(op);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Writes a chunk, or runs a write parameter ({type: "seek"|"truncate"|"write"}). */
  write(chunk: any): Promise<void> {
    if (this.locked) return Promise.reject(new Error("TypeError: Failed to execute 'write' on 'FileSystemWritableFileStream': The stream is locked."));
    return this.enqueue(() => this.writeNow(chunk));
  }

  /** Runs one write once the writes before it have finished. */
  private async writeNow(chunk: any): Promise<void> {
    // A Blob or File carries a `type` (its MIME type); it is data, not a write command.
    if (chunk instanceof Blob) {
      await this.put(new Uint8Array(await chunk.arrayBuffer()));
      return;
    }
    if (chunk !== null && typeof chunk === "object" && typeof (chunk as any).type === "string") {
      const params = chunk as any;
      const type = String(params.type);
      if (type === "seek") {
        this.seekNow(Number(params.position));
        return;
      }
      if (type === "truncate") {
        this.truncateNow(Number(params.size));
        return;
      }
      if (type === "write") {
        if (params.position !== undefined && params.position !== null) {
          this.seekNow(Number(params.position));
        }
        await this.put(await chunkBytes(params.data));
        return;
      }
      throw new Error("TypeError: Failed to execute 'write' on 'FileSystemWritableFileStream': The write type is not supported.");
    }
    await this.put(await chunkBytes(chunk));
  }

  /** Moves the write position after the writes submitted before it. */
  seek(offset: any): Promise<void> {
    if (this.locked) return Promise.reject(new Error("TypeError: Failed to execute 'seek' on 'FileSystemWritableFileStream': The stream is locked."));
    return this.enqueue(() => { this.seekNow(offset); });
  }

  private seekNow(offset: any): void {
    const n = Number(offset);
    this.position = n > 0 && isFinite(n) ? Math.trunc(n) : 0;
  }

  /** Cuts the file to `size` bytes after the writes submitted before it. */
  truncate(size: any): Promise<void> {
    if (this.locked) return Promise.reject(new Error("TypeError: Failed to execute 'truncate' on 'FileSystemWritableFileStream': The stream is locked."));
    return this.enqueue(() => { this.truncateNow(size); });
  }

  private truncateNow(size: any): void {
    const n = Number(size);
    const length = n > 0 && isFinite(n) ? Math.trunc(n) : 0;
    const next = new Uint8Array(length);
    const keep = Math.min(length, this.bytes.length);
    for (let i = 0; i < keep; i++) next[i] = this.bytes[i];
    this.bytes = next;
    if (this.position > length) this.position = length;
  }

  /** Writes bytes at the position, extending the file with zeros to reach it. */
  private async put(chunk: Uint8Array): Promise<void> {
    const end = this.position + chunk.length;
    if (end > this.bytes.length) {
      const next = new Uint8Array(end);
      for (let i = 0; i < this.bytes.length; i++) next[i] = this.bytes[i];
      this.bytes = next;
    }
    for (let i = 0; i < chunk.length; i++) this.bytes[this.position + i] = chunk[i];
    this.position = end;
  }

  /** Writes the file: a sibling first, then a rename over the target, both from the folder's
   *  descriptor. A file swapped for a link or another one since the handle was made is refused, so
   *  the bytes never land through it. */
  async close(): Promise<void> {
    if (this.aborted) throw abortError("Failed to execute 'close' on 'FileSystemWritableFileStream': The stream was aborted.");
    if (this.closed) return;
    this.closed = true;
    // A write submitted before close may still be waiting to run; closing before it lands would
    // save the bytes as they were, or an empty buffer.
    await this.queue;
    // The sibling name is random and made exclusively, so a link planted at it is never written
    // through: the bytes go to a file of this stream's own, which is then the entry.
    const bytes = randomBytes(12);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    const partial = ".native-writable-" + hex;
    try {
      const dir = this.dir.descriptor("close");
      let status = OK;
      try {
        status = hostFsaWrite(dir, this.name, partial, this.identity, this.bytes);
      } finally {
        hostFsaClose(dir);
      }
      if (status === CHANGED || status === NOT_FOUND) {
        throw domError("NotAllowedError", "close", STREAM, "The file changed after it was opened.");
      }
      if (status !== OK) {
        throw domError(statusName(status, "NotAllowedError"), "close", STREAM, "The writable stream could not be saved.");
      }
      if (this.settle !== null) this.settle();
    } catch (error) {
      const named = error instanceof Error ? error : new Error("NotAllowedError: Failed to close the writable stream.");
      if (this.reject !== null) this.reject(named);
      throw named;
    }
  }

  /** Gives up the write, leaving the file on disk as it was. */
  async abort(): Promise<void> {
    this.aborted = true;
    if (this.reject !== null) this.reject(abortError("The writable stream was aborted."));
  }

  /** The stream's writer, for code that writes through the streams API's shape. */
  getWriter(): any {
    const stream = this;
    return {
      write(chunk: any): Promise<void> { return stream.write(chunk); },
      close(): Promise<void> { return stream.close(); },
      abort(reason?: any): Promise<void> { void reason; return stream.abort(); },
      releaseLock(): void {},
      closed: stream.done,
    };
  }
}

/** The picker options a File System Access picker's types and startIn name. */
function pickerOptionsFrom(options: any, suggestedName: string): any {
  const opts: any = {};
  if (suggestedName !== "") opts.suggestedName = suggestedName;
  if (options === null || options === undefined) return opts;
  if (options.multiple === true) opts.multiple = true;
  if (options.excludeAcceptAllOption === true) opts.excludeAcceptAllOption = true;
  if (typeof options.startIn === "string") opts.startIn = options.startIn;
  const accept: string[] = [];
  const types = options.types;
  if (types !== undefined && types !== null) {
    for (const type of types) {
      const map = type === null || type === undefined ? null : type.accept;
      if (map === null || map === undefined) continue;
      for (const mime of Object.keys(map)) {
        const list = map[mime];
        if (list !== null && list !== undefined) for (const ext of list) accept.push(String(ext));
      }
    }
  }
  if (accept.length > 0) opts.accept = accept;
  return opts;
}

/** Whether a picker may open now: a user's gesture, spent by the call, as Chrome spends it. */
function gestureFor(name: string): void {
  if (!hasTransientActivation()) {
    throw new Error("SecurityError: Failed to execute '" + name + "' on 'Window': Must be handling a user gesture to show a file picker.");
  }
  consumeUserActivation();
}

/** The folder handle for a path the folder picker answered, opened now so the handle names the
 *  folder that was there. */
function directoryFor(path: string): FileSystemDirectoryHandle {
  const handle = new FileSystemDirectoryHandle(baseNameOf(path), path, "", null);
  handle.adopt("showDirectoryPicker");
  return handle;
}

/** The folder a picked or dropped file is in, opened now for the same reason. A path whose folder
 *  is not there leaves the handle with nothing recorded, and the member that needs the folder is
 *  the one that reports it — as a path a dialog answered but could not open did before. */
function folderOf(path: string, member: string): FileSystemDirectoryHandle {
  const handle = new FileSystemDirectoryHandle(baseNameOf(path), path, "", null);
  try {
    handle.adopt(member);
  } catch {
    // The file's own operations answer for the folder that is not there.
  }
  return handle;
}

/** The file handle for an entry in `dir`, whose identity is recorded now when it is there. A
 *  folder that cannot be opened leaves the handle with nothing recorded: the member that needs it
 *  reports it, as it did before the runtime could check. */
function fileIn(dir: FileSystemDirectoryHandle, name: string, path: string, member: string): FileSystemFileHandle {
  const handle = new FileSystemFileHandle(name, path, "", dir);
  try {
    handle.adopt(member);
  } catch {
    // The file's own operations answer for the folder that is not there.
  }
  return handle;
}

/** The file handle for a path, through the folder it is in: a picked or dropped file. */
function fileFor(path: string): FileSystemFileHandle {
  return fileIn(folderOf(dirname(path), "showOpenFilePicker"), baseNameOf(path), path, "showOpenFilePicker");
}

/** Opens the system's open dialog and answers the files it chose, as handles. */
export async function showOpenFilePicker(options?: any): Promise<FileSystemFileHandle[]> {
  gestureFor("showOpenFilePicker");
  const result = pickFiles(pickerOptionsFrom(options, ""));
  if (result.status !== "ok") throw abortError("The user aborted a request.");
  const handles: FileSystemFileHandle[] = [];
  for (const path of result.paths) handles.push(fileFor(path));
  return handles;
}

/** Opens the system's save dialog and answers the file it chose, as a handle. */
export async function showSaveFilePicker(options?: any): Promise<FileSystemFileHandle> {
  gestureFor("showSaveFilePicker");
  const suggested = options === null || options === undefined || options.suggestedName === undefined
    ? "" : String(options.suggestedName);
  const result = pickSave(pickerOptionsFrom(options, suggested));
  if (result.status !== "ok" || result.paths.length === 0) throw abortError("The user aborted a request.");
  const path = result.paths[0];
  return fileIn(folderOf(dirname(path), "showSaveFilePicker"), baseNameOf(path), path, "showSaveFilePicker");
}

/** Opens the system's folder dialog and answers the folder it chose, as a handle. */
export async function showDirectoryPicker(options?: any): Promise<FileSystemDirectoryHandle> {
  gestureFor("showDirectoryPicker");
  const opts: any = {};
  if (options !== null && options !== undefined && typeof options.startIn === "string") opts.startIn = options.startIn;
  const result = pickDirectory(opts);
  if (result.status !== "ok" || result.paths.length === 0) throw abortError("The user aborted a request.");
  return directoryFor(result.paths[0]);
}

/** The handle a dragged or picked file's path names, for DataTransferItem.getAsFileSystemHandle. */
export function fileSystemHandleForPath(path: string): Promise<any> {
  return Promise.resolve(fileFor(path));
}
