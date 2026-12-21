// The File System Access API: the pickers, the file and folder handles they return, and the
// writable stream a handle opens. Chrome is the reference for every member and its output; the
// files themselves are read and written with the same filesystem calls the rest of the runtime
// uses, and every entry a handle names is checked before it reaches a path, so a page can't walk
// out of the folder it was given.
//
// Nothing here runs until a page opens a picker or walks a handle: an app that does neither takes
// the path it took before the API existed.

import { lstat, mkdir, open, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { Blob, File, consumeUserActivation, hasTransientActivation } from "./dom.ts";
import { fileTypeNamed } from "./file-types.ts";

/** Creation that never opens an entry that is already there: exclusive, and no link at the name.
 *  A create through these flags either makes a new empty file or fails, so it never truncates. */
const CREATE_EXCLUSIVE = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL |
  (fsConstants.O_NOFOLLOW ?? 0);

/** Whether the platform has directory descriptors to open: Windows does not. */
const POSIX = process.platform !== "win32";

/** Directory descriptors and no-follow opens, as the platform defines them. */
const DIRECTORY = POSIX ? (fsConstants.O_DIRECTORY ?? 0) : 0;
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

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
import { pickDirectory, pickFiles, pickSave } from "./file-picker.ts";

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

/** A filesystem error as the DOMException name Chrome reports for the same condition. */
function namedError(error: any, fallback: string, message: string): Error {
  const code = error === null || error === undefined ? "" : String((error as any).code);
  let name = fallback;
  if (code === "ENOENT") name = "NotFoundError";
  else if (code === "ENOTDIR" || code === "EISDIR") name = "TypeMismatchError";
  else if (code === "ENOTEMPTY" || code === "EEXIST") name = "InvalidModificationError";
  else if (code === "EACCES" || code === "EPERM") name = "NotAllowedError";
  return new Error(name + ": " + message);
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

/** A file or a folder a page holds: a path on disk and its last segment. */
export class FileSystemHandle {
  get [Symbol.toStringTag](): string { return "FileSystemHandle"; }
  /** "file" or "directory". */
  readonly kind: string;
  /** The entry's own name. */
  readonly name: string;
  /** The path on disk the handle names; the runtime's, not part of the API. */
  protected path: string;

  constructor(kind: string, name: string, path: string) {
    this.kind = kind;
    this.name = name;
    this.path = path;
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

/** Reads the whole of an open file: `size` bytes, or the bytes it holds when it was cut short. */
function readAll(fd: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  while (at < size) {
    const n = readSync(fd, out, at, size - at, at);
    if (n <= 0) break;
    at += n;
  }
  return at === size ? out : out.subarray(0, at);
}

/** The bytes of a file whose identity was checked at getFile, re-checked on every read: a path
 *  swapped for a link, FIFO or a different file since then is a NotReadableError. */
function readValidatedFile(path: string, dev: number, ino: number): Uint8Array {
  try {
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.dev !== dev || info.ino !== ino) {
        throw new Error("NotReadableError: The file changed after it was opened.");
      }
      return readAll(fd, info.size < 0 ? 0 : info.size);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof Error && error.message.indexOf("NotReadableError") >= 0) throw error;
    throw new Error("NotReadableError: The file changed after it was opened.");
  }
}

/** The bytes a writer keeps from the file it writes: none for a file that does not exist yet, and
 *  an error for one that is there but cannot be read as a regular file, so a stream never starts
 *  from nothing and saves that over contents it was asked to keep. */
function readKeptBytes(path: string): Uint8Array {
  let fd = -1;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error("TypeMismatchError: Failed to execute 'createWritable' on 'FileSystemFileHandle': The entry is not a regular file.");
    }
    return readAll(fd, info.size < 0 ? 0 : info.size);
  } catch (error) {
    if (error instanceof Error && error.message.indexOf("TypeMismatchError") >= 0) throw error;
    // Only a file that is not there yet has no contents to keep; anything else that stopped the
    // read fails here rather than at close, where it would replace the file with a partial one.
    if (error !== null && error !== undefined && String((error as any).code) === "ENOENT") return new Uint8Array(0);
    throw namedError(error, "NotReadableError", "Failed to execute 'createWritable' on 'FileSystemFileHandle': The file could not be read.");
  } finally {
    if (fd >= 0) { try { closeSync(fd); } catch {} }
  }
}

/**
 * A file's handle: its File, and a stream that writes it atomically — the bytes go to a sibling
 * file and are renamed over the original when the stream closes, as Chrome's do.
 */
export class FileSystemFileHandle extends FileSystemHandle {
  get [Symbol.toStringTag](): string { return "FileSystemFileHandle"; }

  /** The file as a File, read from disk when its bytes are asked for. */
  async getFile(): Promise<File> {
    let size = 0;
    let modified = 0;
    let dev = 0;
    let ino = 0;
    let fd = -1;
    try {
      // Only a regular file is exposed. O_NONBLOCK makes an open on a FIFO return instead of
      // waiting for a writer, and O_NOFOLLOW refuses a link at the last name; the opened
      // descriptor's own type is then checked before anything is read through it.
      fd = openSync(this.path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
      const info = fstatSync(fd);
      if (!info.isFile()) {
        throw new Error("TypeMismatchError: Failed to execute 'getFile' on 'FileSystemFileHandle': The entry is not a regular file.");
      }
      size = info.size < 0 ? 0 : info.size;
      modified = info.mtimeMs;
      dev = info.dev;
      ino = info.ino;
    } catch (error) {
      if (error instanceof Error && error.message.indexOf("TypeMismatchError") >= 0) throw error;
      throw namedError(error, "NotFoundError", "Failed to execute 'getFile' on 'FileSystemFileHandle': The file could not be read.");
    } finally {
      if (fd >= 0) { try { closeSync(fd); } catch {} }
    }
    const file = File.fromPath(this.name, size, fileTypeNamed(this.name), Math.trunc(modified), this.path);
    // The File is backed by the identity checked above, not by the path alone: every read
    // re-opens the path without following a link and checks device and inode again.
    const read = (): Uint8Array => readValidatedFile(this.path, dev, ino);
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
    return new FileSystemWritableFileStream(this.path, keep ? readKeptBytes(this.path) : new Uint8Array(0));
  }
}

/** A folder's handle: the entries in it, and the files and folders under it. */
export class FileSystemDirectoryHandle extends FileSystemHandle {
  get [Symbol.toStringTag](): string { return "FileSystemDirectoryHandle"; }

  /** The device and inode of the folder the handle was made for, or -1 for a handle whose path
   *  named no folder when it was made. Every operation that reaches a child checks them again. */
  private dev: number;
  private ino: number;

  constructor(kind: string, name: string, path: string) {
    super(kind, name, path);
    let dev = -1;
    let ino = -1;
    try {
      const info = lstatSync(path);
      if (info.isDirectory()) { dev = info.dev; ino = info.ino; }
    } catch {
      // A folder that is not there answers for itself when a child is asked for.
    }
    this.dev = dev;
    this.ino = ino;
  }

  /** The folder the handle was made for, checked again: the same directory, reached without a
   *  link at its own name. Node has no `openat`, so a child is still reached by path, and the
   *  descriptor opened here is the proof that the folder a call is about to use is the one the
   *  user chose. A folder swapped for another one, moved, or replaced by a link is refused
   *  before a child of it is listed, read, made or removed. */
  async checkUnchanged(what: string): Promise<void> {
    const changed = (): Error => new Error("NotFoundError: Failed to execute '" + what +
      "' on 'FileSystemDirectoryHandle': The folder changed after it was opened.");
    let named: Stats;
    try {
      named = await lstat(this.path);
    } catch (error) {
      throw namedError(error, "NotFoundError", "Failed to execute '" + what +
        "' on 'FileSystemDirectoryHandle': The folder could not be found.");
    }
    if (named.isSymbolicLink() || !named.isDirectory() || this.dev < 0 ||
      named.dev !== this.dev || named.ino !== this.ino) {
      throw changed();
    }
    if (!POSIX) return;
    // O_NOFOLLOW refuses a link at the folder's own name, and the descriptor's own device and
    // inode must be the ones the handle was made for: a name replaced in between fails here.
    let fd = -1;
    try {
      fd = openSync(this.path, fsConstants.O_RDONLY | DIRECTORY | NOFOLLOW);
      const opened = fstatSync(fd);
      if (!opened.isDirectory() || opened.dev !== this.dev || opened.ino !== this.ino) throw changed();
    } catch (error) {
      if (error instanceof Error && error.message.indexOf("NotFoundError") >= 0) throw error;
      throw changed();
    } finally {
      if (fd >= 0) { try { closeSync(fd); } catch {} }
    }
  }

  /** The file handle for a child entry, made when `create` asks for a missing one. */
  async getFileHandle(name: any, options?: any): Promise<FileSystemFileHandle> {
    const entry = entryName(name);
    await this.checkUnchanged("getFileHandle");
    const path = join(this.path, entry);
    const create = options !== null && options !== undefined && options.create === true;
    for (let attempt = 0; ; attempt++) {
      try {
        const info = await lstat(path);
        if (info.isSymbolicLink()) throw new Error("NotFoundError: Failed to execute 'getFileHandle' on 'FileSystemDirectoryHandle': The entry is a link.");
        if (info.isDirectory()) {
          throw new Error("TypeMismatchError: Failed to execute 'getFileHandle' on 'FileSystemDirectoryHandle': The entry is a directory.");
        }
      } catch (error) {
        if (error instanceof Error && error.message.indexOf("TypeMismatchError") >= 0) throw error;
        const missing = error === null || error === undefined ? "" : String((error as any).code);
        if (missing !== "ENOENT" || !create) {
          throw namedError(error, "NotFoundError", "Failed to execute 'getFileHandle' on 'FileSystemDirectoryHandle': The file could not be found.");
        }
        // The file is made exclusively and without following a link at the name: an entry that
        // appeared since the inspection fails the create instead of being opened and truncated,
        // and the next round then answers for whatever is really there.
        let made = false;
        try {
          const created = await open(path, CREATE_EXCLUSIVE, 0o600);
          await created.close();
          made = true;
        } catch (makeError) {
          const code = makeError === null || makeError === undefined ? "" : String((makeError as any).code);
          if (code !== "EEXIST" || attempt >= 1) {
            throw namedError(makeError, "NotAllowedError", "Failed to execute 'getFileHandle' on 'FileSystemDirectoryHandle': The file could not be created.");
          }
        }
        if (!made) continue;
      }
      break;
    }
    return new FileSystemFileHandle("file", entry, path);
  }

  /** The folder handle for a child entry, made when `create` asks for a missing one. */
  async getDirectoryHandle(name: any, options?: any): Promise<FileSystemDirectoryHandle> {
    const entry = entryName(name);
    await this.checkUnchanged("getDirectoryHandle");
    const path = join(this.path, entry);
    const create = options !== null && options !== undefined && options.create === true;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error("NotFoundError: Failed to execute 'getDirectoryHandle' on 'FileSystemDirectoryHandle': The entry is a link.");
      if (!info.isDirectory()) {
        throw new Error("TypeMismatchError: Failed to execute 'getDirectoryHandle' on 'FileSystemDirectoryHandle': The entry is a file.");
      }
    } catch (error) {
      if (error instanceof Error && error.message.indexOf("TypeMismatchError") >= 0) throw error;
      const missing = error === null || error === undefined ? "" : String((error as any).code);
      if (missing !== "ENOENT" || !create) {
        throw namedError(error, "NotFoundError", "Failed to execute 'getDirectoryHandle' on 'FileSystemDirectoryHandle': The folder could not be found.");
      }
      try {
        await mkdir(path);
      } catch (makeError) {
        throw namedError(makeError, "NotAllowedError", "Failed to execute 'getDirectoryHandle' on 'FileSystemDirectoryHandle': The folder could not be created.");
      }
    }
    return new FileSystemDirectoryHandle("directory", entry, path);
  }

  /** Removes a child entry; a folder with anything in it needs `recursive: true`. */
  async removeEntry(name: any, options?: any): Promise<void> {
    const entry = entryName(name);
    await this.checkUnchanged("removeEntry");
    const path = join(this.path, entry);
    const recursive = options !== null && options !== undefined && options.recursive === true;
    let isDir = false;
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new Error("NotFoundError: Failed to execute 'removeEntry' on 'FileSystemDirectoryHandle': The entry is a link.");
      isDir = info.isDirectory();
    } catch (error) {
      throw namedError(error, "NotFoundError", "Failed to execute 'removeEntry' on 'FileSystemDirectoryHandle': The entry could not be found.");
    }
    try {
      // A folder goes through rmdir so an empty one needs no recursive flag, as Chrome removes
      // it; one with anything in it then fails as InvalidModificationError.
      if (isDir && !recursive) await rmdir(path);
      else if (recursive) await rm(path, { recursive: true, force: false });
      else await rm(path, { force: false });
    } catch (error) {
      throw namedError(error, "InvalidModificationError", "Failed to execute 'removeEntry' on 'FileSystemDirectoryHandle': The entry could not be removed.");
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
 * names are read once, when the first entry is asked for, so a walk sees the folder as it was
 * when it started. It is its own async iterator, which is what `for await` over a folder walks.
 */
class DirectoryIterator {
  private dir: FileSystemDirectoryHandle;
  private mode: number;
  private names: string[] | null = null;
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
    if (this.names === null) {
      const what = this.member();
      await this.dir.checkUnchanged(what);
      let entries;
      try {
        entries = await readdir(this.dir.canonicalPath(), { withFileTypes: true });
      } catch (error) {
        throw namedError(error, "NotFoundError", "Failed to read the folder's entries.");
      }
      // A folder swapped while its entries were read is not one this walk may answer from.
      await this.dir.checkUnchanged(what);
      // Links and special files (FIFOs, devices) are not entries a page may see.
      this.names = entries.filter((e) => e.isFile() || e.isDirectory()).map((e) => e.name);
      this.names.sort();
    }
    const list = this.names;
    while (this.at < list.length) {
      const name = list[this.at++];
      if (this.mode === 0) return { value: name, done: false };
      const path = join(this.dir.canonicalPath(), name);
      let isDir = false;
      try {
        const info = await lstat(path);
        // An entry that became a link after the listing is skipped, not exposed.
        if (info.isSymbolicLink()) continue;
        isDir = info.isDirectory();
      } catch {
        continue;
      }
      const handle = isDir
        ? new FileSystemDirectoryHandle("directory", name, path)
        : new FileSystemFileHandle("file", name, path);
      if (this.mode === 1) return { value: handle, done: false };
      return { value: [name, handle], done: false };
    }
    return { value: undefined, done: true };
  }
}

/**
 * A file being written: writes land in memory until close(), which writes a sibling file and
 * renames it over the target. Until then the file on disk is untouched, so a failed write or an
 * abort leaves what was there.
 */
export class FileSystemWritableFileStream {
  get [Symbol.toStringTag](): string { return "FileSystemWritableFileStream"; }
  private target: string;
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

  constructor(target: string, bytes: Uint8Array) {
    this.target = target;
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

  /** Writes the file: a sibling first, then a rename over the target. */
  async close(): Promise<void> {
    if (this.aborted) throw abortError("Failed to execute 'close' on 'FileSystemWritableFileStream': The stream was aborted.");
    if (this.closed) return;
    this.closed = true;
    // A write submitted before close may still be waiting to run; closing before it lands would
    // save the bytes as they were, or an empty buffer.
    await this.queue;
    // Keep the file's mode and owner where the platform lets us, and never write through a
    // link: the sibling name is random and created exclusively, owner-only until it is given
    // the target's mode.
    let info: Stats | null = null;
    try { info = await stat(this.target); } catch {}
    const mode = info === null ? 0o600 : info.mode & 0o777;
    const bytes = randomBytes(12);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) hex += (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
    const partial = join(dirname(this.target), ".native-writable-" + hex);
    let handle;
    try {
      handle = await open(partial, "wx", 0o600);
      await handle.chmod(mode);
      if (info !== null) { try { await handle.chown(info.uid, info.gid); } catch {} }
      await handle.writeFile(this.bytes);
      await handle.close();
      await rename(partial, this.target);
      if (this.settle !== null) this.settle();
    } catch (error) {
      if (handle !== undefined) { try { await handle.close(); } catch {} }
      try { await unlink(partial); } catch {}
      const named = namedError(error, "NotAllowedError", "Failed to close the writable stream.");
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

/** Opens the system's open dialog and answers the files it chose, as handles. */
export async function showOpenFilePicker(options?: any): Promise<FileSystemFileHandle[]> {
  gestureFor("showOpenFilePicker");
  const opts = pickerOptionsFrom(options, "");
  const result = pickFiles(opts);
  if (result.status !== "ok") throw abortError("The user aborted a request.");
  const handles: FileSystemFileHandle[] = [];
  for (const path of result.paths) handles.push(new FileSystemFileHandle("file", baseNameOf(path), path));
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
  return new FileSystemFileHandle("file", baseNameOf(path), path);
}

/** Opens the system's folder dialog and answers the folder it chose, as a handle. */
export async function showDirectoryPicker(options?: any): Promise<FileSystemDirectoryHandle> {
  gestureFor("showDirectoryPicker");
  const opts: any = {};
  if (options !== null && options !== undefined && typeof options.startIn === "string") opts.startIn = options.startIn;
  const result = pickDirectory(opts);
  if (result.status !== "ok" || result.paths.length === 0) throw abortError("The user aborted a request.");
  const path = result.paths[0];
  return new FileSystemDirectoryHandle("directory", baseNameOf(path), path);
}

/** The handle a dragged or picked file's path names, for DataTransferItem.getAsFileSystemHandle. */
export function fileSystemHandleForPath(path: string): Promise<any> {
  return Promise.resolve(new FileSystemFileHandle("file", baseNameOf(path), path));
}
