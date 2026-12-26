// Where the dev inspector and the app exchange page snapshots: a directory per session, outside
// the project, under a base only the user running `native dev` can reach.
//
// The project tree is the wrong place for it: a project can sit in a directory other people can
// write to, and a directory anyone else can rename or replace on the way down can send every later
// path somewhere else, however the last component is checked. So the base is in a place that
// belongs to the user alone, and the inspector runs only when that can be shown:
//
// - Unix: $XDG_RUNTIME_DIR when it is set and is this user's own 0700 directory, otherwise the
//   system temporary directory. Every component of the path to it, from `/` down, must be owned
//   by root or this user and must not be writable by the group or others unless it is sticky (so
//   no one else can rename what is in it); a symbolic link on the way must be root's or this
//   user's, and the path it leads to is checked the same way. When the chain does not hold the
//   inspector stays off. The base in that directory, `native-inspect-<uid>` (or `native-inspect`
//   under $XDG_RUNTIME_DIR), is the user's own and 0700, checked through a descriptor opened
//   without following a link. On macOS any access list on the base is removed as well, since an
//   inherited entry can grant access that 0700 does not show; when it cannot be removed the
//   inspector stays off.
// - Windows: the inspector is off. Its exchange depends on owner-only access this code cannot
//   establish there.
//
// Each session's own directory is made in the base by mkdtemp: exclusively, at a fresh random
// name, 0700 from the start. A session removes only its own directory.

import { execFileSync } from "node:child_process";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readlinkSync } from "node:fs";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { removeTree } from "./bundle.ts";

/** What the base is chosen from; tests pass their own. */
export interface InspectBaseOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The system temporary directory. */
  tmp?: string;
  /** The user the directories must belong to (root's are accepted too); the current one by default. */
  uid?: number;
  /** Removes every access list entry from a directory, on macOS. */
  clearAcl?: (dir: string) => void;
}

/** How many symbolic links a path may pass through before it is refused. */
const MAX_LINKS = 40;

/** The macOS access list of `dir` removed, so nothing grants access beyond its mode. */
function clearMacAcl(dir: string): void {
  execFileSync("/bin/chmod", ["-N", dir], { stdio: "ignore" });
}

/** The directory at `dir`, opened without following a link and checked through the descriptor;
 *  `clear` bits are taken off through the same descriptor when `uid` owns it. Throws when it is
 *  not a directory. */
function statDir(dir: string, uid: number, clear = 0): Stats {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new Error(`native: the inspector cannot use ${dir}: it is not a real directory`);
  }
  try {
    const held = fstatSync(fd);
    if (!held.isDirectory()) throw new Error(`native: the inspector cannot use ${dir}: it is not a real directory`);
    if (clear !== 0 && (held.mode & clear) !== 0 && held.uid === uid) {
      fchmodSync(fd, held.mode & 0o7777 & ~clear);
      return fstatSync(fd);
    }
    return held;
  } finally {
    closeSync(fd);
  }
}

/** Whether `held` is this user's and reachable by no one else. */
function ownPrivate(held: Stats, uid: number): boolean {
  return held.uid === uid && (held.mode & 0o077) === 0;
}

/**
 * Throws unless no one but root and `uid` can change where `path` leads: every directory from `/`
 * down to it is owned by one of them and is not writable by the group or others unless it is
 * sticky, and every symbolic link on the way is owned by one of them and leads to a path that
 * holds the same. A link is followed one hop at a time, so the directories it passes through on the
 * way to its target are checked as well, not only the place the whole chain ends.
 */
export function assertTrustedPath(path: string, uid: number, links = 0): void {
  if (!isAbsolute(path)) throw new Error(`native: the inspector cannot use ${path}: it is not an absolute path`);
  const check = (dir: string, held: Stats): void => {
    if (held.uid !== 0 && held.uid !== uid) {
      throw new Error(`native: the inspector cannot use ${path}: ${dir} belongs to another user`);
    }
    if (held.isSymbolicLink()) return;
    if (!held.isDirectory()) throw new Error(`native: the inspector cannot use ${path}: ${dir} is not a directory`);
    if ((held.mode & 0o022) !== 0 && (held.mode & 0o1000) === 0) {
      throw new Error(`native: the inspector cannot use ${path}: others can write to ${dir} and it is not sticky`);
    }
  };
  let current: string = sep;
  check(current, lstatSync(current));
  // Components are walked as written: a link target can hold `..`, and resolving it on the string
  // (as resolve or a join does) would jump over a component before it was looked at. Here `..` goes
  // back to the parent of a directory already checked to be a real one.
  const parts = path.split(sep).filter((segment) => segment !== "" && segment !== ".");
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    const held = lstatSync(next);
    check(next, held);
    if (!held.isSymbolicLink()) {
      current = next;
      continue;
    }
    if (links >= MAX_LINKS) throw new Error(`native: the inspector cannot use ${path}: too many links`);
    // The link's own directory was checked above. What it points at is taken as written, one hop
    // only, and the rest of the path after it is checked on the far side: resolving the whole chain
    // at once (realpath) would hide a link that sits in a directory others can write to. A relative
    // target is read against that directory, which is already walked and so holds no link itself.
    const target = readlinkSync(next);
    const rest = parts.slice(index + 1);
    assertTrustedPath([isAbsolute(target) ? target : join(dirname(next), target), ...rest].join(sep), uid, links + 1);
    return;
  }
}

/**
 * The base every inspector session's directory is made in, made when it is missing and checked:
 * see the top of this file. Throws, with the reason, when no base only this user can reach can be
 * shown; the dev command then runs without the inspector.
 */
export function inspectBase(options: InspectBaseOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (platform === "win32") {
    throw new Error("native: the inspector is not available on Windows");
  }
  const uid = options.uid ?? process.getuid?.() ?? -1;
  let root: string | null = null;
  let name = `native-inspect-${uid}`;
  const runtime = env["XDG_RUNTIME_DIR"];
  if (runtime !== undefined && runtime !== "" && isAbsolute(runtime)) {
    try {
      assertTrustedPath(runtime, uid);
      if (ownPrivate(statDir(runtime, uid), uid)) {
        root = runtime;
        name = "native-inspect";
      }
    } catch {
      // Not one that can be trusted: the temporary directory is used instead.
    }
  }
  if (root === null) {
    root = options.tmp ?? tmpdir();
    assertTrustedPath(root, uid);
  }
  const base = join(root, name);
  try {
    mkdirSync(base, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const held = statDir(base, uid, 0o077);
  if (!ownPrivate(held, uid)) {
    throw new Error(`native: the inspector cannot use ${base}: it is not this user's own 0700 directory`);
  }
  if (platform === "darwin") {
    try {
      (options.clearAcl ?? clearMacAcl)(base);
    } catch {
      throw new Error(`native: the inspector cannot use ${base}: its access list could not be cleared`);
    }
  }
  return base;
}

/** A new directory for one inspector session, in the base: made by mkdtemp, 0700. */
export function createInspectSession(options: InspectBaseOptions = {}): string {
  const base = inspectBase(options);
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const session = mkdtempSync(join(base, "s-"));
  if (!ownPrivate(statDir(session, uid), uid)) {
    removeTree(session);
    throw new Error(`native: the inspector cannot use ${session}: it is not private`);
  }
  return session;
}

/** Removes a session's own directory and what is in it, never following a link. */
export function removeInspectSession(dir: string): void {
  try {
    removeTree(dir);
  } catch {
    // A directory that cannot be removed now is in the user's own base, where no one else reads it.
  }
}
