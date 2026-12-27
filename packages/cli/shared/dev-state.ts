// The dev command's hand-over of page state between reloads. The file lives in a directory that
// is owner-only and never reached through a symbolic link, and it is published as a fresh file
// with owner-only permissions, so a write never lands on an inode that was already there and a
// permission change that fails publishes nothing. Reading takes the file away whether it parsed
// or not: it belongs to one relaunch, and a file a later process could pick up again is not one
// this one should leave.
//
// Node has no `openat`/`unlinkat`, so a directory is first inspected and then opened without
// following a link at its own name (using `O_NOFOLLOW` where the platform exposes it; otherwise
// best-effort `lstat` + device/inode verification). The opened descriptor is compared with the
// inspected entry before it is used or tightened, and file operations check directory identity
// against that descriptor before acting (and on both sides of a read). Pathname removal and any
// fallback without `O_NOFOLLOW` are therefore best-effort rather than descriptor-relative atomic
// syscalls, which is the closest bound the Node filesystem API permits.
//
// On Windows there are no directory descriptors, so the directory is re-inspected by name where
// this module would otherwise compare descriptors, and the link refusals are the inspection
// results: a symbolic link at the directory or file name is refused rather than followed.
// Windows has no POSIX permission bits either: `mode` and the owner-only `chmod` are advisory
// there, and access is governed by the ACL the directory inherits from the user profile. That
// inherited ACL is the platform's owner-only policy, so no separate entry is added.

import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Form values, scroll offsets and focus a relaunch carries, as flat [id, value, checked] and
 *  [id, top, left] lists plus the focused element and its caret. Only elements with an id can
 *  be found again in the new process. */
export interface DevState {
  inputs: string[];
  scroll: string[];
  focus: string;
  caret: string;
}

/** The state file a dev build hands to the next one, inside its private directory. */
export function devStatePath(buildDir: string): string {
  return join(buildDir, ".dev-state", "state.json");
}

/** Whether descriptor-based directory handling is available: Windows has no directory
 *  descriptors to open, and no permission bits for one to carry. */
const POSIX = process.platform !== "win32";

/** Directory descriptors and no-follow opens, as the platform defines them. */
const DIRECTORY = POSIX ? (constants.O_DIRECTORY ?? 0) : 0;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** lstat that treats "a component is missing or is not a directory" as "nothing is there", so a
 *  caller can report its own diagnostic instead of a raw ENOTDIR. */
function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Whether a symbolic link sits at `path`, without following it. */
export function symlinkAt(path: string): boolean {
  try {
    return lstatIfPresent(path)?.isSymbolicLink() === true;
  } catch {
    return false;
  }
}

/** The private directory a state file lives in, or why it is not one the dev command may use. */
export type PrivateDir = { ok: true; dir: string } | { ok: false; reason: string };

/** A directory this module has opened and verified: its path, the descriptor the check and the
 *  permission change used (-1 where the platform has no directory descriptors), and the device
 *  and inode number of the directory itself. */
interface OpenedDir {
  path: string;
  fd: number;
  dev: number;
  ino: number;
}

/** Inspects a directory, opens it without following a link at its own name, and confirms the
 *  descriptor is the directory the name held when it was inspected. Only then does it tighten
 *  the permissions through that descriptor, so a permission change applies to the verified
 *  directory and a change that fails returns null instead of handing back a looser one. Returns
 *  null when the path is a link, is not a directory, or cannot be opened that way. */
function openDir(path: string, tighten: boolean): OpenedDir | null {
  try {
    const named = lstatSync(path);
    if (named.isSymbolicLink() || !named.isDirectory()) return null;
    if (!POSIX) return { path, fd: -1, dev: named.dev, ino: named.ino };
    let fd = -1;
    try {
      fd = openSync(path, constants.O_RDONLY | NOFOLLOW | DIRECTORY);
      const opened = fstatSync(fd);
      // O_NOFOLLOW refuses a link at the directory's own name; comparing the descriptor with the
      // inspected entry refuses a name that was replaced with another directory in between.
      if (!opened.isDirectory() || opened.dev !== named.dev || opened.ino !== named.ino) {
        closeSync(fd);
        return null;
      }
      if (tighten) fchmodSync(fd, 0o700);
      return { path, fd, dev: opened.dev, ino: opened.ino };
    } catch {
      if (fd >= 0) closeSync(fd);
      return null;
    }
  } catch {
    return null;
  }
}

function closeDir(dir: OpenedDir): void {
  if (dir.fd < 0) return;
  try {
    closeSync(dir.fd);
  } catch {
    // Already closed: nothing left to release.
  }
}

/** Whether the directory's name still names the directory that was opened. A path that has been
 *  replaced since the check is refused rather than read, written, or removed through. */
function unchanged(dir: OpenedDir): boolean {
  try {
    const named = lstatSync(dir.path);
    if (!named.isDirectory() || named.dev !== dir.dev || named.ino !== dir.ino) return false;
    if (dir.fd < 0) return true;
    const opened = fstatSync(dir.fd);
    return opened.isDirectory() && opened.dev === dir.dev && opened.ino === dir.ino;
  } catch {
    return false;
  }
}

/** Whether the descriptor opened for a name is the entry that was inspected at that name. The
 *  comparison is what refuses a link where the inspection saw a regular file when the platform
 *  has no `O_NOFOLLOW`: a link's own inode never equals the inode it points at. */
function sameEntry(inspected: Stats, opened: Stats): boolean {
  return inspected.isFile() && opened.isFile() && inspected.dev === opened.dev && inspected.ino === opened.ino;
}

/** Creates the state file's directory owner-only, and refuses to make or use it through a
 *  symbolic link. Only the directory that holds the state file is tightened; its parent, the
 *  build directory, is left as the command made it. */
export function prepareDevStateDir(file: string): PrivateDir {
  const dir = dirname(file);
  try {
    const existing = lstatIfPresent(dir);
    if (existing === undefined) {
      // Only the state directory itself; its parent is the build directory the command made.
      mkdirSync(dir, { mode: 0o700 });
    } else if (existing.isSymbolicLink()) {
      return { ok: false, reason: `${dir} is a symbolic link, not a directory` };
    } else if (!existing.isDirectory()) {
      return { ok: false, reason: `${dir} is not a directory` };
    }
    const opened = openDir(dir, true);
    if (opened === null) return { ok: false, reason: `${dir} is not a private directory` };
    closeDir(opened);
    return { ok: true, dir };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Writes the hand-over state into its private directory. The state is written to a fresh file
 *  and published under the state's name only once its owner-only permissions are set, so an
 *  earlier file is never rewritten in place and a permission change that fails leaves nothing
 *  behind. */
export function writeDevState(file: string, state: DevState): boolean {
  if (file === "") return false;
  if (!prepareDevStateDir(file).ok) return false;
  const dir = openDir(dirname(file), true);
  if (dir === null) return false;
  const name = basename(file);
  const temporary = join(dir.path, `.${name}.${process.pid}.${Math.random().toString(36).slice(2)}`);
  let fd = -1;
  // Whether this call created the temporary name, and the inode it created there. Cleanup may
  // touch the temporary path only while both still describe the file this call made: a create
  // that failed owns nothing, and a directory that changed no longer holds what was created.
  let created = false;
  let madeDev = -1;
  let madeIno = -1;
  let published = false;
  try {
    if (!unchanged(dir)) return false;
    // A fresh inode: the mode applies at creation, O_EXCL refuses a name that is already there,
    // and O_NOFOLLOW refuses a link where the fresh file would go.
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    created = true;
    const made = fstatSync(fd);
    madeDev = made.dev;
    madeIno = made.ino;
    if (POSIX) fchmodSync(fd, 0o600);
    writeSync(fd, JSON.stringify(state));
    // Publishing replaces the name inside the verified directory. A link or a directory at that
    // name is refused; rename itself never follows a link, so a name that appears after this
    // check is replaced rather than written through.
    const existing = lstatIfPresent(join(dir.path, name));
    if (existing !== undefined && !existing.isFile()) return false;
    if (!unchanged(dir)) return false;
    // The bytes went to the inode created above; publish only while the temporary name still
    // holds that inode, so the rename cannot carry a different file into the state name.
    const current = lstatIfPresent(temporary);
    if (current === undefined || current.isDirectory() || current.dev !== madeDev || current.ino !== madeIno) return false;
    closeSync(fd);
    fd = -1;
    renameSync(temporary, join(dir.path, name));
    published = true;
    return true;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
    if (created && !published && unchanged(dir)) {
      try {
        const entry = lstatIfPresent(temporary);
        if (entry !== undefined && !entry.isDirectory() && entry.dev === madeDev && entry.ino === madeIno) unlinkSync(temporary);
      } catch {
        // Already gone, or no longer the file this call created: nothing to clean up.
      }
    }
    closeDir(dir);
  }
}

/** Reads the state file's text under an already verified directory. The name is inspected
 *  without following a link, the descriptor opened for it is compared with that entry, and the
 *  directory is confirmed unchanged after the read, so the bytes belong to the entry inspected
 *  in the directory that was opened. Returns the text and the entry it came from, or null when
 *  the name holds no regular file or the read did not happen under that identity. */
function readStateFile(dir: OpenedDir, name: string): { text: string; entry: Stats } | null {
  const path = join(dir.path, name);
  let fd = -1;
  try {
    if (!unchanged(dir)) return null;
    const entry = lstatIfPresent(path);
    if (entry === undefined || !entry.isFile()) return null;
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
    if (!sameEntry(entry, fstatSync(fd))) return null;
    const text = readFileSync(fd, "utf8");
    if (!unchanged(dir)) return null;
    return { text, entry };
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  }
}

/** Removes the entry inspected earlier, and only while the verified directory still holds that
 *  same inode under the name. A directory at the name is left alone, a link is unlinked itself
 *  rather than followed, and a name that now holds another file is not touched. */
function removeEntry(dir: OpenedDir, name: string, inspected: Stats): boolean {
  if (!unchanged(dir)) return false;
  const path = join(dir.path, name);
  try {
    const current = lstatIfPresent(path);
    if (current === undefined || current.isDirectory()) return false;
    if (current.dev !== inspected.dev || current.ino !== inspected.ino) return false;
    if (!unchanged(dir)) return false;
    unlinkSync(path);
    return unchanged(dir);
  } catch {
    return false;
  }
}

/** Removes one name beside the state file under the same directory policy: inspect, confirm the
 *  directory is unchanged, then unlink only the inspected inode. */
function removeSibling(dir: OpenedDir, name: string): void {
  if (!unchanged(dir)) return;
  const entry = lstatIfPresent(join(dir.path, name));
  if (entry === undefined || entry.isDirectory()) return;
  removeEntry(dir, name, entry);
}

/** Reads the hand-over state, removes the entry it read whatever the outcome, and returns null
 *  when the location held no regular file or the file did not parse. The directory is opened
 *  once: the entry is inspected, read, and unlinked under that one descriptor, and the unlink
 *  happens only while the name still holds the inode that was read. */
export function takeDevState(file: string): DevState | null {
  if (file === "") return null;
  const dir = openDir(dirname(file), false);
  if (dir === null) return null;
  const name = basename(file);
  let text: string | null = null;
  try {
    if (!unchanged(dir)) return null;
    const inspected = lstatIfPresent(join(dir.path, name));
    if (inspected !== undefined && !inspected.isDirectory()) {
      const read = inspected.isFile() ? readStateFile(dir, name) : null;
      if (read !== null) text = read.text;
      // Removing the entry that was read (or the link inspected instead of reading one) keeps
      // the deletion tied to the identity the read used; removeEntry re-checks the name itself.
      removeEntry(dir, name, read?.entry ?? inspected);
    }
    removeSibling(dir, name + ".tmp");
  } finally {
    closeDir(dir);
  }
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as Partial<DevState>;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return {
      inputs: strings(value.inputs),
      scroll: strings(value.scroll),
      focus: typeof value.focus === "string" ? value.focus : "",
      caret: typeof value.caret === "string" ? value.caret : "",
    };
  } catch {
    return null;
  }
}

/** Removes the state file and a temporary one beside it, under the same directory policy as a
 *  write: a directory reached through a link is refused, a link at the name is unlinked itself
 *  rather than followed, and a directory at the name is left alone. Each name is re-checked
 *  against the verified directory before it is removed, so the second is never unlinked through
 *  a directory that changed after the first. No permission change is made: removal never needs
 *  to tighten a directory, and a path beside the state directory (a legacy location in the build
 *  directory) must not have its mode altered. */
export function removeDevState(file: string): void {
  if (file === "") return;
  const dir = openDir(dirname(file), false);
  if (dir === null) return;
  try {
    const name = basename(file);
    for (const sibling of [name, name + ".tmp"]) removeSibling(dir, sibling);
  } finally {
    closeDir(dir);
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
