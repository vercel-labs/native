// `data:` image URLs a page sets after the build.
//
// The compiler decodes a data: image the markup names (see compiler/data-url-image.ts) and writes
// its bytes into a private directory; the runtime then sees a path it already resolved. A script
// that builds one at run time (`img.src = "data:image/png;base64,…"`, a style.backgroundImage
// string, a new Image()) has no build step behind it, so the same decoding happens here: the
// payload is parsed and validated by the decoder the compiler uses (shared/data-image-url.ts,
// which has no dependencies), written into the process's own private temporary directory, and the
// image loaders read the file like any other. The file's name is a hash of the URL and an
// extension from the decoder's fixed table, so a URL cannot name the path it is written to.

import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeDataImageUrl, isReplaceableRenameError } from "../shared/data-image-url.ts";

export { MAX_DATA_IMAGE_BYTES, decodeDataImageUrl, decodeDataUrlPayload, isReplaceableRenameError, type DataImage } from "../shared/data-image-url.ts";

/** The private directory these payloads are written into: one per user under the system temp
 *  directory, mode 0700 and owned by this process's user, like the compiler's. "" when the path
 *  is taken by something that isn't ours. */
let privateDir: string | null = null;
function imageDir(): string {
  if (privateDir !== null) return privateDir;
  const uid = process.getuid?.();
  const dir = join(tmpdir(), uid === undefined ? "native-data-images" : `native-data-images-${uid}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory()) return "";
    if (uid !== undefined && st.uid !== uid) return "";
    if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  } catch {
    return "";
  }
  privateDir = dir;
  return dir;
}

/** The key a URL is remembered by: the hash its file is named with, so neither table below holds
 *  on to a payload that may be megabytes long. */
function urlKey(url: string): string {
  return createHash("sha1").update(url).digest("hex").slice(0, 20);
}

/** Paths already written, by URL key, least recently used first. Bounded: past WRITTEN_LIMIT the
 *  least recently used entry is forgotten (its file stays where it is), which only costs that URL
 *  one more decode and write if a page sets it again. */
export const WRITTEN_LIMIT = 256;
const written: Map<string, string> = new Map();
function rememberWritten(key: string, path: string): void {
  written.delete(key);
  if (written.size >= WRITTEN_LIMIT) {
    const oldest = written.keys().next();
    if (oldest.done !== true) {
      const oldPath = written.get(oldest.value);
      if (oldPath !== undefined) weights.delete(oldPath);
      written.delete(oldest.value);
    }
  }
  written.set(key, path);
}

/** What a decode of each written file holds, in bytes, by path (see dataImageWeight). */
const weights: Map<string, number> = new Map();

/** How many bytes one host decode of a file dataImagePath wrote holds: four a pixel, as its header
 *  declares the picture. 0 for an SVG, which the host doesn't decode (its bitmap is reserved at the
 *  size it is rasterized at), and for a path it didn't write. */
export function dataImageWeight(path: string): number {
  return weights.get(path) ?? 0;
}

/** The keys of URLs that failed to decode or write, so a broken image a page restyles every
 *  frame isn't decoded again each time. Bounded: past FAILED_LIMIT the oldest is forgotten, which
 *  only costs that URL one more decode. */
const FAILED_LIMIT = 256;
const failed: Set<string> = new Set();
function rememberFailure(key: string): void {
  if (failed.size >= FAILED_LIMIT) {
    const oldest = failed.values().next();
    if (oldest.done !== true) failed.delete(oldest.value);
  }
  failed.add(key);
}

/** Staged payloads written by this process; two never share a name. */
let stagedPayloads = 0;

/**
 * Writes `bytes` to `target` through a fresh staging file in `dir`, and answers whether it did.
 * The staging file is opened exclusively (O_CREAT | O_EXCL, never following a symlink), so it is
 * a file this call made: only then is it removed again on failure. Something already at the
 * staging name is left alone. The rename replaces whatever is at `target`; only on Windows, whose
 * rename does not replace a file, and only when the rename failed because something is already
 * there (EEXIST, EPERM or EACCES), is the existing target removed and the rename tried again. Any
 * other rename error leaves the target alone.
 */
function stageAndRename(dir: string, target: string, ext: string, bytes: Uint8Array): boolean {
  const staged = join(dir, `.${process.pid}-${stagedPayloads++}${ext}`);
  let fd: number;
  try {
    fd = openSync(staged,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  } catch {
    // Not ours: nothing to clean up.
    return false;
  }
  let ok = false;
  try {
    let done = 0;
    while (done < bytes.length) {
      const n = writeSync(fd, bytes, done, bytes.length - done);
      if (!(n > 0)) throw new Error("short write");
      done += n;
    }
    ok = true;
  } catch {
    ok = false;
  }
  try { closeSync(fd); } catch { ok = false; }
  if (ok) {
    try {
      renameSync(staged, target);
      return true;
    } catch (error) {
      if (process.platform === "win32" && isReplaceableRenameError(error)) {
        try {
          rmSync(target, { force: true });
          renameSync(staged, target);
          return true;
        } catch { /* falls through to removing the staging file */ }
      }
    }
  }
  try { rmSync(staged, { force: true }); } catch { /* already gone */ }
  return false;
}

/**
 * Forgets a URL the caller no longer holds, and removes the file it was written to: the runtime
 * keeps a bounded number of data: URLs a page set (see RUNTIME_DATA_LIMIT in data-image-cache.ts),
 * and a page that sets a fresh one every frame must not fill the private directory either. A URL
 * forgotten here is decoded and written once more if a page sets it again. Only the file this
 * module wrote for the URL is removed, by the path it recorded itself.
 */
export function forgetDataImagePath(url: string): void {
  const key = urlKey(url);
  const path = written.get(key);
  if (path !== undefined) weights.delete(path);
  written.delete(key);
  failed.delete(key);
  if (path === undefined) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // Already gone, or not ours to remove: the table is what a later call goes by.
  }
}

/**
 * Writes the bytes a data: image URL carries into the private directory, and answers the absolute
 * path the image loaders read. "" for a URL that isn't a decodable image, one over the byte limit,
 * or a directory that isn't this user's: the caller leaves the image unloaded, as an element with
 * a broken src does.
 */
export function dataImagePath(url: string): string {
  const key = urlKey(url);
  const hit = written.get(key);
  if (hit !== undefined) {
    rememberWritten(key, hit);
    return hit;
  }
  if (failed.has(key)) return "";
  const dir = imageDir();
  // A directory that isn't ours may be fixed later; it isn't remembered as the URL's failure.
  if (dir === "") return "";
  const image = decodeDataImageUrl(url);
  if (image === null) {
    rememberFailure(key);
    return "";
  }
  const target = join(dir, key + image.ext);
  if (!stageAndRename(dir, target, image.ext, image.bytes)) {
    rememberFailure(key);
    return "";
  }
  rememberWritten(key, target);
  weights.set(target, image.mime === "image/svg+xml" ? 0 : image.pixels * 4);
  return target;
}
