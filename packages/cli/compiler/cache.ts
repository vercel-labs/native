// The build cache behind native: every input a build reads is hashed, and a build whose
// hashes all match one an earlier build stored reuses that build's executable instead of
// running scriptc again.
//
// There are two keys. The fast key covers the app's own files, the SDK's runtime, the
// installed dependencies' file metadata, and the toolchain: it is cheap enough to compute
// before the front end runs, so an unchanged build never parses HTML or CSS. The program
// key adds every module the build wrote into .native (the generated page tables, the copied
// app modules, the vendored dependencies and their declarations), so a change to a vendored
// file that the app's own files don't show still misses.
//
// An entry holds the executable, the compiled page tables a release build reads from its bundle,
// the dev build's tables, the warnings the build printed and a manifest of every module with its
// content hash. The manifest is what tells a dev session which modules an edit changed.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { dirChain, makeChain, placeFileChecked, publicDirOf, type BundleFile } from "./bundle.ts";
import { copyIntoBuildDir, prepareBuildDir, writeBuildFile } from "./build-dir.ts";
import type { ElementSet } from "./element-set.ts";
import { installedPackage, nodeModulesDirs } from "./installed.ts";
import { findScriptc, PLACEHOLDER_BYTES } from "./scriptc.ts";
import { PAGE_TABLES_FILE } from "../shared/page-tables.ts";
import { NATIVE_BINARY } from "./root.ts";

/** The on-disk format of an entry and of the manifest it carries. */
const SCHEMA = 3;

/** Environment variables that change what scriptc compiles or how native writes it. The
 *  caches' own knobs and scriptc's timing output are not part of a build. */
const ENV_PREFIXES = ["SCRIPTC_", "NATIVE_"];
const ENV_IGNORED = new Set([
  "NATIVE_CACHE_DIR",
  "NATIVE_NO_CACHE",
  "NATIVE_CACHE_MAX_MB",
  // Where the executable finds its sources and how it was built, which the sdk and toolchain
  // digests already cover, and its own debugging output.
  "NATIVE_SDK_ROOT",
  "NATIVE_SDK_BINARY",
  "NATIVE_DEBUG",
  "SCRIPTC_CACHE_DIR",
  "SCRIPTC_NO_CACHE",
  "SCRIPTC_STATE_DIR",
  "SCRIPTC_TIMING",
]);

/** A module's logical name and the digest of its content. */
export type Manifest = Map<string, string>;

export interface CacheOptions {
  /** The app directory. */
  appDir: string;
  /** The executable the build writes. */
  out: string;
  /** A dev build has its own tables and debug paths. */
  dev: boolean;
  /** A `--release` build writes the app's identity and is signed, so its executable isn't the
   *  plain build's: the cache keeps the two apart. */
  packaged?: boolean;
  /** The SDK checkout the compiler runs from. */
  root: string;
  /** The page the build was asked for, before it was resolved to the directory's index.html. */
  input: string;
  /** The digest of the build's feature decisions, when it made one (see features.ts). */
  features?: string;
}

function isElementSet(value: unknown): value is ElementSet {
  if (typeof value !== "object" || value === null) return false;
  const set = value as { tags?: unknown; complete?: unknown };
  return Array.isArray(set.tags) && set.tags.every((tag) => typeof tag === "string") && typeof set.complete === "boolean";
}

export interface CacheEntry {
  /** The program key. */
  key: string;
  /** The fast key the entry was stored under. */
  fast: string;
  out: string;
  dev: boolean;
  /** Bytes of the executable. */
  bytes: number;
  /** The page's compiled statistics, as the summary line prints them. */
  summary: string;
  /** The front end's diagnostics, as the build printed them. */
  diagnostics: string;
  /** What scriptc printed, with the SDK's own warnings tidied away. */
  stderr: string;
  /** Every module in the program, by logical name. */
  files: Manifest;
  /** The identity of the program the executable compiles (see programIdentity), or "" when the
   *  entry predates it. */
  program: string;
  /** Whether the entry carries the page tables a release build reads from its bundle. */
  pageTables: boolean;
  /** The app's own files, copied into the bundle whenever the entry is restored. */
  assets: BundleFile[];
  /** The page's title, for the app bundle's Info.plist. */
  title: string;
  /** The element interfaces the build can construct, so a cache hit writes the build's fact. */
  elementSet?: ElementSet;
  /** The entry's directory. */
  dir: string;
}

/** True unless the user turned the cache off. */
export function cacheEnabled(): boolean {
  const value = process.env["NATIVE_NO_CACHE"];
  return value === undefined || value === "" || value === "0";
}

/** The root of the build cache: NATIVE_CACHE_DIR, else the platform's cache directory. */
export function cacheRoot(): string {
  const named = process.env["NATIVE_CACHE_DIR"];
  if (named !== undefined && named !== "") return resolve(named);
  const xdg = process.env["XDG_CACHE_HOME"];
  const base = xdg !== undefined && xdg !== "" ? xdg : join(homedir(), ".cache");
  return join(base, "native", "build");
}

/** The largest cache in MB; NATIVE_CACHE_MAX_MB overrides the default. 0 or less keeps every
 *  entry. */
function cacheMaxBytes(): number {
  const raw = process.env["NATIVE_CACHE_MAX_MB"];
  const mb = raw === undefined || raw === "" ? 4096 : Number(raw);
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 0;
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** A file's content, byte for byte: a font or an image is not text. */
export function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** A digest of a set of named digests, in a fixed order. */
function digestOf(parts: Iterable<readonly [string, string]>): string {
  const pairs = [...parts].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash("sha256");
  for (const [name, value] of pairs) {
    hash.update(name.replace(/\\/g, "/"));
    hash.update("\0");
    hash.update(value);
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** Every file under `dir`, depth first, as paths relative to it. Directories named in
 *  `skip` (at any depth) are left out, as is a directory `skipDir` rejects, and files
 *  `skipFile` rejects. */
function walk(dir: string, skip: ReadonlySet<string>, skipFile: (rel: string) => boolean = () => false, skipDir: (rel: string) => boolean = () => false): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (path: string, prefix: string): void => {
    // A linked directory is followed, but only once: a workspace package or a link back up
    // the tree would otherwise be walked twice or never end.
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    for (const name of readdirSync(path)) {
      if (skip.has(name)) continue;
      const child = join(path, name);
      const rel = prefix === "" ? name : prefix + "/" + name;
      const stat = statSync(child);
      if (stat.isDirectory()) {
        if (!skipDir(rel)) visit(child, rel);
        continue;
      }
      if (stat.isFile() && !skipFile(rel)) found.push(rel);
    }
  };
  visit(dir, "");
  return found.sort();
}

/** The digest of a directory's files' contents. */
function hashDirectory(dir: string, skip: ReadonlySet<string>, skipFile?: (rel: string) => boolean, skipDir?: (rel: string) => boolean): string {
  return digestOf(walk(dir, skip, skipFile, skipDir).map((rel) => [rel, hashFile(join(dir, rel))] as const));
}

/** The SDK's own sources: the runtime, the shared CSS parser and the host, whose content
 *  decides both the generated tables and the executable. */
export function sdkDigest(root: string): string {
  const dirs = ["runtime", "shared", "host"];
  const manifest: [string, string][] = [];
  for (const dir of dirs) {
    for (const rel of walk(join(root, dir), new Set(["node_modules"]))) {
      manifest.push([dir + "/" + rel, hashFile(join(root, dir, rel))]);
    }
  }
  return digestOf(manifest);
}

/** The compiler's identity: the native sources, the scriptc version and the compiled
 *  compiler binary. A different compiler must not answer from another one's entries. */
const toolchainDigests = new Map<string, string>();
export function toolchainDigest(root: string): string {
  const hit = toolchainDigests.get(root);
  if (hit !== undefined) return hit;
  const manifest: [string, string][] = [];
  // The compiler's own sources decide how a page becomes generated code.
  // A checkout runs compiler/, and an installed CLI the bundle of it in dist/.
  for (const dir of ["compiler", "dist"]) {
    for (const rel of walk(join(root, dir), new Set(["node_modules", ".native"]))) {
      manifest.push([dir + "/" + rel, hashFile(join(root, dir, rel))]);
    }
  }
  for (const name of ["package.json", "package-lock.json"]) {
    try {
      manifest.push([name, hashFile(join(root, name))]);
    } catch {
      // A checkout without a manifest or a lockfile still builds; it just has one more
      // shared key.
    }
  }
  // The native executable has no compiler/ sources beside it: the executable itself is the
  // compiler, named by its size and modification time like scriptc's below.
  if (NATIVE_BINARY) {
    try {
      const stat = statSync(realpathSync(process.execPath));
      manifest.push(["executable", `${stat.size}:${stat.mtimeMs}`]);
    } catch {
      manifest.push(["executable", process.execPath]);
    }
  }
  // scriptc as the build finds it: installed beside native, hoisted (npm) or nested (pnpm).
  const scriptcDir = installedPackage(root, "scriptc") ?? join(root, "node_modules", "scriptc");
  const scriptc = join(scriptcDir, "package.json");
  try {
    manifest.push(["scriptc/package.json", hashFile(scriptc)]);
  } catch {
    // scriptc may be on PATH; the version it reports is then the only identity it has.
  }
  // The compiler binary is 90 MB: its size and modification time name it without reading it.
  for (const bin of ["scriptc.exe", "scriptc"]) {
    const path = join(scriptcDir, "bin", bin);
    try {
      const stat = statSync(path);
      manifest.push(["scriptc/bin/" + bin, `${stat.size}:${stat.mtimeMs}`]);
      break;
    } catch {
      // The other name, or scriptc isn't installed here.
    }
  }
  manifest.push(["node", process.version], ["platform", process.platform], ["arch", process.arch]);
  const digest = digestOf(manifest);
  toolchainDigests.set(root, digest);
  return digest;
}

/** The build-affecting environment, sorted. */
function environmentDigest(): string {
  const manifest: [string, string][] = [];
  for (const name of Object.keys(process.env).sort()) {
    if (!ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) || ENV_IGNORED.has(name)) continue;
    const value = process.env[name];
    if (value !== undefined) manifest.push([name, value]);
  }
  return digestOf(manifest);
}

/** A digest of the installed dependency tree's file names, sizes and modification times.
 *  This is a fast key: it notices an `npm install`, an added or removed package, or a file
 *  a package's postinstall rewrote. The program key hashes the vendored copies' content. */
function nodeModulesDigest(appDir: string): string {
  const dir = join(appDir, "node_modules");
  if (!existsSync(dir)) return "none";
  const manifest: [string, string][] = [];
  for (const rel of walk(dir, new Set())) {
    const stat = statSync(join(dir, rel));
    manifest.push([rel, `${stat.size}:${stat.mtimeMs}`]);
  }
  const locks: [string, string][] = [];
  for (const lock of [".package-lock.json", "package.json"]) {
    try {
      locks.push([lock, hashFile(join(dir, lock))]);
    } catch {
      // npm's hidden lockfile is optional; a tree installed another way has no lockfile.
    }
  }
  return digestOf([...manifest, ...locks]);
}

/** The files a compiler's own manifest (`scriptc.exe.json`, beside the executable) names in its
 *  dist: the JS frontend, the TypeScript it embeds, the runtime sources it compiles with, and the
 *  declarations it type-checks against. */
const COMPILER_DIST_FILES = ["tsc_ts", "ts7", "runtime_sources", "declarations", "lib_diagnostics",
  "wasi_node_runner"] as const;

/** Compiler and runtime-pack identities, by the path they belong to: a process computes each once.
 *  `forgetCacheIdentities` lets a test that patches in place ask again. */
const compilerIdentities = new Map<string, string>();
const runtimePackIdentities = new Map<string, string>();
/** The compiler a wrapper runs, and the version an opaque one reports: computed once per wrapper. */
const wrappedCompilers = new Map<string, string | null>();
const compilerVersions = new Map<string, string>();

/** The compiler a build runs: the path findScriptc() resolves, its size and mtime, and the files
 *  its manifest names in its dist, content-hashed. A compiler swapped at the same path — agents
 *  patch a dist file in place and can keep its mtime — is a different compiler, and the cache
 *  must not answer with the executable that compiler produced. */
/** The executable file itself. Its path, size, mtime, inode and ctime name it: a replacement —
 *  even one that keeps the size and restores the mtime — moves the inode or the ctime, which a
 *  tool cannot set. A file small enough to read without slowing a build is content-hashed too, so
 *  a wrapper or a test binary rewritten in place with everything else preserved still changes the
 *  identity. The released compiler is a ~100 MB binary and is never read here. */
const SMALL_EXECUTABLE_BYTES = 8 * 1024 * 1024;

function executableIdentity(path: string): string {
  try {
    const st = statSync(path);
    const identity = `${path}:${st.size}:${Math.floor(st.mtimeMs)}:${st.ino}:${Math.floor(st.ctimeMs)}`;
    return st.size <= SMALL_EXECUTABLE_BYTES ? `${identity}:${hashFile(path)}` : identity;
  } catch {
    return `${path}:missing`;
  }
}

/** Where the compiler really is: a project's compiler is often a symlink (pnpm's bin link, a
 *  packaged install's swap), and the manifest and the entries it names sit beside the real file,
 *  so the file is resolved before its directory is taken. */
function realExecutablePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A compiler executable's own identity: its path, size, mtime, inode and ctime (and content,
 *  when small enough to read), plus the files its manifest names in its dist. `manifest` says
 *  whether one was found: a compiler without one is a wrapper, and the compiler it runs decides
 *  the rest. */
function installedCompilerIdentity(path: string): { identity: string; manifest: boolean } {
  // The executable's own identity is kept even when a manifest is found: a binary swapped in
  // place while its dist stays the same is still a different compiler.
  const executable = executableIdentity(path);
  try {
    // The manifest's entries are relative to where the compiler really lives: pnpm links
    // node_modules/scriptc to the store, and the entries' ../../../../ paths only resolve from
    // the real directory, not from the path a project sees.
    const manifestDir = dirname(realExecutablePath(path));
    // An installed compiler's manifest is scriptc.exe.json; a platform package's own binary sits
    // beside scriptc.json, which names the same dist files when the install script never ran.
    let manifestPath = join(manifestDir, "scriptc.exe.json");
    if (!existsSync(manifestPath)) manifestPath = join(manifestDir, "scriptc.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const parts: [string, string][] = [["manifest", hashFile(manifestPath)]];
    for (const key of COMPILER_DIST_FILES) {
      const rel = manifest[key];
      if (typeof rel !== "string") continue;
      const target = resolve(manifestDir, rel);
      try {
        const st = statSync(target);
        if (st.isDirectory()) parts.push([key, hashDirectory(target, new Set())]);
        else if (st.isFile()) parts.push([key, hashFile(target)]);
      } catch {
        // A manifest entry this install does not carry.
      }
    }
    // A version (or build id) the manifest states is part of what it names: a toolchain rebuilt
    // at another commit but with the same dist files still reports a different one.
    const version = manifest["compiler_version"] ?? manifest["build_id"] ?? manifest["buildId"];
    if (typeof version === "string") parts.push(["version", version]);
    return { identity: `${executable}:${digestOf(parts)}`, manifest: true };
  } catch {
    return { identity: executable, manifest: false };
  }
}

/** The compiler a wrapper runs: a source-built toolchain keeps its native compiler in `bin/`
 *  at or above the JavaScript front end (`packages/cli/dist/main.js`), and an installed one
 *  under `node_modules/scriptc` or its platform package. The wrapper's dist does not change when
 *  the toolchain below it is rebuilt, so this is what the cache must key on. */
function compilerBelowEntry(entryDir: string, wrapper: string): string | null {
  const skip = realExecutablePath(wrapper);
  const first = (base: string, rels: string[][]): string | null => {
    for (const rel of rels) {
      const path = join(base, ...rel);
      // The wrapper itself often sits in a `bin` directory an upward search passes: it is the
      // front end being wrapped, not the compiler under it.
      if (existsSync(path) && realExecutablePath(path) !== skip) return path;
    }
    return null;
  };
  for (let base = entryDir; ; base = dirname(base)) {
    const hit = first(base, [["bin", "scriptc.exe"], ["bin", "scriptc"],
      ["packages", "cli", "bin", "scriptc.exe"], ["packages", "cli", "bin", "scriptc"]]);
    if (hit !== null) return hit;
    if (dirname(base) === base) break;
  }
  const pkg = installedPackage(entryDir, "scriptc");
  let placeholder: string | null = null;
  if (pkg !== null) {
    for (const rel of [["bin", "scriptc.exe"], ["bin", "scriptc"]]) {
      const path = join(pkg, ...rel);
      if (!existsSync(path) || realExecutablePath(path) === skip) continue;
      // scriptc ships a placeholder until its install script swaps the release binary in. The
      // compiler that runs then is the platform package's, so that is the one to key on.
      try {
        if (statSync(path).size <= PLACEHOLDER_BYTES) {
          placeholder = path;
          continue;
        }
      } catch {
        continue;
      }
      return path;
    }
  }
  const searched: string[] = [];
  for (const from of pkg === null ? [entryDir] : [pkg, entryDir]) {
    for (const modules of nodeModulesDirs(from)) if (!searched.includes(modules)) searched.push(modules);
  }
  for (const modules of searched) {
    const scoped = join(modules, "@scriptc");
    if (!existsSync(scoped)) continue;
    for (const name of readdirSync(scoped)) {
      if (!name.startsWith("cli-")) continue;
      const hit = first(join(scoped, name), [["dist", "bin", "scriptc.exe"], ["bin", "scriptc.exe"],
        ["dist", "bin", "scriptc"], ["bin", "scriptc"]]);
      if (hit !== null) return hit;
    }
  }
  // An install whose platform package is missing has only the placeholder; its own identity is
  // all there is to key on.
  return placeholder;
}

/** The wrapper script's text, when it is a small text script (a binary is identified by its
 *  path, size and times instead). Null for anything else. */
function wrapperText(path: string): string | null {
  try {
    if (statSync(path).size > 1 << 20) return null;
    const text = readFileSync(path, "utf8");
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** The JavaScript entry a wrapper script runs, resolved the way the wrapper runs it. */
function wrapperEntry(path: string, text: string): string | null {
  const named = /(?:^|[^\w-])node\s+([^\s"']+\.(?:m?js|cjs))/m.exec(text);
  if (named === null) return null;
  try {
    // A linked wrapper names its entry beside its real location, not the link's.
    const entry = resolve(dirname(realExecutablePath(path)), named[1]!);
    return statSync(entry).isFile() ? entry : null;
  } catch {
    return null;
  }
}

/** The compiler behind a wrapper, remembered per wrapper path; null when the wrapper is not a
 *  script that names an entry, or nothing below the entry looks like a compiler. */
function wrappedCompiler(path: string): string | null {
  const remembered = wrappedCompilers.get(path);
  if (remembered !== undefined) return remembered;
  const text = wrapperText(path);
  const entry = text === null ? null : wrapperEntry(path, text);
  const found = entry === null ? null : compilerBelowEntry(dirname(entry), path);
  wrappedCompilers.set(path, found);
  return found;
}

/** The version a wrapper's compiler reports, asked of the wrapper itself. This is the identity a
 *  wrapper whose entry names no toolchain on disk has: a rebuild that changes what the compiler
 *  prints changes the key, and one that does not cannot be told apart. */
function compilerVersion(path: string): string {
  const remembered = compilerVersions.get(path);
  if (remembered !== undefined) return remembered;
  let version = "unknown";
  try {
    const run = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
    version = `${run.status}:${hashText(`${run.stdout ?? ""}\0${run.stderr ?? ""}`)}`;
  } catch {
    // A wrapper that cannot run has no version; its executable identity is all it has.
  }
  compilerVersions.set(path, version);
  return version;
}

function compilerIdentity(): string {
  const path = findScriptc();
  const remembered = compilerIdentities.get(path);
  if (remembered !== undefined) return remembered;
  const direct = installedCompilerIdentity(path);
  let identity = direct.identity;
  if (!direct.manifest) {
    // A compiler without a manifest is usually a wrapper around a checkout's own entry (a canary
    // build, a compiler built from source): its text names the JavaScript to run, that entry's
    // directory is the dist to hash, and the compiler below it is the toolchain that really
    // compiles. Keying on the wrapper alone reuses an executable the old toolchain built.
    identity = scriptWrapperIdentity(path) ?? identity;
  }
  compilerIdentities.set(path, identity);
  return identity;
}

/** The identity of a compiler that is a script rather than a packaged executable: the script's
 *  own content and its dist directory, then the compiler and the runtime pack it runs (or, when
 *  the wrapper names no entry a compiler can be found under, the version it reports). Null when
 *  the file is not a small text script. */
function scriptWrapperIdentity(path: string): string | null {
  const text = wrapperText(path);
  if (text === null) return null;
  const parts: [string, string][] = [["wrapper", hashFile(path)]];
  const entry = wrapperEntry(path, text);
  if (entry === null) {
    parts.push(["version", compilerVersion(path)]);
    return `${path}:${digestOf(parts)}`;
  }
  try {
    parts.push(["dist", hashDirectory(dirname(entry), new Set(["node_modules"]))]);
  } catch {
    // The entry went away between the resolution and the hash; the wrapper's own bytes remain.
  }
  const below = compilerBelowEntry(dirname(entry), path);
  parts.push(below === null ? ["version", compilerVersion(path)] : ["compiler", installedCompilerIdentity(below).identity]);
  return `${path}:${digestOf(parts)}`;
}

/** The runtime pack a build links against: its stamp, content-hashed (`runtime-pack.json` carries
 *  the unit digests that cover the pack). SCRIPTC_RUNTIME_PACK names one outright; otherwise the
 *  compiler's manifest names the pack it will use. */
/** The pack a compiler's own manifest names, resolved as the manifest's entries are. */
function packFromManifest(executable: string): string | null {
  try {
    const manifestDir = dirname(realExecutablePath(executable));
    let manifestPath = join(manifestDir, "scriptc.exe.json");
    if (!existsSync(manifestPath)) manifestPath = join(manifestDir, "scriptc.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      target?: unknown;
      runtime_pack?: unknown;
      runtime_packs?: { target?: string; path?: string }[];
    };
    const target = process.env["SCRIPTC_TARGET"];
    const chosen = target !== undefined && target !== ""
      ? manifest.runtime_packs?.find((pack) => pack.target === target)?.path
      : undefined;
    const rel = chosen ?? (typeof manifest.runtime_pack === "string" ? manifest.runtime_pack : undefined);
    if (rel !== undefined) return resolve(manifestDir, rel);
    // A platform package's manifest names no pack; the pack it builds against is its sibling
    // runtime package for the target it states.
    if (typeof manifest.target === "string" && manifest.target !== "") {
      for (const modules of nodeModulesDirs(manifestDir)) {
        const candidate = join(modules, "@scriptc", "runtime-" + manifest.target);
        if (existsSync(join(candidate, "package.json"))) return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function runtimePackDir(): string | null {
  const named = process.env["SCRIPTC_RUNTIME_PACK"];
  if (named !== undefined && named !== "") return named;
  // As above: the manifest and its entries live beside the compiler's real file. A wrapper has
  // no manifest of its own; the compiler it runs does, and that compiler's pack is the one a
  // build links against.
  const executable = findScriptc();
  const fromManifest = packFromManifest(executable);
  if (fromManifest !== null) return fromManifest;
  const wrapped = wrappedCompiler(executable);
  return wrapped === null ? null : packFromManifest(wrapped);
}

function runtimePackIdentity(): string {
  const dir = runtimePackDir();
  if (dir === null) return "none";
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // A pack path that does not exist is still a distinct identity by its name.
  }
  const remembered = runtimePackIdentities.get(real);
  if (remembered !== undefined) return remembered;
  let identity = `${real}:no-stamp`;
  for (const name of ["runtime-pack.json", "manifest.json"]) {
    try {
      identity = `${real}:${hashFile(join(real, name))}`;
      break;
    } catch {
      // Try the next stamp name.
    }
  }
  runtimePackIdentities.set(real, identity);
  return identity;
}

/** The runtime data files the pack's own manifest lists (`data[].path`), by pack directory. */
const runtimeDataNames = new Map<string, string[]>();

/**
 * The names of the runtime data files the runtime pack a build links against installs beside an
 * executable (ICU's icudt78l.dat today). These are the compiler's own names: a bundle cleanup
 * keeps a file only while it is one of them, so a project's build record or a planted link can
 * never name what survives. A name is the file installed beside the executable, which is the
 * last path component the pack lists.
 */
export function runtimeDataFileNames(): string[] {
  const dir = runtimePackDir();
  if (dir === null) return [];
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    // The name identifies a pack that is not there; it lists no data.
  }
  const remembered = runtimeDataNames.get(real);
  if (remembered !== undefined) return remembered;
  let names: string[] = [];
  for (const file of ["runtime-pack.json", "manifest.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(join(real, file), "utf8")) as { data?: unknown };
      if (!Array.isArray(parsed.data)) continue;
      const found: string[] = [];
      for (const entry of parsed.data) {
        if (entry === null || typeof entry !== "object") continue;
        const path = (entry as { path?: unknown }).path;
        if (typeof path !== "string") continue;
        const parts = path.split(/[\\/]/);
        if (parts.some((part) => part === "" || part === "." || part === "..")) continue;
        found.push(parts[parts.length - 1]!);
      }
      names = found;
      break;
    } catch {
      // Try the next stamp name.
    }
  }
  runtimeDataNames.set(real, names);
  return names;
}

/** Forgets the identities this process remembers: a test that patches a compiler or a pack in
 *  place asks again. A build starts a new process, so it asks anyway. */
export function forgetCacheIdentities(): void {
  compilerIdentities.clear();
  runtimePackIdentities.clear();
  runtimeDataNames.clear();
  wrappedCompilers.clear();
  compilerVersions.clear();
}

/** The fast key's inputs: everything a build reads before it copies or generates a module. */
export function fastManifest(options: CacheOptions): Manifest {
  const { appDir, root } = options;
  const manifest: Manifest = new Map();
  manifest.set("sdk", sdkDigest(root));
  manifest.set("toolchain", toolchainDigest(root));
  // The compiler and the runtime pack it links against: a scriptc swap — including a dist file
  // patched in place — or a pack swap is a different build, never this cache's old executable.
  manifest.set("compiler", compilerIdentity());
  manifest.set("runtime-pack", runtimePackIdentity());
  manifest.set("environment", environmentDigest());
  // Diagnostics are stored as they were printed, and a terminal gets colours a pipe doesn't.
  manifest.set("tty", String(process.stderr.isTTY === true));
  manifest.set("dependencies", nodeModulesDigest(appDir));
  // The app's own files: the page, styles, images and fonts it names, and its scripts.
  const outName = relative(appDir, resolve(options.out));
  const irName = join(dirname(outName), "entry.ll");
  // A build can put its output inside the app: the executable, its app bundle and its resources
  // directory are outputs, not inputs.
  const ownOutput = (rel: string): boolean =>
    rel === outName || rel === irName ||
    rel === outName + ".app" || rel.startsWith(outName + ".app/") ||
    rel === outName + ".resources" || rel.startsWith(outName + ".resources/");
  manifest.set("app", hashDirectory(
    appDir,
    new Set([".native", "node_modules"]),
    (rel) => {
      // A build's own output is not an input, and a dev session's control files aren't either.
      if (rel.split("/").some((part) => part.startsWith("."))) return true;
      return ownOutput(rel) || rel === outName + ".dSYM";
    },
    // A hidden directory (`.git`, an editor's cache) is never an input, and walking it would
    // cost more than the build. A dev build's dSYM bundle and the app bundle are outputs.
    (rel) => rel.split("/").some((part) => part.startsWith(".")) || ownOutput(rel) || rel === outName + ".dSYM",
  ));
  // A public directory is copied whole, hidden files included (a `.well-known` route, say), so
  // its digest doesn't skip them the way the rest of the app's files above do.
  const publicDir = publicDirOf(appDir);
  if (publicDir !== null) manifest.set("app/public", hashDirectory(publicDir, new Set()));
  manifest.set("app/package.json", existsSync(join(appDir, "package.json")) ? hashFile(join(appDir, "package.json")) : "none");
  manifest.set("app/tsconfig.json", existsSync(join(appDir, "tsconfig.json")) ? hashFile(join(appDir, "tsconfig.json")) : "none");
  manifest.set("page", relative(appDir, resolve(options.input)));
  manifest.set("options", `${options.dev ? "dev" : options.packaged === true ? "packaged" : "plain"}:${resolve(options.out)}`);
  return manifest;
}

/** The fast key of a build. */
export function fastKey(options: CacheOptions): string {
  return digestOf(fastManifest(options));
}

/** Every module the build wrote into `.native`, by logical name, with its content digest.
 *  These are the generated tables, the app's copies, the vendored dependencies and the
 *  declarations copied beside them. */
export function programManifest(buildDir: string): Manifest {
  const manifest: Manifest = new Map();
  const source = join(buildDir, "src");
  if (!existsSync(source)) return manifest;
  for (const rel of walk(source, new Set(["node_modules"]))) {
    manifest.set("src/" + rel, hashFile(join(source, rel)));
  }
  // The dev command's own files are runtime data, not inputs of the program: a state file, a
  // restart token or a ready stamp changes between runs and must not make a new program.
  for (const rel of walk(buildDir, new Set(["src", "node_modules", "cache", "modules.json", "builds.json",
    "dev.json", "dev-state.json", "dev.ctl", "dev-ready", "dev-ready.tmp"]), (name) => {
    const parts = name.split("/");
    return parts.some((part) => part.startsWith(".")) || name.endsWith(".ll") || name.endsWith(".o") || name.endsWith(".key");
  })) {
    manifest.set(rel, hashFile(join(buildDir, rel)));
  }
  return manifest;
}

/** The program key: the fast key plus every module in the build directory. */
export function programKey(fast: string, files: Manifest): string {
  return digestOf([["fast", fast], ...[...files].map(([name, digest]) => [name, digest] as const)]);
}

/**
 * The identity of the program an executable compiles: every input outside the app directory that
 * decides it, and every module the build wrote. The app directory's own files are left out as a
 * whole; the ones that are part of the program are the copies of its scripts in the manifest, so
 * an edit to the page's markup, styles or images leaves the identity alone. A release build
 * carries the page as data beside the executable, so such an edit needs no new executable.
 */
export function programIdentity(options: CacheOptions, files: Manifest): string {
  const parts: [string, string][] = [...files];
  if (options.features !== undefined) parts.push(["features", options.features]);
  for (const [name, digest] of fastManifest(options)) {
    // The page's own files and the public directory are data the build copies, and the terminal
    // only decides how a diagnostic is coloured.
    if (name === "app" || name === "app/public" || name === "tty") continue;
    parts.push([name, digest]);
  }
  return digestOf(parts);
}

/** The modules whose digests differ between two manifests. */
export function changedModules(before: Manifest, after: Manifest): string[] {
  const changed: string[] = [];
  for (const [name, digest] of after) if (before.get(name) !== digest) changed.push(name);
  for (const name of before.keys()) if (!after.has(name)) changed.push(name);
  return changed.sort();
}

/** One stored build. */
export class BuildCache {
  readonly root: string;
  private readonly entryDir: string;
  private readonly fastDir: string;

  constructor(root: string) {
    this.root = root;
    this.entryDir = join(root, "entries");
    this.fastDir = join(root, "fast");
  }

  /** The cache for a platform, or null when the user turned it off. */
  static open(): BuildCache | null {
    if (!cacheEnabled()) return null;
    try {
      const cache = new BuildCache(cacheRoot());
      mkdirSync(cache.entryDir, { recursive: true });
      mkdirSync(cache.fastDir, { recursive: true });
      return cache;
    } catch {
      // An unwritable cache only costs the next build its hit.
      return null;
    }
  }

  private entryPath(key: string): string {
    return join(this.entryDir, key.slice(0, 2), key);
  }

  /** The entry stored for a fast key, when its program key still names an entry. */
  lookupFast(fast: string): CacheEntry | null {
    try {
      const pointer = JSON.parse(readFileSync(join(this.fastDir, fast + ".json"), "utf8")) as { key?: unknown };
      if (typeof pointer.key !== "string") return null;
      return this.lookup(pointer.key);
    } catch {
      return null;
    }
  }

  /** The entry stored under a program key, if its executable is still there. */
  lookup(key: string): CacheEntry | null {
    try {
      const dir = this.entryPath(key);
      const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as Omit<Partial<CacheEntry>, "files"> & { schema?: number; files?: Record<string, string> };
      if (meta.schema !== SCHEMA || meta.key !== key || typeof meta.fast !== "string") return null;
      const bin = join(dir, "bin");
      if (!existsSync(bin) || statSync(bin).size !== meta.bytes) return null;
      // A hit is a use: the entry's modification time is its place in the eviction order.
      try {
        const now = new Date();
        utimesSync(join(dir, "meta.json"), now, now);
      } catch {
        // An entry that can't be touched is evicted by its old time.
      }
      const files = new Map(meta.files === undefined ? [] : Object.entries(meta.files));
      const assets = Array.isArray(meta.assets)
        ? meta.assets.filter((a): a is BundleFile => a !== null && typeof a === "object" &&
            typeof (a as BundleFile).source === "string" && typeof (a as BundleFile).dest === "string")
        : [];
      const entry: CacheEntry = {
        key,
        fast: meta.fast,
        out: typeof meta.out === "string" ? meta.out : "",
        dev: meta.dev === true,
        bytes: typeof meta.bytes === "number" ? meta.bytes : 0,
        summary: typeof meta.summary === "string" ? meta.summary : "",
        diagnostics: typeof meta.diagnostics === "string" ? meta.diagnostics : "",
        stderr: typeof meta.stderr === "string" ? meta.stderr : "",
        files,
        program: typeof meta.program === "string" ? meta.program : "",
        pageTables: existsSync(join(dir, PAGE_TABLES_FILE)),
        assets,
        title: typeof meta.title === "string" ? meta.title : "",
        dir,
      };
      if (isElementSet(meta.elementSet)) entry.elementSet = meta.elementSet;
      return entry;
    } catch {
      return null;
    }
  }

  /** Stores a build's executable, tables, warnings and manifest. */
  save(entry: { key: string; fast: string; out: string; dev: boolean; bin: string; devData?: string | null; pageData?: string | null; data?: readonly string[]; program?: string; summary: string; stderr: string; diagnostics: string; files: Manifest; assets?: readonly BundleFile[]; title?: string; elementSet?: ElementSet }): void {
    const dir = this.entryPath(entry.key);
    // A fresh directory of its own: a name a process could predict cannot be planted as a link
    // that the entry's files (the executable, the tables, the runtime data) are written through.
    let temp = "";
    try {
      mkdirSync(dirname(dir), { recursive: true });
      temp = mkdtempSync(dir + ".tmp-");
      copyFileSync(entry.bin, join(temp, "bin"));
      if (entry.dev && entry.devData !== undefined && entry.devData !== null) copyFileSync(entry.devData, join(temp, "dev.json"));
      // A release build's page tables are data in the bundle, so the entry keeps them too: an
      // unchanged build that answers from here still has to write them.
      if (!entry.dev && entry.pageData !== undefined && entry.pageData !== null) copyFileSync(entry.pageData, join(temp, PAGE_TABLES_FILE));
      // The runtime's data files (ICU's icudt78l.dat) are as much a part of the build as its
      // executable: an Intl program answered from this entry needs them beside it again.
      let dataBytes = 0;
      if (entry.data !== undefined && entry.data.length > 0) {
        mkdirSync(join(temp, "data"), { recursive: true });
        for (const file of entry.data) {
          const dest = join(temp, "data", basename(file));
          copyFileSync(file, dest);
          dataBytes += statSync(dest).size;
        }
      }
      const meta = {
        schema: SCHEMA,
        key: entry.key,
        fast: entry.fast,
        out: entry.out,
        dev: entry.dev,
        bytes: statSync(join(temp, "bin")).size,
        dataBytes,
        program: entry.program === undefined ? "" : entry.program,
        summary: entry.summary,
        diagnostics: entry.diagnostics,
        stderr: entry.stderr,
        files: Object.fromEntries(entry.files),
        assets: entry.assets === undefined ? [] : entry.assets,
        title: entry.title === undefined ? "" : entry.title,
        elementSet: entry.elementSet,
        createdAt: Date.now(),
      };
      writeFileSync(join(temp, "meta.json"), JSON.stringify(meta));
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dirname(dir), { recursive: true });
      renameSync(temp, dir);
      temp = "";
      // The pointer goes last, so a reader never finds a fast key whose entry isn't there.
      writeFileSync(join(this.fastDir, entry.fast + ".json"), JSON.stringify({ key: entry.key }));
      this.prune();
    } catch {
      // A failed write only means the next build compiles again.
      if (temp !== "") rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Copies an entry's executable to `output` and its tables beside the build directory.
   *  The executable is copied rather than linked: a later scriptc build replaces the output,
   *  and the cache's copy must not be the file it replaces. `appDir` is the app the dev tables
   *  belong to; without it the dev data file's own directory names it. */
  restore(entry: CacheEntry, output: string, devData: string | null,
    appDir: string | null = null): void {
    // The directory that holds the restored executable is made from the app directory one name at
    // a time: a link planted on the way is refused rather than followed.
    const bad = makeChain(dirChain(dirname(output), appDir));
    if (bad !== null) {
      throw new Error(`native: refusing to restore ${output}: ${bad.path} is ${bad.link ? "a symbolic link" : "a file"}, not a directory`);
    }
    // A copy lands in a fresh directory beside the output and is renamed over it: a dev session
    // may still be running the previous executable, and a planted temporary name must not be
    // followed.
    const dir = mkdtempSync(join(dirname(output), ".native-restore-"));
    try {
      const temp = join(dir, "bin");
      copyFileSync(join(entry.dir, "bin"), temp);
      chmodSync(temp, 0o755);
      renameSync(temp, output);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    if (devData !== null && entry.dev && existsSync(join(entry.dir, "dev.json"))) {
      // The dev tables are the build directory's own files: it is checked first, and the copy
      // lands through a fresh exclusive name, so a link planted at the destination is replaced
      // rather than written through.
      copyIntoBuildDir(prepareBuildDir(appDir ?? dirname(dirname(devData))), join(entry.dir, "dev.json"), devData);
    }
  }

  /** Copies an entry's runtime data files to a fresh directory, or returns null when it carries
   *  none. The caller installs them where its bundle reads them and removes the directory. */
  restoreData(entry: CacheEntry): string | null {
    const source = join(entry.dir, "data");
    if (!existsSync(source)) return null;
    const dir = mkdtempSync(join(tmpdir(), "native-cache-data-"));
    for (const name of readdirSync(source)) copyFileSync(join(source, name), join(dir, name));
    return dir;
  }

  /** Copies an entry's page tables to `dest`, inside a bundle a build is writing, through the same
   *  checked writer a fresh or page-only build takes: the tables directory is made from the bundle
   *  (`root`) one name at a time, a link on the way is refused, and a run that is starting reads
   *  either the old tables or the new ones because the copy is renamed into place. Returns false
   *  when the entry carries none, as a dev build's doesn't. */
  restorePage(entry: CacheEntry, dest: string, root: string): boolean {
    const source = join(entry.dir, PAGE_TABLES_FILE);
    if (!existsSync(source)) return false;
    placeFileChecked(source, dest, root);
    return true;
  }

  /** Deletes the least recently used entries while the cache is over its cap. */
  prune(): void {
    const cap = cacheMaxBytes();
    if (cap <= 0) return;
    let total = 0;
    const entries: { dir: string; size: number; at: number }[] = [];
    let buckets: string[] = [];
    try {
      buckets = readdirSync(this.entryDir);
    } catch {
      return;
    }
    for (const bucket of buckets) {
      let names: string[] = [];
      try {
        names = readdirSync(join(this.entryDir, bucket));
      } catch {
        continue;
      }
      for (const name of names) {
        const dir = join(this.entryDir, bucket, name);
        try {
          const path = join(dir, "meta.json");
          const meta = JSON.parse(readFileSync(path, "utf8")) as { bytes?: number; dataBytes?: number };
          const size = (meta.bytes ?? 0) + (meta.dataBytes ?? 0) + 4096;
          total += size;
          entries.push({ dir, size, at: statSync(path).mtimeMs });
        } catch {
          // An entry that isn't readable is left for the next prune.
        }
      }
    }
    if (total <= cap) return;
    entries.sort((a, b) => a.at - b.at);
    for (const entry of entries) {
      if (total <= cap) break;
      try {
        rmSync(entry.dir, { recursive: true, force: true });
        total -= entry.size;
      } catch {
        // A directory another process is writing stays.
      }
    }
  }
}

/** Where the cache keeps the manifest the last build wrote, so a dev session can report the
 *  modules an edit changed. It lives with the app, not in the shared cache. */
export function manifestPath(appDir: string): string {
  return join(appDir, ".native", "modules.json");
}

/** The last build's manifest, when it is this app's. */
export function readLastManifest(appDir: string): Manifest | null {
  try {
    const data = JSON.parse(readFileSync(manifestPath(appDir), "utf8")) as { schema?: number; files?: Record<string, string> };
    if (data.schema !== SCHEMA || data.files === undefined) return null;
    return new Map(Object.entries(data.files));
  } catch {
    return null;
  }
}

/** Writes the manifest for the next build (or dev session) to read. */
export function writeManifest(appDir: string, files: Manifest): void {
  try {
    // The build directory is checked, not written through: a link at `.native` refuses the write
    // rather than sending the manifest somewhere else.
    const buildDir = prepareBuildDir(appDir);
    writeBuildFile(buildDir, manifestPath(appDir), JSON.stringify({ schema: SCHEMA, files: Object.fromEntries(files) }));
  } catch {
    // The manifest only feeds the change report.
  }
}

/** What the build that wrote an executable compiled, so a later build can tell whether that
 *  executable is still the program it needs. */
export interface BuildRecord {
  /** The program's identity (see programIdentity). */
  program: string;
  /** The executable's size and modification time, which name the file the build wrote. */
  size: number;
  mtimeMs: number;
  /** How long the compile that wrote it took, in milliseconds: the next build's progress
   *  estimate. Absent on records written before it was kept. */
  scriptcMs?: number;
  /** The runtime data files the build installed (ICU's icudt78l.dat), as a record of what the
   *  build did. The bundle cleanup does not take names from here — a project can write this file
   *  — but from the runtime pack (see runtimeDataFileNames). */
  data?: string[];
}

function buildRecordsPath(appDir: string): string {
  return join(appDir, ".native", "builds.json");
}

/** The record a build left for `output`, or null when there isn't one this compiler wrote. */
export function readBuildRecord(appDir: string, output: string): BuildRecord | null {
  try {
    const data = JSON.parse(readFileSync(buildRecordsPath(appDir), "utf8")) as { schema?: number; outputs?: Record<string, Partial<BuildRecord>> };
    if (data.schema !== SCHEMA || data.outputs === undefined || typeof data.outputs !== "object") return null;
    const hit = data.outputs[output];
    if (hit === undefined || typeof hit.program !== "string" || typeof hit.size !== "number" || typeof hit.mtimeMs !== "number") return null;
    const record: BuildRecord = { program: hit.program, size: hit.size, mtimeMs: hit.mtimeMs };
    if (typeof hit.scriptcMs === "number") record.scriptcMs = hit.scriptcMs;
    if (Array.isArray(hit.data) && hit.data.every((name) => typeof name === "string")) record.data = hit.data as string[];
    return record;
  } catch {
    return null;
  }
}

/** Records the program an output's executable was built from. The record only lets a later build
 *  skip scriptc, so one that can't be read or written costs a build and nothing else. */
export function writeBuildRecord(appDir: string, output: string, record: BuildRecord): void {
  const file = buildRecordsPath(appDir);
  const outputs: Record<string, BuildRecord> = {};
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { schema?: number; outputs?: Record<string, BuildRecord> };
    if (data.schema === SCHEMA && data.outputs !== undefined && typeof data.outputs === "object") Object.assign(outputs, data.outputs);
  } catch {
    // No record yet, or one this compiler can't read: this build starts it.
  }
  // A cache hit rewrites the record without a compile; the compile that last took time still
  // times the next build's progress estimate, and the runtime data files the last compile
  // installed are still what a page-only build may keep.
  const previous = outputs[output];
  const merged: BuildRecord = { ...record };
  if (record.scriptcMs === undefined && previous !== undefined && typeof previous.scriptcMs === "number") {
    merged.scriptcMs = previous.scriptcMs;
  }
  if (record.data === undefined && previous !== undefined && Array.isArray(previous.data)) {
    merged.data = previous.data;
  }
  outputs[output] = merged;
  try {
    // As the manifest is: the build directory is checked first, and the record lands through a
    // fresh exclusive name rather than through a link planted at its name.
    const buildDir = prepareBuildDir(appDir);
    writeBuildFile(buildDir, file, JSON.stringify({ schema: SCHEMA, outputs }));
  } catch {
    // The record only feeds the next build's skip.
  }
}

/** A short display name for a module in the change report: vendored copies keep the
 *  package's own path, app modules keep theirs, and generated modules are left out. */
export function moduleName(logical: string): string {
  return logical.replace(/^src\/deps\//, "").replace(/^src\//, "");
}

/** A list for a log line, shortened when it would fill a terminal. */
export function summarizeModules(names: string[], limit = 4): string {
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} and ${names.length - limit} more`;
}

