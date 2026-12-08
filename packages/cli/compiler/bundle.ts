// The files a built app reads at runtime, copied into its bundle.
//
// A built app is self-contained: its images, @font-face files, the files its scripts fetch and
// the style sheets it links are copied next to the executable (inside the .app's Resources on
// macOS) and every path the build writes into a table is relative to that directory. Assets keep
// the place they had in the app, so a page-relative URL still names the same file at runtime: a
// script that sets an Image's src, or fetches a URL the build couldn't see, resolves it against
// the bundle just as it resolved against the app's directory before.

import { type Stats, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

/** One file the bundle holds: where it comes from and where it goes, relative to the bundle. */
export interface BundleFile {
  source: string;
  /** The file's path inside the bundle, with "/" separators. */
  dest: string;
}

/** A hash of a file's bytes, for naming a copy of a file that has no place in the app dir. */
function contentHash(file: string): string {
  return createHash("sha1").update(readFileSync(file)).digest("hex");
}

/** The directory a build serves at the app's root: `public` beside the page, when there is one.
 *  Its files are copied into the bundle as they are, so a URL the build never saw still resolves
 *  (see docs/cli.md). */
export function publicDirOf(appDir: string): string | null {
  const dir = join(appDir, "public");
  try {
    return statSync(dir).isDirectory() ? dir : null;
  } catch {
    return null;
  }
}

/** Whether `file` is `dir` itself or a path below it. */
function under(dir: string, file: string): boolean {
  const rel = relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Collects the files a build refers to, giving each the path it will have in the bundle. The
 * same source is only ever added once, and two different sources never share a path: a file
 * outside the app directory is stored under a name made from its content, and a clash between
 * two names (which only a case-insensitive filesystem would have) takes a numbered suffix.
 *
 * A `public` directory beside the page is the app's site root, as it is for the web's build
 * tools: its files keep the paths they have under it, and a runtime URL under the root names
 * one of them.
 */
export class AssetBundle {
  private readonly appDir: string;
  private readonly publicDir: string | null;
  private readonly bySource = new Map<string, string>();
  private readonly used = new Set<string>();
  /** The files to copy, in the order they were first referred to. */
  readonly files: BundleFile[] = [];

  constructor(appDir: string, publicDir: string | null = null) {
    this.appDir = appDir;
    this.publicDir = publicDir;
  }

  /**
   * The path a referenced file has in the bundle, adding it if this is its first reference. A
   * `preferred` name is used when the build knows a good one (a data: image decoded to a file
   * of its own); otherwise the file keeps the path it has relative to the app, and one from
   * outside the app is named by its content.
   */
  add(source: string, preferred?: string): string {
    const hit = this.bySource.get(source);
    if (hit !== undefined) return hit;
    const dest = this.unique(preferred ?? this.nameFor(source));
    this.bySource.set(source, dest);
    this.used.add(dest.toLowerCase());
    this.files.push({ source, dest });
    return dest;
  }

  /** Notes a file the build reads but the runtime doesn't (a linked style sheet). */
  copy(source: string): string {
    return this.add(source);
  }

  /**
   * Adds every file in the public directory as it is, at the path it has under that directory.
   * The directory is copied into the build whole, so a URL the build never saw still names a
   * file at runtime.
   */
  addPublicDir(): void {
    if (this.publicDir === null) return;
    const visited = new Set<string>();
    const walk = (at: string): void => {
      // A directory symlink is followed, and a loop through one stops where it closes.
      const real = realpathSync(at);
      if (visited.has(real)) return;
      visited.add(real);
      const entries = readdirSync(at, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        const source = join(at, entry.name);
        const stat = entry.isSymbolicLink() ? statSync(source, { throwIfNoEntry: false }) : entry;
        if (stat === undefined) continue;
        if (stat.isDirectory()) walk(source);
        else if (stat.isFile()) this.add(source);
      }
    };
    walk(this.publicDir);
  }

  /** The file's path in the bundle, whether or not anything has referred to it yet. */
  private nameFor(source: string): string {
    // A public file is named from the public directory: that directory is the site root, and a
    // URL never spells it out.
    const root = this.publicDir !== null && under(this.publicDir, source) ? this.publicDir : this.appDir;
    const rel = relative(root, source);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
    // A file the app reaches outside its directories (a data: image, a sheet's @import from
    // elsewhere): a content name is stable across builds and machines.
    const ext = extname(source);
    const stem = basename(source, ext);
    return `_external/${contentHash(source).slice(0, 12)}-${stem}${ext}`;
  }

  /** The name, with a number appended before the extension until it is free. */
  private unique(name: string): string {
    let candidate = name;
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let n = 2; this.used.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}${ext}`;
    return candidate;
  }
}

/** What copying a bundle wrote, for the build's summary line. */
export interface BundleCopy {
  count: number;
  bytes: number;
}

/** The directory entry at `path`, without following it, or null when there is none. */
export function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Removes `path` without ever following a symbolic link: a link is unlinked, a file is removed,
 *  and a directory's entries are removed one at a time so a linked entry is unlinked rather than
 *  recursed through. */
export function removeTree(path: string): void {
  const info = lstatIfPresent(path);
  if (info === null) return;
  if (info.isSymbolicLink() || !info.isDirectory()) {
    rmSync(path, { force: true });
    return;
  }
  for (const name of readdirSync(path)) removeTree(join(path, name));
  // The directory is empty now, but rmSync refuses a directory without `recursive`.
  rmSync(path, { recursive: true, force: true });
}

/** Removes a symbolic link beside the executable that pointed into the bundle's resources and
 *  whose target is gone: a runtime data file an earlier build installed. Any other link in that
 *  directory — dangling or not, into the resources or not — is left alone. */
export function removeStaleRuntimeLinks(beside: string, resources: string): void {
  if (!existsSync(beside)) return;
  const root = resolve(resources);
  for (const name of readdirSync(beside)) {
    const link = join(beside, name);
    const held = lstatIfPresent(link);
    if (held === null || !held.isSymbolicLink() || existsSync(link)) continue;
    let target: string;
    try {
      target = resolve(beside, readlinkSync(link));
    } catch {
      continue;
    }
    if (target === root || target.startsWith(root + sep)) rmSync(link, { force: true });
  }
}

/** Refuses a write whose destination directory does not resolve inside the build's output root:
 *  a symbolic link planted in the output could otherwise aim a copy at another directory. */
export function assertInsideOutput(path: string, root: string): void {
  const real = realpathSync(path);
  const realRoot = realpathSync(root);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) {
    throw new Error(`native: refusing to write ${path}: its directory resolves to ${real}, outside ${realRoot}`);
  }
}

/** Moves a runtime data file into place without following any link: a fresh temporary directory
 *  beside the destination holds the copy (so a filename planted there cannot redirect it), the
 *  destination may not be a symbolic link or a directory, and the destination's directory must
 *  resolve inside the output root. */
export function installRuntimeDataFile(from: string, to: string, root: string): void {
  const existing = lstatIfPresent(to);
  if (existing !== null) {
    if (existing.isSymbolicLink()) throw new Error(`native: refusing to replace ${to}: it is a symbolic link`);
    if (!existing.isFile()) throw new Error(`native: refusing to replace ${to}: it is not a regular file`);
  }
  const parent = dirname(to);
  mkdirSync(parent, { recursive: true });
  assertInsideOutput(parent, root);
  const tempDir = mkdtempSync(join(parent, ".native-data-"));
  try {
    const temp = join(tempDir, basename(to));
    copyFileSync(from, temp);
    if (existing !== null) rmSync(to, { force: true });
    renameSync(temp, to);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  rmSync(from, { force: true });
}

/** Empties a bundle directory of what an earlier build left there, keeping the regular files
 *  named in `keep`. A symbolic link at `dir` is removed itself, never followed — clearing
 *  through one would delete another directory's files with the builder's permissions — and a
 *  real directory must resolve inside `root`, the build's output, so deletion stays under it.
 *  A kept name is checked too: only a regular file survives, so a planted link or directory
 *  cannot be carried across a clean under a name the build expected. */
export function clearBundleDir(dir: string, keep: readonly string[] = [], root: string = dir): void {
  const existing = lstatIfPresent(dir);
  if (existing === null) return;
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    rmSync(dir, { force: true });
    return;
  }
  const realDir = realpathSync(dir);
  const realRoot = realpathSync(root);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
    throw new Error(`native: refusing to clear ${dir}: it resolves to ${realDir}, outside ${realRoot}`);
  }
  const kept = new Set(keep);
  for (const name of readdirSync(dir)) {
    // Only a regular file is ever kept: a directory (which could hold a link a later write
    // follows) or a symbolic link a project planted goes with everything else.
    if (!kept.has(name)) {
      removeTree(join(dir, name));
      continue;
    }
    const held = lstatIfPresent(join(dir, name));
    if (held === null || held.isSymbolicLink() || !held.isFile()) removeTree(join(dir, name));
  }
}

/**
 * Writes the bundle's files under `dir`, replacing what an earlier build left there. The
 * directory is the build's own (the .app's Resources, or the one beside the executable), so
 * anything stale in it goes; a file that can't be read is a build error naming it.
 */
export function copyBundle(files: readonly BundleFile[], dir: string, keep: readonly string[] = [],
  root: string = dir): BundleCopy {
  // A build replaces the app's own files, but the runtime's data files stay: a symbolic link
  // beside the executable points at each one, and a page-only build runs no compiler to put it
  // back. Everything else the earlier build copied is removed.
  clearBundleDir(dir, keep, root);
  mkdirSync(dir, { recursive: true });
  let bytes = 0;
  for (const file of files) {
    if (!existsSync(file.source)) {
      throw new Error(`native: asset '${relative(process.cwd(), file.source) || file.source}' is missing`);
    }
    const dest = join(dir, ...file.dest.split("/"));
    const parent = dirname(dest);
    mkdirSync(parent, { recursive: true });
    assertInsideOutput(parent, root);
    const existing = lstatIfPresent(dest);
    if (existing !== null && existing.isSymbolicLink()) {
      throw new Error(`native: refusing to write ${dest}: it is a symbolic link`);
    }
    copyFileSync(file.source, dest);
    bytes += statSync(dest).size;
  }
  return { count: files.length, bytes };
}
