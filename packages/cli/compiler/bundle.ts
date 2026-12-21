// The files a built app reads at runtime, copied into its bundle.
//
// A built app is self-contained: its images, @font-face files, the files its scripts fetch and
// the style sheets it links are copied next to the executable (inside the .app's Resources on
// macOS) and every path the build writes into a table is relative to that directory. Assets keep
// the place they had in the app, so a page-relative URL still names the same file at runtime: a
// script that sets an Image's src, or fetches a URL the build couldn't see, resolves it against
// the bundle just as it resolved against the app's directory before.

import { type Stats, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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
        // A directory symlink is followed, so ask the link's target what it is; a plain entry
        // answers for itself. The two paths keep each stat call on one concrete type.
        if (entry.isSymbolicLink()) {
          const target = statSync(source, { throwIfNoEntry: false });
          if (target === undefined) continue;
          if (target.isDirectory()) walk(source);
          else if (target.isFile()) this.add(source);
        } else if (entry.isDirectory()) walk(source);
        else if (entry.isFile()) this.add(source);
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

/** A directory a build writes into, seen from a trusted root: `root` is a directory the build may
 *  rely on, and `segments` are the names below it, outermost first. */
export interface DirChain {
  root: string;
  segments: string[];
}

/** `lstat` a name without following it, treating a missing name (or a parent that is not a
 *  directory) as absent and preserving every other error: a failure the walk did not expect is
 *  the caller's to report, never a name to call a file. */
function lstatStrict(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** The canonical path of a directory the build may rely on, or null when it cannot be resolved. */
function canonicalDir(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Whether `path` is `dir` itself or a name below it, judged from the paths' text alone. */
function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

/** Platform aliases that are still the system's even when the output is nowhere near a trusted
 *  directory: macOS's root-level links into `/private`. */
const SYSTEM_ALIASES: readonly string[] = process.platform === "darwin" ? ["/tmp", "/var", "/etc"] : [];

/** The link spellings the walk may follow: the platform's own aliases (macOS's root-level links
 *  into `/private`), and every name on the way to the app, the working directory, home and the
 *  temporary directory that is itself a symbolic link (a home or temporary directory reached
 *  through a mounted path). A link is followed only when its own spelling is one of these; a
 *  target that merely sits under a trusted directory is not enough, or an ordinary link on an
 *  output path to one of them would pass the walk. */
function aliasSpellings(appDir: string | null): string[] {
  const spellings: string[] = [];
  const add = (path: string): void => {
    if (!spellings.includes(path)) spellings.push(path);
  };
  for (const alias of SYSTEM_ALIASES) add(alias);
  for (const dir of [appDir, process.cwd(), homedir(), tmpdir()]) {
    if (dir === null) continue;
    for (let at = resolve(dir); ; at = dirname(at)) {
      if (lstatIfPresent(at)?.isSymbolicLink() === true) add(at);
      const up = dirname(at);
      if (up === at) break;
    }
  }
  return spellings;
}

/** The directory a symbolic link at `link` may be followed to: its canonical target, when the
 *  link's own spelling is a recognized alias (see aliasSpellings). A dangling or looping link
 *  resolves to null without throwing, so the walk reports it as a link rather than failing to
 *  read it. */
function aliasTarget(link: string, aliases: readonly string[]): string | null {
  if (!aliases.includes(link)) return null;
  return canonicalDir(link);
}

/**
 * The chain for a directory outside the app's own: every name from the volume's root down is
 * inspected without following it, and only a recognized alias spelling is followed. The anchor is
 * the deepest component verified to be a real directory, so the names below it are exactly the
 * ones the build creates or writes through, and `makeChain` checks them again as it makes them.
 * Nothing in the output's own path is passed to `realpathSync` before it is inspected, so a link
 * planted at the destination — or at an ordinary directory above it — is reported instead of
 * trusted.
 */
function externalChain(target: string, aliases: readonly string[]): DirChain {
  const volume = parse(target).root;
  const rest = relative(volume, target);
  const parts = rest === "" ? [] : rest.split(sep);
  let root = volume;
  let at = 0;
  while (at < parts.length) {
    const next = join(root, parts[at]);
    const held = lstatStrict(next);
    if (held === null) break;
    if (held.isSymbolicLink()) {
      const real = aliasTarget(next, aliases);
      if (real === null) break;
      root = real;
      at++;
      continue;
    }
    if (!held.isDirectory()) break;
    root = next;
    at++;
  }
  return { root, segments: parts.slice(at) };
}

/**
 * The chain of names from a trusted root down to `dir`.
 *
 * Inside `appDir` the root is the app directory's canonical path, so every component below it is
 * the project's and is checked one at a time, while a link above it (macOS's `/tmp` ->
 * `/private/tmp`, `/var` -> `/private/var`) belongs to the system and is followed. An output may
 * name the app either way — through the path the caller typed or through its canonical spelling —
 * so both are recognized before an output is called external.
 *
 * Outside it — an `-o` path pointing anywhere else — the walk starts at the volume's root and
 * follows nothing but a recognized alias spelling (see aliasSpellings), so links at any of the
 * output's own components are found.
 */
export function dirChain(dir: string, appDir: string | null = null): DirChain {
  const target = resolve(dir);
  if (appDir !== null) {
    const lexical = resolve(appDir);
    const canonical = canonicalDir(lexical);
    for (const root of canonical === null || canonical === lexical ? [lexical] : [lexical, canonical]) {
      if (!inside(root, target)) continue;
      const rel = relative(root, target);
      const segments = rel === "" ? [] : rel.split(sep);
      return { root: canonical !== null ? canonical : root, segments };
    }
  }
  return externalChain(target, aliasSpellings(appDir));
}

/** The first directory in `chain` that exists and is a symbolic link or not a directory, with whether
 *  it is a link, or null when every directory that exists in it is a real one. A name that does not
 *  exist yet ends the walk: the build is about to create it, and the ones below it. */
export function linkedComponent(chain: DirChain): { path: string; link: boolean } | null {
  let current = chain.root;
  for (const segment of chain.segments) {
    current = join(current, segment);
    const held = lstatStrict(current);
    if (held === null) return null;
    if (held.isSymbolicLink()) return { path: current, link: true };
    if (!held.isDirectory()) return { path: current, link: false };
  }
  return null;
}

/** Creates every name in `chain` that is missing, one at a time from the trusted root, and checks
 *  each one it finds or makes: a symbolic link or a file where a directory must go is answered
 *  rather than carried through, so no directory below it is created somewhere else. A name made
 *  between the check and the call is read back and answered the same way; any other failure
 *  (permission, storage) is preserved for the caller instead of being reported as a file. */
export function makeChain(chain: DirChain): { path: string; link: boolean } | null {
  let current = chain.root;
  for (const segment of chain.segments) {
    current = join(current, segment);
    let held = lstatStrict(current);
    if (held === null) {
      try {
        mkdirSync(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOENT" && code !== "ENOTDIR") throw error;
        held = lstatStrict(current);
        if (held === null) throw error;
      }
      if (held === null) held = lstatStrict(current);
    }
    if (held === null) return { path: current, link: false };
    if (held.isSymbolicLink()) return { path: current, link: true };
    if (!held.isDirectory()) return { path: current, link: false };
  }
  return null;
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

/** Puts a copy of `from` at `to` through the same checked path a fresh build's output takes: the
 *  directory that holds the name is made one name at a time from `root`, so a link planted at one
 *  of them is refused rather than followed, and the copy lands under a fresh exclusive name in a
 *  directory of its own and is renamed into place, so a link planted at the final name is replaced
 *  rather than written through. */
export function placeFileChecked(from: string, to: string, root: string,
  options: { mode?: number; replaceExisting?: boolean } = {}): void {
  const parent = dirname(to);
  const bad = makeChain(dirChain(parent, root));
  if (bad !== null) {
    throw new Error(`native: refusing to write ${to}: ${bad.path} is ${bad.link ? "a symbolic link" : "a file"}, not a directory`);
  }
  assertInsideOutput(parent, root);
  const tempDir = mkdtempSync(join(parent, ".native-write-"));
  try {
    const temp = join(tempDir, basename(to));
    copyFileSync(from, temp);
    if (options.mode !== undefined) chmodSync(temp, options.mode);
    if (options.replaceExisting === true) {
      const held = lstatIfPresent(to);
      if (held !== null && !held.isFile()) rmSync(to, { force: true });
    }
    renameSync(temp, to);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Moves a runtime data file into place without following any link: a fresh temporary directory
 *  beside the destination holds the copy (so a filename planted there cannot redirect it), the
 *  destination may not be a symbolic link or a directory, and the destination's directory must
 *  resolve inside the output root. `mode`, when given, is the mode the installed file gets: a file
 *  a build keeps in `.native` is 0600, while one beside an executable is left to the umask. */
export function installRuntimeDataFile(from: string, to: string, root: string, mode?: number): void {
  const existing = lstatIfPresent(to);
  if (existing !== null) {
    if (existing.isSymbolicLink()) throw new Error(`native: refusing to replace ${to}: it is a symbolic link`);
    if (!existing.isFile()) throw new Error(`native: refusing to replace ${to}: it is not a regular file`);
  }
  placeFileChecked(from, to, root, { replaceExisting: true, mode });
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
    // Every directory between the bundle's own and the file is made one name at a time: a link
    // planted at one of them would otherwise carry this copy outside the bundle.
    const bad = makeChain(dirChain(parent, dir));
    if (bad !== null) {
      throw new Error(`native: refusing to write ${dest}: ${bad.path} is ${bad.link ? "a symbolic link" : "a file"}, not a directory`);
    }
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
