// The directory a build writes into: `.native` beside the page.
//
// Every path a build writes under it is checked here first. A symbolic link planted at `.native`
// would otherwise aim the whole build at another directory, and a link planted at a file or a
// subdirectory name would carry a write through it, so the directory itself is checked before
// anything is written and each write lands through a fresh exclusive temporary name and a rename.
// A link found at a name the build is about to use is unlinked, never followed: what it pointed at
// keeps its files.
//
// The directory and every directory below it that a build makes is 0700, and every file it writes
// is 0600: what a build generates is for the user who ran it and nothing else on the machine. A
// directory that is already there keeps the mode it has.

import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, constants, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertInsideOutput, lstatIfPresent, removeTree } from "./bundle.ts";

/** The build directory's name in an app directory. */
export const BUILD_DIR_NAME = ".native";

/** The mode every directory a build makes gets: the build's own files are read by the user who ran
 *  the build, and nothing else needs to reach them. */
const DIRECTORY_MODE = 0o700;

/** The mode every file a build writes under the build directory gets, for the same reason. */
const FILE_MODE = 0o600;

/** How many fresh temporary names a write tries before it gives up. */
const TEMP_ATTEMPTS = 8;

/** Whether `path` is below `dir`, judged from the paths' text alone. */
function strictlyInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/** Makes `path` a real directory: a symbolic link or a file found there is removed itself, so
 *  what it pointed at keeps its files, and the directory is made again. */
function ensureDirectory(path: string): void {
  for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
    const held = lstatIfPresent(path);
    if (held === null) {
      try {
        mkdirSync(path, { mode: DIRECTORY_MODE });
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        continue;
      }
    }
    // A Windows junction is a symbolic link to Node, so this covers it too.
    if (held.isSymbolicLink() || !held.isDirectory()) removeTree(path);
    else return;
  }
  throw new Error(`native: refusing to use ${path}: it is not a real directory`);
}

/** Ensures the directory holding `file`, which must be `root` itself or below it. The directory
 *  is made one component at a time from the build directory, so no component is a link. */
function ensureParentDir(buildDir: string, root: string, parent: string): void {
  const rel = relative(root, parent);
  if (rel === "") return;
  ensureBuildSubdir(buildDir, rel.split(sep).join("/"));
}

/** A fresh exclusive temporary name beside `file`, filled by `write`. A symbolic link planted
 *  under a predictable name cannot redirect the write: the name carries a random UUID and the
 *  file is created exclusively, so a name already taken is passed over. */
function writeTemp(file: string, write: (path: string) => void): string {
  const dir = dirname(file);
  for (let attempt = 0; attempt < TEMP_ATTEMPTS; attempt++) {
    const tmp = join(dir, `.${basename(file)}-${randomUUID()}.tmp`);
    try {
      write(tmp);
      return tmp;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`native: refusing to write ${file}: no free temporary name beside it`);
}

/** Moves a temporary file over its destination. A Windows rename does not replace an existing
 *  file, and a destination another program holds open reports EPERM or EEXIST there: that file is
 *  removed (never recursively) and the rename tried again. Anywhere else a failed rename is
 *  rethrown as it is, with the destination left alone. */
function placeTemp(tmp: string, file: string): void {
  try {
    renameSync(tmp, file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EEXIST")) throw error;
    rmSync(file, { force: true });
    renameSync(tmp, file);
  }
}

/**
 * The app's build directory, made when it is missing and checked before anything writes into it.
 * A directory it makes is 0700, and one that is already there keeps the mode it has. `.native`
 * must be a real directory: a symbolic link (or a Windows junction, which Node reports as one) or
 * a file at that name is refused, because every later write would land wherever it points. A link
 * above the app directory is fine: a project under `/tmp` or `/var` reaches its `.native` through
 * the system's own links, and the directory still resolves to the app's own.
 */
export function prepareBuildDir(appDir: string): string {
  const root = resolve(appDir);
  const dir = join(root, BUILD_DIR_NAME);
  let held = lstatIfPresent(dir);
  if (held === null) {
    try {
      mkdirSync(dir, { mode: DIRECTORY_MODE });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    held = lstatIfPresent(dir);
  }
  if (held === null) {
    throw new Error(`native: refusing to use build directory ${dir}: symbolic link or non-directory`);
  }
  if (held.isSymbolicLink() || !held.isDirectory()) {
    throw new Error(`native: refusing to use build directory ${dir}: symbolic link or non-directory`);
  }
  const real = realpathSync(dir);
  const expected = join(realpathSync(root), BUILD_DIR_NAME);
  const same = process.platform === "win32" ? real.toLowerCase() === expected.toLowerCase() : real === expected;
  if (!same) {
    throw new Error(`native: refusing to use build directory ${dir}: it resolves to ${real}, not ${expected}`);
  }
  return dir;
}

/**
 * Makes `dir` itself a real directory, for a cache a build keeps objects in rather than an app's
 * build directory: a missing one is made with its parents, and a symbolic link or a file at its
 * name is refused, so nothing is written through it.
 */
export function ensureBuildRoot(dir: string): string {
  const root = resolve(dir);
  const held = lstatIfPresent(root);
  if (held === null) {
    mkdirSync(root, { recursive: true, mode: DIRECTORY_MODE });
    return root;
  }
  if (held.isSymbolicLink() || !held.isDirectory()) {
    throw new Error(`native: refusing to use ${root}: symbolic link or non-directory`);
  }
  return root;
}

/**
 * Makes `rel`, a "/"-separated path below the build directory, a real chain of directories one
 * component at a time, and answers its absolute path. A link or a file found at a component is
 * removed itself and a directory is made in its place, so a write below it stays inside the
 * build directory.
 */
export function ensureBuildSubdir(buildDir: string, rel: string): string {
  // Only Windows reads a backslash as a separator: elsewhere it is an ordinary character in a
  // file name, and treating it as one would make a name into directories.
  const segments = process.platform === "win32" ? rel.split(/[\\/]/) : rel.split("/");
  if (rel === "" || isAbsolute(rel) || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`native: refusing to use ${JSON.stringify(rel)}: it is not a path inside the build directory`);
  }
  const root = resolve(buildDir);
  let path = root;
  for (const segment of segments) {
    path = join(path, segment);
    ensureDirectory(path);
  }
  // The directory chain is real, so its canonical path has to stay under the build directory's.
  assertInsideOutput(path, root);
  return path;
}

/** Writes `data` to `file` under the build directory, replacing what is there: the file is 0600.
 *  The parent chain is made real first, a directory at the file's name is removed, and the bytes
 *  land through a fresh exclusive temporary name and a rename, so a link at the file's name is
 *  replaced rather than written through. */
export function writeBuildFile(buildDir: string, file: string, data: string | Uint8Array): void {
  const root = resolve(buildDir);
  const dest = resolve(file);
  if (!strictlyInside(root, dest)) {
    throw new Error(`native: refusing to write ${file}: it is outside the build directory ${buildDir}`);
  }
  ensureParentDir(buildDir, root, dirname(dest));
  const held = lstatIfPresent(dest);
  if (held !== null && held.isDirectory()) removeTree(dest);
  const tmp = writeTemp(dest, (path) => writeFileSync(path, data, { flag: "wx", mode: FILE_MODE }));
  try {
    placeTemp(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Copies `from` to `to` under the build directory, the way writeBuildFile writes: the copy lands
 *  through a fresh exclusive temporary name and a rename, so a link at the destination's name is
 *  replaced rather than followed. */
export function copyIntoBuildDir(buildDir: string, from: string, to: string): void {
  const root = resolve(buildDir);
  const dest = resolve(to);
  if (!strictlyInside(root, dest)) {
    throw new Error(`native: refusing to copy to ${to}: it is outside the build directory ${buildDir}`);
  }
  ensureParentDir(buildDir, root, dirname(dest));
  const held = lstatIfPresent(dest);
  if (held !== null && held.isDirectory()) removeTree(dest);
  const tmp = writeTemp(dest, (path) => {
    copyFileSync(from, path, constants.COPYFILE_EXCL);
    // A copy is made with the mode the umask leaves, not the source's: it is set here to the one a
    // build's own file gets.
    chmodSync(path, FILE_MODE);
  });
  try {
    placeTemp(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Removes `path` under the build directory. An intermediate component that is a symbolic link is
 *  unlinked itself and the removal stops there: recursing through it would delete another
 *  directory's files. */
export function removeBuildPath(buildDir: string, path: string): void {
  const root = resolve(buildDir);
  const target = resolve(path);
  if (!strictlyInside(root, target)) {
    throw new Error(`native: refusing to remove ${path}: it is outside the build directory ${buildDir}`);
  }
  let current = root;
  const parts = relative(root, target).split(sep);
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const held = lstatIfPresent(current);
    if (held === null) return;
    if (held.isSymbolicLink()) {
      rmSync(current, { force: true });
      return;
    }
    if (!held.isDirectory()) return;
  }
  // A link or a file at the path is removed itself; a real directory's entries are removed one at
  // a time (see removeTree), so a link inside it is unlinked rather than followed.
  removeTree(target);
}

/** Removes what a tool wrote at `path` before it writes again. A link or anything that isn't a
 *  regular file goes, so the tool that follows is never given a link to write through; a regular
 *  file stays, since the tool replaces it. */
export function clearToolOutput(buildDir: string, path: string): void {
  const root = resolve(buildDir);
  const target = resolve(path);
  if (!strictlyInside(root, target)) {
    throw new Error(`native: refusing to write ${path}: it is outside the build directory ${buildDir}`);
  }
  ensureParentDir(buildDir, root, dirname(target));
  const held = lstatIfPresent(target);
  if (held !== null && !held.isFile()) removeTree(target);
}
