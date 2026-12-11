// The files a folder holds, for the directory pickers a web app can open: an <input type="file">
// with webkitdirectory, and the File System Access API's directory handle. The walk stays inside
// the folder the user picked — a symbolic link is not followed, so a link out of the folder can
// never put a file from elsewhere in the list — and it is bounded, so a pathological tree can't
// run forever.

import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/** One file a folder walk found: where it is, its path inside the folder, and its size. */
export interface DirFile {
  /** The absolute path on disk. */
  path: string;
  /** The path inside the picked folder, with "/" between the parts ("shots/a.png"). */
  relativePath: string;
  /** The file's own name. */
  name: string;
  /** The size in bytes, or 0 when it couldn't be read. */
  size: number;
}

/** How deep a walk goes, and how many files it takes, before it stops. */
const MAX_DEPTH = 64;
const MAX_FILES = 100000;

/** A name a folder walk never enters: the two directory entries it doesn't list, and the
 *  metadata files a desktop leaves in a folder on a Mac. */
function skipped(name: string): boolean {
  return name === "." || name === ".." || name === ".DS_Store";
}

/**
 * Every file under `dir`, depth first with names in order, as paths inside `dir`. Symbolic links
 * are left out: a link to a folder outside the picked one would escape it, and a link to a folder
 * above it would loop the walk.
 */
export async function filesUnder(dir: string): Promise<DirFile[]> {
  const out: DirFile[] = [];
  await walk(dir, "", 0, out);
  return out;
}

async function walk(dir: string, relative: string, depth: number, out: DirFile[]): Promise<void> {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  names.sort();
  for (const name of names) {
    if (skipped(name) || out.length >= MAX_FILES) continue;
    const path = join(dir, name);
    const rel = relative === "" ? name : relative + "/" + name;
    let link = false;
    let directory = false;
    let file = false;
    let size = 0;
    try {
      const info = await lstat(path);
      link = info.isSymbolicLink();
      directory = info.isDirectory();
      file = info.isFile();
      size = info.size;
    } catch {
      continue;
    }
    if (link) continue;
    if (directory) {
      await walk(path, rel, depth + 1, out);
      continue;
    }
    if (file) out.push({ path, relativePath: rel, name, size: size < 0 ? 0 : size });
  }
}
