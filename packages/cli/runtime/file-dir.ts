// The files a folder holds, for the directory pickers a web app can open: an <input type="file">
// with webkitdirectory, and the File System Access API's directory handle. The walk stays inside
// the folder the user picked — it opens each directory without following a link and reads the
// entries through that open directory, so a link swapped in during the walk cannot put a file
// from elsewhere in the list — and it is bounded, so a pathological tree can't run forever.

import { join } from "node:path";
import { hostDirWalk } from "./host.ts";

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

/**
 * Every file under `dir`, depth first with names in order, as paths inside `dir`. The host opens
 * `dir` and every directory below it without following a link, and reports only regular files it
 * could open without following a link and whose identity matched the directory entry. A folder
 * that is a link, or becomes one during the walk, yields nothing from outside it.
 */
export async function filesUnder(dir: string): Promise<DirFile[]> {
  const out: DirFile[] = [];
  let relative = "";
  hostDirWalk(dir, (entry) => {
    if (entry.length === 0) return;
    const kind = entry[0];
    if (kind === "f") {
      relative = entry.slice(1);
      return;
    }
    if (kind !== "s") return;
    const size = Number(entry.slice(1));
    const cut = relative.lastIndexOf("/");
    const name = cut < 0 ? relative : relative.slice(cut + 1);
    if (relative !== "" && name !== "") {
      out.push({ path: join(dir, relative), relativePath: relative, name, size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0 });
    }
    relative = "";
  });
  return out;
}
