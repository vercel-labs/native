// The build pipeline behind native: HTML/CSS/TS app -> native executable, plus the data a dev
// build reloads. Kept apart from cli.ts so the dev command uses the same steps as build.

import { declNames, hoistableDecl, identifiersOf, importPath, inPlaceNames, isJs, scriptStatements, splitVar, topLevelDeclarations, windowAliases, setFeatureGlobalsFile, withDomImports, windowVarNames, implicitGlobals } from "./scripts.ts";
import { withoutSdkWarnings } from "./build-output.ts";
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, mkdtempSync, existsSync, statSync, lstatSync, readdirSync, rmSync, unlinkSync, symlinkSync, readlinkSync, realpathSync, renameSync, linkSync } from "node:fs";
import { dirname, join, relative, resolve, basename, extname, sep } from "node:path";
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { builtinModules, createRequire, registerHooks } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installedPackage, nodeModulesDirs } from "./installed.ts";
import { Diagnostics } from "./diagnostics.ts";
import { domGlobalsModule, nodeDeclaredGlobals } from "./dom-globals.ts";
import { applyHostLink, buildTarget, buildingWindows, hostCommonCompileCommand, hostCompileCommand, hostCompositorCompileCommand, hostSources, hostSourceDigest, isCompositorBackend, isPlatformSource, prepareMetalShaders, windowsSqliteImportLibrary, MACOS } from "./native-host.ts";
import { windowsIconObject } from "./windows-icon.ts";
import { compileApp, type CompiledApp, type HandlerAttribute, type ScriptFile } from "./compile.ts";
import { AssetBundle, assertInsideOutput, clearBundleDir, copyBundle, dirChain, installRuntimeDataFile, linkedComponent, makeChain, publicDirOf, removeStaleRuntimeLinks, type BundleCopy, type BundleFile, type DirChain } from "./bundle.ts";
import { clearToolOutput, copyIntoBuildDir, ensureBuildSubdir, prepareBuildDir, removeBuildPath, writeBuildFile } from "./build-dir.ts";
import { elementSetFor, scanElementSet, writeElementSet, type ElementSet } from "./element-set.ts";
import { workerEntries } from "./worker-entries.ts";
import { TABLE_FIELDS } from "./fields.ts";
import { BuildCache, cacheEnabled, fastKey, hashText, programIdentity, programKey, programManifest, readBuildRecord, runtimeDataFileNames, writeBuildRecord, writeManifest, type CacheEntry } from "./cache.ts";
import { FEATURES_FILE, FEATURES_SPECIFIER, below, featuresSource, scanFeatures, transparentRenderer, type FeatureScan, type Source as FeatureSource } from "./features.ts";
import { findScriptc } from "./scriptc.ts";
export { findScriptc } from "./scriptc.ts";
import { IMPORT_CONDITIONS, REQUIRE_CONDITIONS, NATIVE_CONDITION } from "./conditions.ts";
export { IMPORT_CONDITIONS, REQUIRE_CONDITIONS } from "./conditions.ts";
import { PAGE_TABLES_DIR, PAGE_TABLES_FILE } from "../shared/page-tables.ts";
import { writeUpdateConfig } from "./updates.ts";
import { BuildProgress, parseTimingLine, type TimingEvent } from "./progress.ts";
import { appInfoOf, bundledInfo, type AppInfo } from "./app-info.ts";
import { packageMacApp } from "./package-macos.ts";
import { writeDevSources } from "./source-map.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = join(ROOT, "runtime");
const HOST = join(ROOT, "host");
export const color = process.stderr.isTTY ?? false;

/** A build error the caller reports; the dev command catches it and keeps watching. */
export function die(msg: string): never {
  throw new Error(`native: ${msg}`);
}

/**
 * The heap scriptc's frontend gets, in megabytes: most of the machine's memory, up to the 8 GB a
 * large React app's program needs, and never less than Node's own default. The frontend is a
 * JavaScript program, so a component library's page can otherwise reach the default heap limit
 * before the compiler starts.
 */
export function scriptcHeapMb(totalBytes: number = totalmem()): number {
  return Math.max(2048, Math.min(8192, Math.floor((totalBytes / (1024 * 1024)) * 0.75)));
}

/** The environment a build gives scriptc: the caller's, with a heap sized for a large app unless
 *  the caller already chose one in NODE_OPTIONS. */
function scriptcEnv(): NodeJS.ProcessEnv {
  const options = process.env["NODE_OPTIONS"];
  if (options !== undefined && /--max-old-space-size/.test(options)) return process.env;
  const heap = `--max-old-space-size=${scriptcHeapMb()}`;
  return { ...process.env, NODE_OPTIONS: options === undefined || options.trim() === "" ? heap : `${options} ${heap}` };
}

/** Whether a resolved compiler is a batch shim, which only a shell can start. */
function isBatchShim(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

/** One argument as a batch file's command line wants it: quoted, with quotes it carries escaped
 *  the way the C runtime parses them back. */
function batchQuote(arg: string): string {
  if (arg !== "" && !/[ "'\t]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"') + '"';
}

/** A module specifier, either `from "x"`, `import "x"` or `import("x")`. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\bexport\s*\*\s*from\s*)(["'])([^"'\n]+)\1/g;

/** A CommonJS `require("x")` specifier, which a vendored module outside this build names its
 *  dependencies with. `require.resolve` and other members aren't calls to require. */
const REQUIRED = /(?<![\w$.])require\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;

/** The extensions a vendored copy can hold. A require of anything else (a Node builtin, a native
 *  addon) is left where it stands for scriptc to report. */
const COPYABLE_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".json"]);

/** Copied dependencies: package source file -> its path in the build dir. */
interface Vendored {
  bySource: Map<string, string>;
  next: number;
  /** The specifier that first reached a copy, so a diagnostic can name what the app imported. */
  specs: Map<string, string>;
  /** The app dir, whose node_modules resolves a package's own bare imports. */
  appDir: string;
  /** True once a copy held JSX, which the build then needs a runtime and a tsconfig for. */
  jsx: boolean;
  /** Declaration file in the installed package -> its copy beside the module it describes. */
  declarations: Map<string, string>;
  /** The app's own script files that were copied, for a dev build's source table. */
  appFiles: string[];
  /** The build directory the copies are written under. */
  root: string;
}

/** App files copied into the build dir. A JSX file is a script like any other, but the build
 *  needs the app's JSX settings and a runtime for it. */
const APP_EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];

/** Source extensions a bundler-style import may leave off; tried in this order. */
const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs"];

/** The source file a resolved path names, adding an extension or index file when the import
 *  left it off, as a bundler would. Packages written for bundlers omit the extension. */
function sourceFileFor(path: string): string | null {
  if (existsSync(path) && statSync(path).isFile()) return path;
  if (!SOURCE_EXTS.includes(extname(path))) {
    for (const ext of SOURCE_EXTS) {
      const candidate = path + ext;
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
  }
  if (existsSync(path) && statSync(path).isDirectory()) {
    for (const ext of SOURCE_EXTS) {
      const index = join(path, "index" + ext);
      if (existsSync(index)) return index;
    }
  }
  return null;
}

const PROBE = "native-probe:";
/** The file a probe resolves from, set for the duration of one resolveSpecifier call. */
let probeParent: string | null = null;
const esmResolve = typeof registerHooks === "function";

// A package's "import" condition names the ESM build, which is the one an app's `import` runs;
// require() would find its CommonJS build instead, whose requires scriptc can't compile.
// import.meta.resolve only ever resolves from native's own file, so a resolve hook hands the
// loader the app file to resolve from. The runtime's own condition goes with Node's, so a package
// that ships a `native` build resolves to it here exactly as it does in the dev bundle.
if (esmResolve) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (probeParent !== null && specifier.startsWith(PROBE)) {
        return nextResolve(specifier.slice(PROBE.length), {
          ...context,
          parentURL: probeParent,
          conditions: probeConditions(context.conditions),
        });
      }
      return nextResolve(specifier, context);
    },
  });
}

/** Node's resolve conditions with the runtime's and the browser's added in front, once each: the
 *  set an exports object is read with is the one IMPORT_CONDITIONS names, plus whatever else the
 *  running Node accepts (its `module-sync`, for one). Node keeps the process's conditions; a
 *  package that ships a `native`, `browser` or `node` build resolves by its own key order, the
 *  same way the dev bundle's esbuild resolves it. */
function probeConditions(conditions: readonly string[] | undefined): string[] {
  const merged = [NATIVE_CONDITION, "browser", ...(conditions ?? [])];
  return merged.filter((condition, index) => merged.indexOf(condition) === index);
}

/** The file a specifier names, resolved as Node's ESM loader would from the importing file, so
 *  the app's own node_modules is searched (where its dependencies are installed). */
function resolveSpecifier(spec: string, fromFile: string, appDir: string): string | null {
  const from = (parent: string): string | null => {
    if (esmResolve) {
      probeParent = pathToFileURL(resolve(parent)).href;
      try {
        return sourceFileFor(fileURLToPath(import.meta.resolve(PROBE + spec)));
      } catch {
        return null; // a Node builtin, or a package that isn't installed
      } finally {
        probeParent = null;
      }
    }
    // Node before 22.15 has no synchronous resolve hook. A require made beside the file finds the
    // same node_modules, though with require's conditions (a package's CommonJS build).
    try {
      return sourceFileFor(createRequire(join(dirname(parent), "_.js")).resolve(spec));
    } catch {
      return null; // a Node builtin, or a package that isn't installed
    }
  };
  const hit = from(fromFile);
  if (hit !== null) return hit;
  // A package's own files name its sibling packages, which only the app's install has: a
  // workspace package has no node_modules of its own once installed from a registry.
  const bare = !spec.startsWith(".") && !spec.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(spec);
  return bare ? from(join(appDir, "_.js")) : null;
}

/** The file a require() names, resolved as Node resolves one from the requiring file: a package
 *  through its "require" condition (the CommonJS build, which is what runs), a relative path
 *  through the extensions and index files require tries. A path Node won't resolve, but a bundler
 *  would have (an extensionless import of a .ts source), is tried as a source file. */
function resolveRequired(spec: string, fromFile: string, appDir: string): string | null {
  // A bare require resolves through the package's own exports map first, with the conditions a
  // require takes here (native, then require/node/browser/default): Node's createRequire can't be
  // given the runtime's condition, and the dev bundle's esbuild can, so a package that ships a
  // native CommonJS build beside its plain one must be read the same way by both.
  const bareSpec = !spec.startsWith(".") && !spec.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(spec);
  if (spec.startsWith("#")) {
    const mappedImport = requiredImportsFile(spec, fromFile, appDir);
    if (mappedImport !== null) return mappedImport;
  } else if (bareSpec) {
    const mapped = requiredExportsFile(spec, fromFile, appDir);
    if (mapped !== null) return mapped;
  }
  const from = (parent: string): string | null => {
    const dir = dirname(parent);
    try {
      return copyableFile(sourceFileFor(createRequire(join(dir, "_.js")).resolve(spec)) ?? "");
    } catch {
      // A Node builtin, an uninstalled package, or a resolution require's own rules won't take.
    }
    if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
    return copyableFile(sourceFileFor(resolve(dir, spec)) ?? "");
  };
  const hit = from(fromFile);
  if (hit !== null) return hit;
  return bareSpec ? from(join(appDir, "_.js")) : null;
}

/** The JavaScript a package's exports map names for a require of `spec`, with the conditions a
 *  require accepts (REQUIRE_CONDITIONS). The `types` condition names a declaration, not the code
 *  a copy runs, so it is skipped. Null when the package has no exports map for the subpath, and
 *  the caller falls back to Node's own resolution. */
function requiredExportsFile(spec: string, fromFile: string, appDir: string): string | null {
  // A builtin is the host's, never a package of the same name: the dev bundle leaves "events" (and
  // every other builtin) to the island's Node require, and a build that vendored a userland
  // package called "events" would run different code.
  if (builtinModules.indexOf(spec) >= 0) return null;
  const pkg = packageNameOf(spec);
  const parts = spec.split("/");
  const subpath = spec.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
  const found = resolvePackageDir(pkg, fromFile) ?? resolvePackageDir(pkg, join(appDir, "_.js"));
  if (found === null) return null;
  const map = found.data.exports;
  // `exports` may be one string or an array for the root, or the subpath/condition object. Any
  // form it takes decides the entry; `main` is only for a package with no `exports` at all.
  if (map !== undefined && map !== null) {
    let entry: { value: any; match: string } | null = null;
    if (typeof map === "string" || Array.isArray(map)) {
      if (subpath === "") entry = { value: map, match: "" };
    } else if (typeof map === "object") {
      // The map may key subpaths ("./x") or conditions for the root (native/require/default): an
      // object with no subpath key is the root entry's condition object.
      const keys = Object.keys(map);
      const bySubpath = keys.some((key) => key === "." || key.startsWith("./"));
      entry = bySubpath
        ? exportsEntry(map, subpath === "" ? "." : "./" + subpath)
        : subpath === "" ? { value: map, match: "" } : null;
    }
    if (entry === null) return null;
    const file = exportsRuntimeFile(entry.value, found.dir, entry.match, REQUIRE_CONDITIONS);
    return file === null ? null : copyableFile(sourceFileFor(file) ?? "");
  }
  if (subpath === "" && typeof found.data.main === "string") {
    return copyableFile(sourceFileFor(join(found.dir, found.data.main)) ?? "");
  }
  return null;
}

/** The file a package's own `imports` map (`#internal`) names for a require, with the conditions a
 *  require accepts. Node's createRequire can't be given the runtime's condition, so the map is
 *  read here, and the bundle's esbuild resolves the same entry from its own conditions. */
function requiredImportsFile(spec: string, fromFile: string, appDir: string): string | null {
  const scope = packageScope(fromFile);
  if (scope === null) return null;
  const value = importsValue(scope.data.imports, spec);
  if (value === undefined) return null;
  // The chosen target is a relative path inside the package, or a bare package specifier: a bare
  // one resolves through that package's exports map with the same conditions, as esbuild does.
  const target = runtimeTarget(value, REQUIRE_CONDITIONS);
  if (target === null) return null;
  if (target.startsWith("./") || target.startsWith("../") || target.startsWith("/")) {
    return copyableFile(sourceFileFor(join(scope.dir, target)) ?? "");
  }
  return requiredExportsFile(target, join(scope.dir, "_.js"), appDir);
}

/** The file itself when this build can copy it, null when it holds nothing to copy ("" included,
 *  which stands in for a resolution that found a name Node answers without a file). */
function copyableFile(path: string): string | null {
  return path !== "" && COPYABLE_EXTS.has(extname(path)) ? path : null;
}

/** True for a type-only import, whose specifier must keep resolving from node_modules. */
function typeOnly(text: string, offset: number): boolean {
  const head = text.slice(Math.max(0, offset - 200), offset);
  const cut = Math.max(head.lastIndexOf(";"), head.lastIndexOf("\n"), head.lastIndexOf("}"));
  const stmt = cut >= 0 ? head.slice(cut + 1) : head;
  return /\b(?:import|export)\s+type\b/.test(stmt) || /\{[^}]*\btype\b/.test(stmt);
}

/** Whether the nearest package.json above `dir` says "type": "module", as Node decides for a .js file. */
function isModulePackage(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    const pkg = join(d, "package.json");
    if (existsSync(pkg)) {
      try {
        return (JSON.parse(readFileSync(pkg, "utf8")) as { type?: string }).type === "module";
      } catch {
        return false;
      }
    }
    if (dirname(d) === d) return false;
  }
}

/** The declaration file TypeScript reads for a JavaScript file: `x.js` -> `x.d.ts`,
 *  `x.mjs` -> `x.d.mts`, `x.cjs` -> `x.d.cts`, and `x.d.ts` where that's all a package ships. */
function declarationSibling(jsFile: string): string | null {
  const ext = extname(jsFile);
  const base = ext === "" ? jsFile : jsFile.slice(0, -ext.length);
  const candidates =
    ext === ".mjs" ? [base + ".d.mts", base + ".d.ts"] :
    ext === ".cjs" ? [base + ".d.cts", base + ".d.ts"] :
    ext === "" ? [base + ".d.ts", base + ".d.mts", base + ".d.cts"] :
    [base + ".d.ts"];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The declaration file a relative import names, resolved the way a declaration reads one:
 *  `./x.js` -> `x.d.ts`, `./x` -> `x.d.ts`, and a directory's `index.d.ts`. */
function resolveDeclaration(spec: string, fromFile: string): string | null {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = resolve(dirname(fromFile), spec);
  if (/\.d\.[cm]?ts$/.test(spec)) return existsSync(base) ? base : null;
  const sibling = declarationSibling(base);
  if (sibling !== null) return sibling;
  if (existsSync(base) && statSync(base).isDirectory()) {
    for (const ext of [".d.ts", ".d.mts", ".d.cts"]) {
      const index = join(base, "index" + ext);
      if (existsSync(index)) return index;
    }
  }
  return null;
}

/** The nearest package.json above a file, whose `imports` map names its `#` imports: a package's
 *  scope for Node need not name the package, so this doesn't ask for a name as packageAt does. */
function packageScope(file: string): { dir: string; data: any } | null {
  let dir = dirname(file);
  for (;;) {
    const pj = join(dir, "package.json");
    if (existsSync(pj)) {
      try {
        return { dir, data: JSON.parse(readFileSync(pj, "utf8")) };
      } catch {
        return null; // a package.json that doesn't parse describes nothing
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The value an `imports` map gives a specifier: an exact key first, else the longest pattern
 *  whose `*` matches the middle of the specifier, with the match substituted into its target. */
function importsValue(map: any, spec: string): any {
  if (map === null || typeof map !== "object" || Array.isArray(map)) return undefined;
  if (spec.indexOf("*") < 0 && Object.prototype.hasOwnProperty.call(map, spec)) return map[spec];
  let best = "";
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*");
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
    const prefix = key.slice(0, star), suffix = key.slice(star + 1);
    if (!spec.startsWith(prefix) || !spec.endsWith(suffix)) continue;
    if (spec.length < prefix.length + suffix.length) continue;
    if (prefix.length > (best === "" ? -1 : best.indexOf("*"))) best = key;
  }
  if (best === "") return undefined;
  const star = best.indexOf("*");
  const matched = spec.slice(star, spec.length - (best.length - star - 1));
  const swap = (value: any): any => {
    if (typeof value === "string") return value.split("*").join(matched);
    if (Array.isArray(value)) return value.map(swap);
    if (value !== null && typeof value === "object") {
      const out: any = {};
      for (const key of Object.keys(value)) out[key] = swap(value[key]);
      return out;
    }
    return value;
  };
  return swap(map[best]);
}

/** The declaration file an `imports` map target names: a `types` condition outright, or else the
 *  JavaScript target's sibling declaration. Targets are relative to the package's directory. */
function importsDeclarationTarget(value: any, dir: string): string | null {
  if (typeof value === "string") {
    if (!value.startsWith("./")) return null;
    const target = resolve(dir, value);
    if (/\.d\.[cm]?ts$/.test(target)) return existsSync(target) ? target : null;
    const sibling = declarationSibling(target);
    return sibling !== null && existsSync(sibling) ? sibling : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = importsDeclarationTarget(item, dir);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (value !== null && typeof value === "object") {
    // `types` names the declaration; the other conditions name the JavaScript that runs, whose
    // sibling declares it. Node's object order decides between them, as it does for exports, and
    // the runtime's own condition is one of the ones a declaration accepts.
    for (const key of Object.keys(value)) {
      if (!acceptedCondition(key, IMPORT_CONDITIONS)) continue;
      const hit = importsDeclarationTarget(value[key], dir);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** The declaration for a package-internal `#` import, through the owning package's imports map. */
function importsDeclaration(spec: string, fromFile: string): string | null {
  const scope = packageScope(fromFile);
  if (scope === null) return null;
  return importsDeclarationTarget(importsValue(scope.data.imports, spec), scope.dir);
}

/** The declaration file a specifier's import has, resolved as TypeScript resolves one: the
 *  package's exports-map `types` entry, its `types` field, the file beside the JavaScript the
 *  import resolved to, its root `index.d.ts`, or the `@types` package installed for it. */
function declarationFor(spec: string, jsFile: string, fromFile: string): string | null {
  if (spec.startsWith(".") || spec.startsWith("/")) {
    return declarationSibling(jsFile) ?? resolveDeclaration(spec, fromFile);
  }
  // A "#" specifier is the owning package's imports map, not a package name: resolving it as a
  // bare package would take the package's root declarations, which need not export the module.
  if (spec.startsWith("#")) {
    return importsDeclaration(spec, fromFile) ?? declarationSibling(jsFile);
  }
  // A declaration beside the JavaScript the import resolved to describes that module; it is the
  // file TypeScript reads before it considers what the package's root entry declares.
  const beside = declarationSibling(jsFile);
  if (beside !== null) return beside;
  // The specifier's own package: a package can hold a nested one (preact's jsx-runtime has its
  // own package.json), and the exports map that names the types is the outer package's. An alias
  // installed under another name falls back to the package that holds the file.
  const pkg = packageNameOf(spec);
  const manifest = packageManifest(pkg, jsFile) ?? packageAt(jsFile);
  return packageDeclaration(spec, fromFile, manifest);
}

/** The package a bare specifier names: `@scope/name` or the first segment. */
function packageNameOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/**
 * The package a bare specifier names, found the way Node finds it from `fromFile`: the nearest
 * `node_modules/<name>/package.json` on the way up. A declaration's import of a sibling package
 * (`effect/Duration` from inside `@effect/ui`) names a package the importing file is not in, which
 * walking up to a matching `name` would never reach.
 */
function resolvePackageDir(pkg: string, fromFile: string): { dir: string; data: any } | null {
  for (let dir = dirname(fromFile); ; dir = dirname(dir)) {
    const pj = join(dir, "node_modules", pkg, "package.json");
    if (existsSync(pj)) {
      try {
        return { dir: dirname(pj), data: JSON.parse(readFileSync(pj, "utf8")) };
      } catch {
        return null;
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
  }
}

/**
 * The declaration a bare specifier names, resolved in the package that holds it: the exports
 * map's `types` entry for the subpath, the root `types`/`typings` field, the root
 * `index.d.ts`, or the `@types` package installed for it. `manifest` overrides where the package
 * is found, for a caller that already knows (the module a copy was made from).
 */
export function packageDeclaration(spec: string, fromFile: string, manifest?: { dir: string; data: any } | null): string | null {
  // The importing file's module kind picks the condition: a CommonJS declaration reads the
  // package's require build, an ES module declaration its import build.
  const conditions = importsWithRequire(fromFile) ? REQUIRE_CONDITIONS : IMPORT_CONDITIONS;
  const parts = spec.split("/");
  const scoped = spec.startsWith("@");
  const pkg = packageNameOf(spec);
  const subpath = scoped ? parts.slice(2).join("/") : parts.slice(1).join("/");
  // `null` asks for the named package only (a copy must not fall back to the package that holds
  // the declaration: that would resolve a Node builtin to the wrong declarations).
  const found = manifest === undefined ? (packageManifest(pkg, fromFile) ?? packageAt(fromFile)) : manifest;
  if (found !== null) {
    const { dir, data } = found;
    const exportsMap = data.exports;
    if (exportsMap !== null && typeof exportsMap === "object" && !Array.isArray(exportsMap)) {
      const entry = exportsEntry(exportsMap, subpath === "" ? "." : "./" + subpath);
      const hit = entry === null ? null : typesIn(entry.value, dir, false, conditions);
      if (hit !== null && existsSync(hit)) return hit;
      // An entry that names only JavaScript still has its declaration beside that file, which is
      // the one TypeScript reads for the import (`@effect/ui/View` resolves through `"./*"`).
      const file = entry === null ? null : exportsFile(entry.value, dir, entry.match, conditions);
      if (file !== null) {
        if (/\.d\.[cm]?ts$/.test(file) && existsSync(file)) return file;
        const sibling = declarationSibling(file);
        if (sibling !== null) return sibling;
      }
    }
    // A package's `types` field names its root entry, not a subpath.
    if (subpath === "") {
      for (const field of ["types", "typings"]) {
        if (typeof data[field] === "string" && existsSync(join(dir, data[field]))) return join(dir, data[field]);
      }
      const index = join(dir, "index.d.ts");
      if (existsSync(index)) return index;
    }
  }
  // A package with no exports map: the declaration beside the subpath, or the one inside it.
  if (subpath !== "") {
    const base = join(found?.dir ?? dirname(fromFile), subpath);
    for (const candidate of [base + ".d.ts", join(base, "index.d.ts")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  const typesDir = typesPackageDir(pkg, fromFile);
  return typesDir === null ? null : typesPackageFile(typesDir, subpath);
}

/** The declaration file that belongs beside a module's copy: the name TypeScript reads for the
 *  copy's own kind, which the build's package.json makes ES modules (`.js`, `.mjs`) or CommonJS
 *  (`.cjs`). */
function declarationBeside(jsOut: string): string {
  if (jsOut.endsWith(".cjs")) return jsOut.slice(0, -4) + ".d.cts";
  if (jsOut.endsWith(".mjs")) return jsOut.slice(0, -4) + ".d.mts";
  return jsOut.replace(/\.jsx?$/, ".d.ts");
}

/** The name a declaration file takes when it is copied for another declaration to read: its own
 *  name, in the kind its package writes it as (a CommonJS package's `.d.ts` is `.d.cts` beside an
 *  ES module's). */
function declarationName(decl: string): string {
  if (/\.d\.(?:mts|cts)$/.test(decl)) return basename(decl);
  return isModulePackage(dirname(decl)) ? basename(decl) : basename(decl, ".ts") + ".cts";
}

/** The specifier by which a copied declaration imports another one: the JavaScript file that
 *  stands for the declaration, as TypeScript writes it (`x.d.ts` is `x.js`, `x.d.cts` `x.cjs`). */
function declarationSpecifier(fromFile: string, decl: string): string {
  let p = relative(dirname(fromFile), decl).split("\\").join("/");
  if (!p.startsWith(".")) p = "./" + p;
  return p.replace(/\.d\.mts$/, ".mjs").replace(/\.d\.cts$/, ".cjs").replace(/\.d\.ts$/, ".js");
}

/** The JavaScript file Node loads for a declaration, when the package ships one. */
function runtimeSiblingOfDeclaration(decl: string): string | null {
  const sibling = decl
    .replace(/\.d\.mts$/, ".mjs")
    .replace(/\.d\.cts$/, ".cjs")
    .replace(/\.d\.ts$/, ".js");
  return sibling !== decl && existsSync(sibling) ? sibling : null;
}

/** The declaration TypeScript reads for a JavaScript file, when the package ships one. */
function declarationSiblingOfRuntime(js: string): string | null {
  const suffix = js.endsWith(".mjs") ? "d.mts" : js.endsWith(".cjs") ? "d.cts" : "d.ts";
  const candidate = js.replace(/\.(?:mjs|cjs|js)$/, "." + suffix);
  return candidate !== js && existsSync(candidate) ? candidate : null;
}

/** A `/// <reference path="…" />` directive's target. */
const REFERENCE_PATH = /\/\/\/\s*<reference\s+path\s*=\s*(["'])([^"']+)\1/g;

/** Copies a declaration file to `out`, and through it the declarations it names, so a type the
 *  copy names is the same type through every path that reaches it. Both a relative import and a
 *  bare one are pointed at the copy of what they named: a bare import left resolving from the
 *  app's node_modules would give a package's declarations two identities, and a type with a
 *  private brand (`unique symbol`, Effect's Schema AST) is not assignable across them. */
/** A file's canonical path: a package linked into node_modules has several spellings, and one
 *  source must copy once, or its declarations end up with an identity per spelling. */
function canonicalSource(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

function copyDeclaration(decl: string, out: string, srcOut: string, vendored: Vendored): string | null {
  decl = canonicalSource(decl);
  if (!/\.d\.[cm]?ts$/.test(decl)) return null;
  vendored.declarations.set(decl, out); // before rewriting, so a cycle of declarations ends
  // A reference names a path relative to the file that holds it, an import a module specifier.
  const rewrite = (reference: boolean) => (whole: string, _quote: string, spec: string): string => {
    // A "#" import is the owning package's `imports` map, which a copy outside the package no
    // longer has: resolve it from the file it came from, as the module copy's imports are.
    const relative = spec.startsWith(".") || spec.startsWith("/");
    const target = !reference && spec.startsWith("#")
      ? importsDeclaration(spec, decl)
      : relative || reference
        ? resolveDeclaration(reference && !relative ? "./" + spec : spec, decl)
        : packageDeclaration(spec, decl, resolvePackageDir(packageNameOf(spec), decl));
    if (target === null) return whole;
    const dest = declarationCopy(target, srcOut, vendored);
    const to = dest === null ? null : reference ? importPath(dirname(out), dest) : declarationSpecifier(out, dest);
    return to === null ? whole : whole.replace(spec, to);
  };
  const text = readFileSync(decl, "utf8").replace(SPECIFIER, rewrite(false)).replace(REFERENCE_PATH, rewrite(true));
  writeBuildFile(vendored.root, out, text);
  return out;
}

/** The copy of a declaration another declaration names: one more file beside the copies. */
function declarationCopy(decl: string, srcOut: string, vendored: Vendored): string | null {
  decl = canonicalSource(decl);
  const hit = vendored.declarations.get(decl);
  if (hit !== undefined) return hit;
  const runtime = runtimeSiblingOfDeclaration(decl);
  const runtimeOut = runtime === null ? undefined : vendored.bySource.get(runtime);
  if (runtimeOut !== undefined)
    return copyDeclaration(decl, declarationBeside(runtimeOut), srcOut, vendored);
  return copyDeclaration(decl, join(srcOut, "deps", `d${vendored.next++}-${declarationName(decl)}`), srcOut, vendored);
}

/** Copies the declarations of the module a copy was made from, under the name TypeScript reads
 *  beside the copy. The import that reached the module says which declarations TypeScript would
 *  use for it: the package's own, named by its exports map or `types` field, or the `@types`
 *  package installed for it. Without them the compiler infers the module's shape from the shipped
 *  JavaScript, where a component's every destructured prop is required. */
function keepDeclarations(source: string, out: string, spec: string | undefined, fromFile: string | undefined, srcOut: string, vendored: Vendored): void {
  if (spec === undefined || fromFile === undefined) return;
  // A TypeScript source keeps its own types: the copy is compiled, not inferred.
  if (/\.[cm]?tsx?$/.test(source)) return;
  const decl = declarationFor(spec, source, fromFile);
  if (decl === null) return;
  copyDeclaration(decl, declarationBeside(out), srcOut, vendored);
}

/**
 * Copies a package's source file into the build dir, so its bare `document` and friends can be
 * bound to the runtime's own. Packages are compiled from their shipped sources anyway, and a
 * copy lets us rewrite the specifiers of everything they import. `spec` is the specifier that
 * reached the file, from `fromFile`, which is how the build finds the declarations TypeScript
 * would read for it.
 */
function copyDependency(source: string, srcOut: string, vendored: Vendored, spec?: string, fromFile?: string): string {
  source = canonicalSource(source);
  const hit = vendored.bySource.get(source);
  if (hit !== undefined) return hit;
  // The build dir's package.json makes .js an ES module there; a CommonJS file keeps its kind as .cjs.
  const name = extname(source) === ".js" && !isModulePackage(dirname(source))
    ? basename(source, ".js") + ".cjs"
    : basename(source);
  // A declaration copy of this module already exists: place the JavaScript beside it under the
  // same name, so the checker's declaration graph and the compiler's implementation graph agree.
  const declSibling = declarationSiblingOfRuntime(source);
  const declOut = declSibling === null ? undefined : vendored.declarations.get(declSibling);
  const out = declOut === undefined
    ? join(srcOut, "deps", `d${vendored.next++}-${name}`)
    : declOut.replace(/\.d\.(?:mts|cts|ts)$/, extname(source) === ".mjs" ? ".mjs" : extname(source) === ".cjs" ? ".cjs" : ".js");
  vendored.bySource.set(source, out); // before rewriting, so an import cycle ends
  if (spec !== undefined) vendored.specs.set(out, spec);
  if (extname(source) === ".tsx" || extname(source) === ".jsx") vendored.jsx = true;
  if (extname(source) === ".json") {
    // Data names no modules of its own, so a required JSON file is copied as it stands.
    copyIntoBuildDir(vendored.root, source, out);
    return out;
  }
  keepDeclarations(source, out, spec, fromFile, srcOut, vendored);
  const text = rewriteSpecifiers(readFileSync(source, "utf8"), source, out, srcOut, vendored, true);
  writeBuildFile(vendored.root, out, withDomImports(text, out, undefined, isJs(out)));
  return out;
}

/** True when the offset is inside a block comment, where an `import()` names a type and the
 *  loader may map it to a declaration file that has no code to copy. */
function inComment(text: string, offset: number): boolean {
  return text.lastIndexOf("/*", offset) > text.lastIndexOf("*/", offset);
}

/**
 * Points a copied file's imports and requires at the copies of the files they name. A required
 * file is part of the module either way: a require of a relative file would look for it beside the
 * copy, where nothing wrote it, and a require of a package would look in a node_modules the build
 * has none of — so both are copied into the build and the specifier pointed at the copy, as
 * imports are. An app file's relative imports and requires are left alone: the walk over the app
 * dir copies those to the same relative place.
 */
function rewriteSpecifiers(text: string, fromFile: string, outFile: string, srcOut: string, vendored: Vendored, inDependency: boolean): string {
  const copy = (spec: string, required: boolean): string | null => {
    const target = required
      ? resolveRequired(spec, fromFile, vendored.appDir)
      : resolveSpecifier(spec, fromFile, vendored.appDir);
    return target === null ? null : copyDependency(target, srcOut, vendored, spec, fromFile);
  };
  const withImports = text.replace(SPECIFIER, (whole: string, _quote: string, spec: string, offset: number) => {
    if (inComment(text, offset)) return whole;
    // An app's type-only import keeps resolving from node_modules; a package's own type-only
    // import points into its sources, which need this same copying to have the DOM bound.
    if (!inDependency && typeOnly(text, offset)) return whole;
    const relativeSpec = spec.startsWith(".") || spec.startsWith("/");
    if (!inDependency && relativeSpec) return whole;
    const dest = copy(spec, false);
    return dest === null ? whole : whole.replace(spec, importPath(dirname(outFile), dest));
  });
  return withImports.replace(REQUIRED, (whole: string, _quote: string, spec: string, offset: number) => {
    if (inComment(withImports, offset)) return whole;
    const relativeSpec = spec.startsWith(".") || spec.startsWith("/");
    if (!inDependency && relativeSpec) return whole;
    const dest = copy(spec, true);
    return dest === null ? whole : whole.replace(spec, importPath(dirname(outFile), dest));
  });
}

/** The app's own script files, in no particular order, as they are on disk. */
export function* appSources(appDir: string): Generator<{ path: string; text: string }> {
  const walk = function* (dir: string): Generator<{ path: string; text: string }> {
    for (const name of readdirSync(dir)) {
      if (name === ".native" || name === "node_modules" || name.startsWith(".")) continue;
      // A build's own output (an app bundle or resources directory), when it sits inside the
      // app, isn't an app source.
      if (name.endsWith(".app") || name.endsWith(".resources")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        yield* walk(p);
        continue;
      }
      if (APP_EXTS.includes(extname(name))) yield { path: p, text: readFileSync(p, "utf8") };
    }
  };
  yield* walk(appDir);
}

/** Copies the app's TS/JS sources into the build dir, making the DOM globals importable. */
function copySources(appDir: string, srcOut: string): Vendored {
  const vendored: Vendored = { bySource: new Map(), next: 0, specs: new Map(), appDir, jsx: false, declarations: new Map(), appFiles: [], root: dirname(srcOut) };
  const sources = [...appSources(appDir)];
  // The files a `new Worker(...)` names get the worker's globals instead of the page's. They are
  // found before any copy, so a worker that imports another app source is known as it is copied.
  const workers = workerEntries(appDir, sources);
  // Rewriting the imports copies the dependencies' sources and declarations, so whether the
  // program checks against a browser's DOM library is known once every file is rewritten: the
  // same question dom-globals.ts answers, asked here before the globals are injected.
  const rewritten = new Map<string, string>();
  for (const { path: p, text } of sources) {
    const ext = extname(p);
    if (ext === ".tsx" || ext === ".jsx") vendored.jsx = true;
    const out = join(srcOut, relative(appDir, p));
    rewritten.set(out, rewriteSpecifiers(text, p, out, srcOut, vendored, false));
  }
  const buildRoot = dirname(srcOut);
  // A build checks against a browser's DOM types when a dependency's declarations ask for them,
  // or when an app that isn't JSX names the DOM library itself. Otherwise its global names are
  // the runtime's generated interfaces, which have no method bodies to compile a call through,
  // so a name used only as a type keeps its import there.
  const dependencyDomLib = declarationsLoadDomLib(buildRoot);
  const appDomLib = !vendored.jsx && appNamesDomLib(buildRoot);
  const globalTypes = dependencyDomLib || appDomLib;
  // A plain TypeScript page whose DOM types come only from a dependency's request for the
  // browser library still names the runtime's classes: its declarations and the page have to
  // meet on one set of classes, and scriptc cannot lower a property access through the library's
  // interfaces. A JSX page, or one whose own tsconfig asks for the library, keeps the type
  // world's meaning.
  const runtimeDomTypes = !vendored.jsx && dependencyDomLib && !appDomLib;
  for (const { path: p } of sources) {
    const out = join(srcOut, relative(appDir, p));
    vendored.appFiles.push(p);
    writeBuildFile(vendored.root, out, withDomImports(rewritten.get(out) as string, out, undefined, undefined,
      { worker: workers.has(p), appDir, baseFile: out, globalTypes, runtimeDomTypes }));
  }
  return vendored;
}

/** Copies the app's sources and the dependencies they reach into `srcOut`, as a build does before
 *  compiling them, and returns each dependency's source path and its copy. A build goes on to
 *  compile what this wrote; the vendoring test reads the copies on their own. */
export function vendorSources(appDir: string, srcOut: string): Map<string, string> {
  return copySources(appDir, srcOut).bySource;
}

/** The vendored project a build analyzes, without compiling it: the app's sources copied and
 *  the JSX runtime wired to the build's own module, exactly as a build writes them before it
 *  compiles. `native dev`'s coverage check reads this program, so its findings are the build's. */
export function prepareAnalysisProject(appDir: string, srcOut: string): { jsxImportSource: string | null } {
  const vendored = copySources(appDir, srcOut);
  if (!vendored.jsx) return { jsxImportSource: null };
  const jsx = jsxSettings(appDir, false);
  if (jsx.jsx === "react") return { jsxImportSource: null };
  installJsxRuntime(appDir, srcOut, vendored, jsx);
  return { jsxImportSource: join(srcOut, JSX_SHIM) };
}

/** The NODE_ENV define a build hands scriptc, the way a bundler defines it for the code it
 *  compiles: a release build is production, a dev build development. */
export function nodeEnvDefine(dev: boolean): string {
  return `process.env.NODE_ENV=${dev ? '"development"' : '"production"'}`;
}

/** The app's JSX settings, from its tsconfig.json, defaulted as a browser toolchain does. */
interface JsxSettings {
  jsx: string;
  jsxImportSource: string;
  jsxFactory: string;
  jsxFragmentFactory: string;
}

/** The directory in the build that stands in for the app's jsx runtime. It holds a module per
 *  runtime the JSX mode can name, each re-exporting the vendored copy: scriptc's JSX transform
 *  writes an import of `<jsxImportSource>/jsx-runtime` into every JSX file, and that has to be
 *  the same module instance as the one the app's own imports reach — a second copy of preact
 *  would have its own Fragment and hooks, and fragments and hooks would stop working. The
 *  runtime is also vendored so its own `document` binds to this runtime's. */
const JSX_SHIM = "native-jsx";

/** JSON with the comments and trailing commas a tsconfig.json may carry. */
function parseJsonc(text: string): any {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "\"") {
      const start = i++;
      while (i < text.length && text[i] !== "\"") i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, i + 1);
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** What the app's tsconfig.json says about JSX: its `jsx`, `jsxImportSource` and, for the
 *  classic runtime, `jsxFactory` and `jsxFragmentFactory`. A dev build asks for the dev runtime
 *  when the package ships one, so a debugger sees jsxDEV calls. */
export function jsxSettings(appDir: string, dev: boolean): JsxSettings {
  let opts: { [key: string]: any } = {};
  const file = join(appDir, "tsconfig.json");
  if (existsSync(file)) {
    let cfg: any = null;
    try {
      cfg = parseJsonc(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      die(`${relative(process.cwd(), file)} doesn't parse`);
    }
    const o = cfg === null || typeof cfg !== "object" ? null : cfg.compilerOptions;
    if (o !== null && typeof o === "object") opts = o;
  }
  const text = (v: any, fallback: string): string => (typeof v === "string" ? v : fallback);
  const jsxImportSource = text(opts.jsxImportSource, "react");
  let jsx = text(opts.jsx, "react-jsx");
  if (!["react-jsx", "react-jsxdev", "react"].includes(jsx)) {
    die(`jsx: ${JSON.stringify(jsx)} in tsconfig.json leaves the JSX for another tool to transform; use "react-jsx" or "react"`);
  }
  if (dev && jsx === "react-jsx" && resolveSpecifier(`${jsxImportSource}/jsx-dev-runtime`, join(appDir, "_.js"), appDir) !== null) {
    jsx = "react-jsxdev";
  }
  return {
    jsx,
    jsxImportSource,
    jsxFactory: text(opts.jsxFactory, "React.createElement"),
    jsxFragmentFactory: text(opts.jsxFragmentFactory, "React.Fragment"),
  };
}

/** The tsconfig of a build whose app has none of its own: the entry is the project, and the
 *  packages copied beside it are dependencies whose shipped JavaScript isn't the app's to check.
 *  `strictNullChecks` matches what the JSX config sets; scriptc's own defaults cover the rest. */
export function writeProjectTsconfig(buildDir: string, entry: string = "./entry.ts"): void {
  writeBuildFile(buildDir, join(buildDir, "tsconfig.json"),
    JSON.stringify({ files: [entry], compilerOptions: { strictNullChecks: true } }, null, 2) + "\n");
}

/** Whether a declaration the build copies asks for the browser's DOM library with a
 *  `/// <reference lib="dom…" />`. A package ships one so a browser project with no `lib: ["dom"]`
 *  still resolves the DOM names its declarations use; here that library's globals and
 *  dom-globals.ts's would be two declarations of the same names ("Subsequent variable declarations
 *  must have the same type", once per name, and duplicate type aliases). When a copied declaration
 *  asks for it, the build leaves the DOM to that library: the app's own DOM values still come from
 *  the runtime imports the build writes, and a package's declarations resolve to the browser's
 *  types, as they would in a browser project. */
export function declarationsLoadDomLib(buildDir: string): boolean {
  const domLib = /\/\/\/[ \t]*<reference[ \t]+lib[ \t]*=[ \t]*["']dom(?:\.(?:iterable|asynciterable))?["']/;
  const walk = (dir: string): boolean => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(path)) return true;
      } else if (/\.d\.[cm]?ts$/.test(entry.name) && domLib.test(readFileSync(path, "utf8"))) {
        return true;
      }
    }
    return false;
  };
  return walk(buildDir);
}

/** The `paths` and `baseUrl` a tsconfig names, following its `extends` chain: the settings a
 *  build's generated tsconfig keeps when it extends the app's own. Per TypeScript, the nearest
 *  `paths` map and the nearest `baseUrl` win independently, and a `paths` map written without a
 *  `baseUrl` resolves against the directory of the config that declares it. */
function appPathOptions(appDir: string): { baseUrl: string | null; paths: { [key: string]: unknown } | null; pathsDir: string | null } {
  const read = (file: string, depth: number): { baseUrl: string | null; paths: { [key: string]: unknown } | null; pathsDir: string | null } | null => {
    if (depth > 8) return null;
    let cfg: any;
    try {
      cfg = parseJsonc(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return null;
    }
    if (cfg === null || typeof cfg !== "object") return null;
    let inherited: { baseUrl: string | null; paths: { [key: string]: unknown } | null; pathsDir: string | null } = { baseUrl: null, paths: null, pathsDir: null };
    const parents = typeof cfg.extends === "string" ? [cfg.extends] : Array.isArray(cfg.extends) ? cfg.extends.filter((v: any) => typeof v === "string") : [];
    // An array `extends` applies its configs in order; a later one overrides only the options
    // it sets, so paths and baseUrl from an earlier entry survive.
    for (const spec of parents) {
      const parent = extendsFile(spec, dirname(file));
      if (parent === null) continue;
      const value = read(parent, depth + 1);
      if (value === null) continue;
      if (value.baseUrl !== null) inherited.baseUrl = value.baseUrl;
      if (value.paths !== null) {
        inherited.paths = value.paths;
        inherited.pathsDir = value.pathsDir;
      }
    }
    const options = cfg.compilerOptions !== null && typeof cfg.compilerOptions === "object" ? cfg.compilerOptions : {};
    const baseUrl = typeof options.baseUrl === "string" ? resolve(dirname(file), options.baseUrl) : inherited.baseUrl;
    // A config's own `paths` replaces the inherited map; the file that declares it is the base
    // its entries resolve against when no `baseUrl` applies.
    if (options.paths !== null && typeof options.paths === "object") {
      return { baseUrl, paths: options.paths, pathsDir: dirname(file) };
    }
    return { baseUrl, paths: inherited.paths, pathsDir: inherited.pathsDir };
  };
  const file = join(appDir, "tsconfig.json");
  if (!existsSync(file)) return { baseUrl: null, paths: null, pathsDir: null };
  return read(file, 0) ?? { baseUrl: null, paths: null, pathsDir: null };
}

/** A path mapping rewritten from the directory that declared it to another directory, keeping
 *  any `*` pattern. A value that is not a string is left as written. */
function rebasePaths(paths: { [key: string]: unknown }, fromDir: string, toDir: string): { [key: string]: unknown } {
  const rebase = (entry: string): string => {
    const star = entry.indexOf("*");
    const head = star < 0 ? entry : entry.slice(0, star);
    const tail = star < 0 ? "" : entry.slice(star);
    const slash = head.endsWith("/");
    const base = slash ? head.slice(0, -1) : head;
    let rel = relative(toDir, resolve(fromDir, base === "" ? "." : base)).split("\\").join("/");
    if (rel === "") rel = ".";
    else if (!rel.startsWith(".")) rel = "./" + rel;
    // A pattern that starts with the wildcard keeps the matched text directly under the
    // original base, so the directory separator goes before the whole entry.
    if (star === 0) return rel === "." ? entry : rel + "/" + entry;
    return rel + (slash ? "/" : "") + tail;
  };
  const out: { [key: string]: unknown } = {};
  for (const [key, value] of Object.entries(paths)) {
    out[key] = Array.isArray(value) ? value.map((entry) => (typeof entry === "string" ? rebase(entry) : entry)) : value;
  }
  return out;
}

/** The tsconfig scriptc reads beside the build: the program's entry, the JSX mode the app asked
 *  for, and the `@native/features` mapping to the generated feature module. It extends the app's
 *  own tsconfig when there is one, and carries the app's `paths` and `baseUrl` into this
 *  directory so those settings resolve where they did. */
export function writeBuildTsconfig(buildDir: string, appDir: string, srcOut: string, jsx: JsxSettings | null): void {
  // scriptc requires null and undefined to be distinct static types, as its inherited default
  // has them; only the JSX options come from the app's own tsconfig. The automatic runtime's
  // import source is an absolute path, so every JSX file reaches the build's own runtime
  // whatever directory it sits in.
  const compilerOptions: { [key: string]: unknown } = { strictNullChecks: true };
  if (jsx !== null) {
    compilerOptions.jsx = jsx.jsx;
    if (jsx.jsx === "react-jsx" || jsx.jsx === "react-jsxdev") {
      compilerOptions.jsxImportSource = join(srcOut, JSX_SHIM);
    } else if (jsx.jsx === "react") {
      compilerOptions.jsxFactory = jsx.jsxFactory;
      compilerOptions.jsxFragmentFactory = jsx.jsxFragmentFactory;
    }
  }
  writeBuildTsconfigFor(buildDir, appDir, compilerOptions, join(buildDir, FEATURES_FILE));
}

/**
 * Writes the tsconfig a generated project reads. It extends the app's own tsconfig — the settings
 * a build keeps, so a project the compiler analyzes and a build agree on the app's strictness and
 * library — and carries the app's `paths` and `baseUrl` into `dir` so those resolve where they
 * did. `features` is the feature module the `@native/features` specifier points at.
 */
export function writeBuildTsconfigFor(dir: string, appDir: string, compilerOptions: { [key: string]: unknown }, features: string): void {
  const own = join(appDir, "tsconfig.json");
  const appOptions = appPathOptions(appDir);
  const toDir = (path: string): string => relative(dir, path).split("\\").join("/") || ".";
  // With a baseUrl, path entries resolve against it. Without one, they resolve against the
  // directory of the config that declared them, so a config here rebases each entry to this
  // directory rather than inventing a baseUrl.
  let baseDir = dir;
  let paths = appOptions.paths;
  if (appOptions.baseUrl !== null) {
    baseDir = appOptions.baseUrl;
    compilerOptions.baseUrl = toDir(baseDir);
  } else if (paths === null) {
    baseDir = appDir;
    compilerOptions.baseUrl = toDir(baseDir);
  } else {
    paths = rebasePaths(paths, appOptions.pathsDir ?? appDir, dir);
  }
  const featuresPath = relative(baseDir, features).split("\\").join("/");
  compilerOptions.paths = {
    ...(paths ?? {}),
    [FEATURES_SPECIFIER]: [featuresPath.startsWith(".") ? featuresPath : "./" + featuresPath],
  };
  // The entry and what it imports are the program. Left to itself, the compiler also takes every
  // file under the project dir as a root, and a declaration file it is handed that way is one it
  // can't load; the declarations the build copies for a vendored module are read through the
  // import that names them instead.
  const config: { [key: string]: unknown } = { files: ["./entry.ts"], compilerOptions };
  if (existsSync(own)) {
    const relativeOwn = relative(dir, own).split("\\").join("/");
    config["extends"] = relativeOwn.startsWith(".") ? relativeOwn : "./" + relativeOwn;
  }
  writeBuildFile(dir, join(dir, "tsconfig.json"), JSON.stringify(config, null, 2) + "\n");
}

/** True when the tsconfig the build reads names the browser's DOM library in `lib`, so a build
 *  without JSX already type-checks against lib.dom.d.ts. */
export function appNamesDomLib(buildDir: string): boolean {
  const seen = new Set<string>();
  const read = (file: string): string[] | null => {
    if (seen.has(file) || seen.size > 8) return null;
    seen.add(file);
    let cfg: any;
    try {
      cfg = parseJsonc(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      return null;
    }
    if (cfg === null || typeof cfg !== "object") return null;
    const parents = typeof cfg.extends === "string" ? [cfg.extends] : Array.isArray(cfg.extends) ? cfg.extends.filter((v: any) => typeof v === "string") : [];
    let fromParent: string[] | null = null;
    for (const spec of parents) {
      const inherited = extendsFile(spec, dirname(file));
      const lib = inherited === null ? null : read(inherited);
      if (lib !== null) fromParent = lib;
    }
    const lib = cfg.compilerOptions?.lib;
    return Array.isArray(lib) ? lib.filter((v: any) => typeof v === "string") : fromParent;
  };
  for (let dir = buildDir; ; ) {
    const file = join(dir, "tsconfig.json");
    if (existsSync(file)) {
      const lib = read(file);
      return lib !== null && lib.some((name) => /^dom(\.|$)/i.test(name));
    }
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/** The file a tsconfig's `extends` names: a relative path, or a package's config. */
function extendsFile(spec: string, fromDir: string): string | null {
  if (spec.startsWith(".") || spec.startsWith("/")) {
    const base = resolve(fromDir, spec);
    for (const candidate of [base, base + ".json", join(base, "tsconfig.json")]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
  }
  const require = createRequire(join(fromDir, "_.js"));
  for (const candidate of [spec, spec + ".json", spec + "/tsconfig.json"]) {
    try {
      return require.resolve(candidate);
    } catch {
      // try the next spelling
    }
  }
  return null;
}

/** True when the build type-checks with the app's own @types/node. scriptc reads a project's
 *  @types/node only for a project with a tsconfig: from a directory with none it type-checks
 *  with its own Node declarations instead. With one, it finds the type directive named `node`
 *  by searching the node_modules directories above the entry file. */
export function nodeTypesDir(buildDir: string): string | null {
  let project = false;
  for (let dir = buildDir; ; ) {
    if (existsSync(join(dir, "tsconfig.json"))) {
      project = true;
      break;
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!project) return null;
  for (let dir = buildDir; ; ) {
    const pkg = join(dir, "node_modules", "@types", "node");
    if (existsSync(join(pkg, "package.json"))) return pkg;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** True when the build type-checks with the app's own @types/node. */
export function nodeTypesInstalled(buildDir: string): boolean {
  return nodeTypesDir(buildDir) !== null;
}

/** The generated DOM globals for a build, leaving the names the installed @types/node declares
 *  to Node. */
export function domGlobalsFor(buildDir: string): string {
  const nodeDir = nodeTypesDir(buildDir);
  return domGlobalsModule(RUNTIME, nodeDir !== null, nodeDir === null ? undefined : nodeDeclaredGlobals(nodeDir));
}

/** The package.json of the installed package `pkg` that holds `file`, or null. */
function packageManifest(pkg: string, file: string): { dir: string; data: any } | null {
  let dir = dirname(file);
  for (;;) {
    const pj = join(dir, "package.json");
    if (existsSync(pj)) {
      try {
        const data = JSON.parse(readFileSync(pj, "utf8"));
        if (data.name === pkg) return { dir, data };
      } catch {
        // A package.json that doesn't parse describes nothing.
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The type declarations an exports-map entry names. Only a `types` condition names one: the
 *  other conditions name the JavaScript that runs, which a copy must not be checked against. The
 *  condition's own value may be an object, as DefinitelyTyped writes it. */
/** The conditions a bare import resolves with (see conditions.ts): a CommonJS declaration takes
 *  the package's `require` build, an ES module declaration its `import` build, and both take the
 *  runtime's `native` build ahead of them. A dual package names different types for the two, and
 *  picking the wrong one hands the program the other module's types. `node` is a condition of the
 *  runtime scriptc produces and `default` is the catch-all; the map's own key order decides among
 *  the conditions the importing declaration accepts, as Node and TypeScript resolve an exports
 *  object, so these lists name what is accepted, not an order. */

/** Whether an exports or imports map key is a condition this resolution accepts: `types` names a
 *  declaration outright, `default` is the fallback, and the rest are the importing module's. */
function acceptedCondition(key: string, conditions: readonly string[]): boolean {
  return key === "types" || key === "default" || conditions.includes(key);
}

export function typesIn(value: any, dir: string, inTypes = false, conditions: readonly string[] = IMPORT_CONDITIONS): string | null {
  if (typeof value === "string") return inTypes ? join(dir, value) : null;
  if (value === null || typeof value !== "object") return null;
  // Node and TypeScript read an exports object in its own key order, accepting `types` (a
  // declaration outright), `default` and the conditions the importing module takes; the first key
  // that answers wins. A condition that names JavaScript rather than a declaration still answers
  // nothing where a declaration is wanted, so its string falls through as before.
  for (const key of Object.keys(value)) {
    if (!acceptedCondition(key, conditions)) continue;
    const hit = typesIn(value[key], dir, inTypes || key === "types", conditions);
    if (hit !== null) return hit;
  }
  return null;
}

/** The value an exports map holds for a subpath key, with the text its `*` matched. */
export function exportsEntry(map: any, key: string): { value: any; match: string } | null {
  if (map === null || typeof map !== "object" || Array.isArray(map)) return null;
  if (Object.prototype.hasOwnProperty.call(map, key)) return { value: map[key], match: "" };
  // Node's PATTERN_KEY_COMPARE: the pattern with the longest prefix before `*` wins, then the
  // longer pattern overall. Ranking by total length alone lets a broad prefix shadow a narrower
  // one and picks the wrong declaration.
  let best: { key: string; match: string; baseLength: number } | null = null;
  for (const pattern of Object.keys(map)) {
    const star = pattern.indexOf("*");
    if (star < 0 || pattern.indexOf("*", star + 1) >= 0) continue;
    const prefix = pattern.slice(0, star), suffix = pattern.slice(star + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    if (key.length < prefix.length + suffix.length) continue;
    const match = key.slice(prefix.length, key.length - suffix.length);
    const baseLength = star + 1;
    if (best === null || baseLength > best.baseLength
      || (baseLength === best.baseLength && pattern.length > best.key.length)) {
      best = { key: pattern, match, baseLength };
    }
  }
  return best === null ? null : { value: map[best.key], match: best.match };
}

/** The file an exports-map value names, following its conditions and substituting a `*` match.
 *  A package may name only the JavaScript it runs (`"./*": "./dist/*.js"`); the declaration
 *  TypeScript reads for it is the one beside that file. */
function exportsFile(value: any, dir: string, match: string, conditions: readonly string[] = IMPORT_CONDITIONS): string | null {
  if (typeof value === "string") return join(dir, value.replace(/\*/g, match));
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = exportsFile(item, dir, match, conditions);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  // The map's own key order decides among the conditions the importing module accepts, as Node
  // resolves the object; `types` names a declaration outright and `default` is the fallback.
  for (const key of Object.keys(value)) {
    if (!acceptedCondition(key, conditions)) continue;
    const hit = exportsFile(value[key], dir, match, conditions);
    if (hit !== null) return hit;
  }
  return null;
}

/** The JavaScript file an exports-map value names, following its conditions: `types` names a
 *  declaration rather than code, so it never answers here. */
function exportsRuntimeFile(value: any, dir: string, match: string, conditions: readonly string[]): string | null {
  const target = runtimeTarget(value, conditions, match);
  return target === null ? null : join(dir, target);
}

/** The target string an exports/imports map value names under these conditions, with a `*` match
 *  substituted. The target may be relative to the package or a bare specifier; the caller decides
 *  how to resolve it. */
function runtimeTarget(value: any, conditions: readonly string[], match: string = ""): string | null {
  if (typeof value === "string") return value.replace(/\*/g, match);
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = runtimeTarget(item, conditions, match);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (value === null || typeof value !== "object") return null;
  for (const key of Object.keys(value)) {
    if (key === "types" || !acceptedCondition(key, conditions)) continue;
    const hit = runtimeTarget(value[key], conditions, match);
    if (hit !== null) return hit;
  }
  return null;
}

/** True when a file is read as CommonJS, so a bare import in it takes the `require` condition: a
 *  `.cjs`/`.d.cts` file, or a `.js`/`.ts`/`.d.ts` file whose package doesn't say "type": "module". */
export function importsWithRequire(file: string): boolean {
  if (/\.(?:cjs|d\.cts)$/.test(file)) return true;
  if (/\.(?:mjs|d\.mts)$/.test(file)) return false;
  return !isModulePackage(dirname(file));
}

/** The `@types` package directory for `pkg`, searching the node_modules directories above
 *  `fromFile` as TypeScript does. React ships no declarations; they live in `@types/react`, and a
 *  scoped package's declarations are named for its scope: `@types/scope__name`. */
function typesPackageDir(pkg: string, fromFile: string): string | null {
  const name = pkg.startsWith("@") ? pkg.slice(1).replace("/", "__") : pkg;
  let dir = dirname(fromFile);
  for (;;) {
    const candidate = join(dir, "node_modules", "@types", name);
    if (existsSync(candidate)) return candidate;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The declaration file a `@types` package has for a subpath, found the way TypeScript finds it:
 *  the package's declared type entry at its root, an exports-map entry, `<subpath>.d.ts`, or a
 *  directory's `index.d.ts`. */
function typesPackageFile(typesDir: string, subpath: string): string | null {
  let data: any = null;
  try {
    data = JSON.parse(readFileSync(join(typesDir, "package.json"), "utf8"));
  } catch {
    // A package.json that doesn't parse describes nothing.
  }
  if (subpath === "") {
    for (const field of ["types", "typings"]) {
      if (typeof data?.[field] === "string" && existsSync(join(typesDir, data[field]))) return join(typesDir, data[field]);
    }
  }
  const exportsMap = data?.exports;
  if (exportsMap !== null && typeof exportsMap === "object" && !Array.isArray(exportsMap)) {
    const hit = typesIn(exportsMap[subpath === "" ? "." : "./" + subpath], typesDir);
    if (hit !== null && existsSync(hit)) return hit;
  }
  const base = join(typesDir, subpath);
  const candidates = subpath === "" ? [join(typesDir, "index.d.ts")] : [base + ".d.ts", join(base, "index.d.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** The package that holds `file`, by the nearest package.json that names one. */
function packageAt(file: string): { dir: string; data: any } | null {
  let dir = dirname(file);
  for (;;) {
    const pj = join(dir, "package.json");
    if (existsSync(pj)) {
      try {
        const data = JSON.parse(readFileSync(pj, "utf8"));
        if (typeof data.name === "string") return { dir, data };
      } catch {
        // A package.json that doesn't parse describes nothing.
      }
    }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** True when an import clause binds `name`: a named, namespace or default import. */
function bindsName(clause: string, name: string): boolean {
  const braces = /\{([^}]*)\}/.exec(clause);
  if (braces !== null) {
    for (const part of braces[1].split(",")) {
      const bits = part.trim().split(/\s+as\s+/);
      if (bits[bits.length - 1].trim() === name) return true;
    }
  }
  const star = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
  if (star !== null) return star[1] === name;
  // A default import is what is left once the braces and a namespace alias are gone.
  const rest = clause.replace(/\{[^}]*\}/, "").trim();
  return rest === name;
}

/** The JSX types a classic-runtime app's factory comes with: TypeScript looks the JSX namespace
 *  up in the module that declares `jsxFactory`, so the build finds that module the same way, as
 *  the app's own import of the factory, and takes the package's type declarations. */
function factoryTypes(appDir: string, factory: string): string | null {
  const root = factory.split(".")[0].trim();
  for (const { path, text } of appSources(appDir)) {
    for (const m of text.matchAll(/import\s+([^;]*?)\s+from\s+(["'])([^"']+)\2/g)) {
      if (!bindsName(m[1], root)) continue;
      const target = resolveSpecifier(m[3], path, appDir);
      if (target === null) continue;
      const types = declarationFor(m[3], target, path);
      if (types !== null) return types;
    }
  }
  return null;
}

/** Writes the build's JSX runtime, and vendors the app's runtime so it can re-export it. For the
 *  automatic runtime that is one module per runtime the tsconfig names (`jsx-runtime`, or a dev
 *  build's `jsx-dev-runtime`). scriptc's classic transform finds the JSX namespace only when it
 *  is global, so there the build writes one from the factory's package instead. The entry imports
 *  the classic one for its `declare global` to be part of the program. */
function installJsxRuntime(appDir: string, srcOut: string, vendored: Vendored, jsx: JsxSettings): string | null {
  const dir = join(srcOut, JSX_SHIM);
  if (jsx.jsx === "react") {
    const types = factoryTypes(appDir, jsx.jsxFactory);
    if (types === null) return null;
    const out = join(dir, "globals.ts");
    // Type aliases, not interfaces extending the package's: its ElementClass can be a union.
    writeBuildFile(vendored.root, out, [
      "// Generated by native: the classic JSX runtime's types, as the global namespace scriptc's",
      "// transform reads. TypeScript would take them from the module that declares the factory.",
      `import type { JSX as AppJSX } from ${JSON.stringify(importPath(dir, types).replace(/\.d\.ts$/, ""))};`,
      "declare global {",
      "  namespace JSX {",
      "    type IntrinsicElements = AppJSX.IntrinsicElements;",
      "    type Element = AppJSX.Element;",
      "    type ElementClass = AppJSX.ElementClass;",
      "    type ElementAttributesProperty = AppJSX.ElementAttributesProperty;",
      "    type ElementChildrenAttribute = AppJSX.ElementChildrenAttribute;",
      "    type IntrinsicAttributes = AppJSX.IntrinsicAttributes;",
      "  }",
      "}",
      "export {};",
      "",
    ].join("\n"));
    return out;
  }
  const subpath = jsx.jsx === "react-jsxdev" ? "jsx-dev-runtime" : "jsx-runtime";
  const spec = `${jsx.jsxImportSource}/${subpath}`;
  const target = resolveSpecifier(spec, join(appDir, "_.js"), appDir);
  if (target === null) die(`${spec} isn't installed, and JSX needs it (npm install ${jsx.jsxImportSource})`);
  const types = declarationFor(spec, target, join(appDir, "_.js"));
  if (types === null) die(`${spec} has no type declarations, and JSX needs them to type-check`);

  // The copy needs no declaration beside it: the JSX namespace is a type no JavaScript value
  // stands for, so the shim below names the runtime's types itself and leaves its functions
  // typed from their own JavaScript, as any module without declarations is.
  const copy = copyDependency(target, srcOut, vendored);
  // The values come from the vendored copy; the types from the installed package, without the
  // extension, which a path ending in .d.ts needs a flag this build doesn't set. A JSX function
  // keeps the declared signature rather than its JavaScript's: a runtime written in JavaScript
  // may name fewer parameters than the JSX contract passes (React 19.3's development runtime
  // names four of the six), and a typed call passes all six.
  const declared = readFileSync(types, "utf8");
  const functions = (subpath === "jsx-dev-runtime" ? ["jsxDEV"] : ["jsx", "jsxs"]).filter((name) =>
    new RegExp(`\\bfunction\\s+${name}\\b`).test(declared),
  );
  // A declared function with type parameters keeps its declared type as a value: forwarding its
  // generics through a wrapper isn't expressible without copying them, and `Parameters<typeof f>`
  // erases them (preact's `jsx<P>` became `ComponentType<unknown>`). A non-generic one is wrapped
  // with the declared parameters, so a call the contract allows still type-checks.
  const typed = functions.flatMap((name) => {
    const imports = [
      `import { ${name} as _${name} } from ${JSON.stringify(importPath(dir, copy))};`,
      `import type { ${name} as _${name}Declared } from ${JSON.stringify(typesSpecifier(dir, types))};`,
    ];
    if (new RegExp(`\\bfunction\\s+${name}\\s*<`).test(declared)) {
      return [...imports, `export const ${name}: typeof _${name}Declared = _${name} as any;`];
    }
    const parameters = declaredParameters(declared, name);
    const params = parameters.map((_, i) => `p${i}`);
    return [
      ...imports,
      `export function ${name}(`,
      ...parameters.map(
        (parameter, i) =>
          `  ${params[i]}${parameter.optional ? "?" : ""}: Parameters<typeof _${name}Declared>[${i}],`,
      ),
      `): ReturnType<typeof _${name}Declared> {`,
      `  return (_${name} as any)(${params.join(", ")});`,
      `}`,
    ];
  });
  // A CommonJS runtime assigns `module.exports`, which a build reads as an `export =`, and a
  // module with that export can't be re-exported with `export *`. The JSX functions are exported
  // by name below; Fragment, the one other name the transform imports, is re-exported directly.
  const cjs = copy.endsWith(".cjs");
  // Fragment is a symbol in React's CommonJS runtime, where its declarations give it the type of
  // a component; the shim keeps the value and leaves its type open, as the runtime's own
  // declarations are what JSX checks against.
  //
  // React's Fragment is `Symbol.for("react.fragment")`, from React 16 on. Reading it through the
  // CommonJS runtime at the shim's load miscompiles on scriptc 0.4.16: the read is lowered to the
  // same-named `REACT_FRAGMENT_TYPE` of react.production.js, which the automatic JSX import loads
  // after this shim, so the app crashed before its first frame. The registry symbol is the same
  // value and needs no module to have run.
  const reactRuntime = jsx.jsxImportSource === "react";
  const header = cjs
    ? reactRuntime
      ? ['export const Fragment: any = Symbol.for("react.fragment");']
      : [
          `import { Fragment as _Fragment } from ${JSON.stringify(importPath(dir, copy))};`,
          "export const Fragment: any = _Fragment;",
        ]
    : [`export * from ${JSON.stringify(importPath(dir, copy))};`];
  writeBuildFile(vendored.root, join(dir, subpath + ".ts"), [
    "// Generated by native: the app's JSX runtime, as one module instance.",
    ...header,
    ...typed,
    `export type { JSX } from ${JSON.stringify(typesSpecifier(dir, types))};`,
    "",
  ].join("\n"));
  return null;
}

/** The parameters the declaration's `name` function names, with whether each
 * is optional (`key?:`, or a default value); the wrapper keeps a parameter
 * optional, so a call the contract allows without it still type-checks. */
function declaredParameters(text: string, name: string): { optional: boolean }[] {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(text);
  if (match === null) return [];
  let depth = 1;
  const parameters: { optional: boolean }[] = [];
  let current = "";
  for (let i = match.index + match[0].length; i < text.length && depth > 0; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") depth--;
    if (depth === 0) break;
    if (depth !== 1) {
      current += ch;
      continue;
    }
    if (ch === ",") {
      // A trailing comma before the closing parenthesis adds no parameter.
      if (current.trim() !== "") parameters.push({ optional: isOptionalParameter(current) });
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() !== "") parameters.push({ optional: isOptionalParameter(current) });
  return parameters;
}

/** Whether one parameter's declaration text makes it optional. */
function isOptionalParameter(text: string): boolean {
  return /^\s*\.\.\./.test(text) || text.includes("?") || text.includes("=");
}

/** The specifier a generated module imports a declaration by. TypeScript drops a `.d.ts`
 *  extension from the path it writes, and reads `.d.mts` and `.d.cts` as the JavaScript kinds
 *  they describe. */
function typesSpecifier(fromDir: string, types: string): string {
  return importPath(fromDir, types).replace(/\.d\.mts$/, ".mjs").replace(/\.d\.cts$/, ".cjs").replace(/\.d\.ts$/, "");
}

/** A URL a script hands fetch() as a string literal, whose file the build can find. */
const FETCH_LITERAL = /\bfetch\s*\(\s*(["'])([^"'\n]+)\1/g;

/** The path a page-relative URL names, with "." and ".." resolved and ".." stopping at the
 *  page's directory, as the runtime resolves a fetch URL (see runtime/fetch.ts). */
function normalizeUrlPath(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (out.length > 0) out.pop(); continue; }
    out.push(part);
  }
  return out.join("/");
}

/** A URL's path as the bytes it names: the runtime percent-decodes a fetch URL's path. */
function decodeUrlPath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Collects the files the app's scripts load and the build can see: a literal URL passed to
 * fetch(), and an import of a file that isn't a module (a JSON table, a binary). The runtime
 * resolves a fetch URL against the page's directory, so the build does too, whatever directory
 * the script sits in. A URL that names nothing is left alone: it fails at runtime as it did
 * before, which is how a page that expects a failed fetch keeps working.
 */
function collectScriptAssets(appDir: string, bundle: AssetBundle,
  sources: Iterable<{ path: string; text: string }> = appSources(appDir)): void {
  for (const { path, text } of sources) {
    for (const m of text.matchAll(FETCH_LITERAL)) {
      const url = m[2];
      const clean = url.split(/[?#]/)[0];
      if (clean === "" || clean.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(clean)) continue;
      const target = join(appDir, normalizeUrlPath(decodeUrlPath(clean)));
      if (existsSync(target) && statSync(target).isFile()) bundle.add(target);
    }
    for (const m of text.matchAll(SPECIFIER)) {
      if (inComment(text, m.index ?? 0)) continue;
      const spec = m[2];
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
      const target = resolveSpecifier(spec, path, appDir);
      if (target === null || SOURCE_EXTS.includes(extname(target))) continue;
      bundle.add(target);
    }
  }
}

/** The text of every source file the app's scripts import, transitively, the app's own modules
 *  included. A package builds elements the page never spells out, so without this the build sees
 *  no tags to match and no class names to test, and drops their rules. */
function scriptDependencyText(appDir: string, scripts: { path: string | null; text: string }[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (text: string, fromFile: string): void => {
    for (const m of text.matchAll(SPECIFIER)) {
      if (inComment(text, m.index ?? 0)) continue;
      const target = resolveSpecifier(m[2], fromFile, appDir);
      if (target === null || seen.has(target) || !SOURCE_EXTS.includes(extname(target))) continue;
      seen.add(target);
      const dep = readFileSync(target, "utf8");
      out.push(dep);
      visit(dep, target);
    }
  };
  for (const s of scripts) visit(s.text, s.path ?? join(appDir, "_.js"));
  return out;
}


// ---------------------------------------------------------------------------
// The build

/** An app's front end compiled, before anything is written or scriptc runs. */
export interface FrontEnd {
  htmlPath: string;
  appDir: string;
  app: CompiledApp;
  diags: Diagnostics;
  /** The files the app reads at runtime, for a build that is copied into a bundle. */
  bundle: AssetBundle | null;
  /** Time the HTML/CSS front end took, in milliseconds. */
  frontEndMs: number;
}

/** The part of the front end a build keeps: its page, its compiled tables, the diagnostics
 *  it printed and how long it took. */
export type AppBuild = Omit<FrontEnd, "diags"> & { diagnostics: string };

export interface BuildResult {
  /** The executable to run: inside the .app on macOS. */
  output: string;
  /** The directory the app's own files were copied into, or "" for a build that isn't bundled. */
  resources: string;
  /** What the bundle holds, for the build's summary line; 0 files for a dev build. */
  assets: BundleCopy;
  /** The whole native side of the build, in milliseconds. */
  nativeMs: number;
  /** scriptc's compile and link, in milliseconds. */
  scriptcMs: number;
  /** True when an earlier build's executable was reused instead of compiling. */
  cached: boolean;
  /** The page's compiled front end; absent when a build before the front end answered. */
  app?: CompiledApp;
}

/** Where a build's executable, and the app's files, go: a .app bundle on macOS, the executable
 *  plus a resources directory beside it elsewhere. A dev build writes just the executable. */
export interface OutputPaths {
  executable: string;
  resources: string;
  /** The .app directory, or null when the build isn't a bundle. */
  bundle: string | null;
  /** The path a caller asked for, which stays a way to run the app on macOS. */
  alias: string;
}

export function outputPaths(out: string, bundled: boolean): OutputPaths {
  // A Windows executable carries its extension, so a build's output is run by the name it has.
  const exe = buildingWindows() && !out.endsWith(".exe") ? out + ".exe" : out;
  if (!bundled) return { executable: exe, resources: "", bundle: null, alias: out };
  if (MACOS) {
    const dir = out.endsWith(".app") ? out : out + ".app";
    const name = basename(dir, ".app");
    return {
      executable: join(dir, "Contents", "MacOS", name),
      resources: join(dir, "Contents", "Resources"),
      bundle: dir,
      alias: out,
    };
  }
  return { executable: exe, resources: exe + ".resources", bundle: null, alias: out };
}

/** Escapes text for an XML plist's string value. */
function xmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** A bundle identifier made from the app's name, as macOS expects ("letters, digits, hyphen, period"). */
function bundleIdentifier(name: string): string {
  const id = name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").replace(/^-+|-+$/g, "");
  return "dev.native-sdk." + (id === "" ? "app" : id);
}

/**
 * The Info.plist that makes the .app directory an app Finder can open. The app metadata names the
 * bundle, its display name, its version and its icon; the fallback covers a build with no page to
 * read it from.
 */
export function writeInfoPlist(bundleDir: string, executableName: string, title: string,
  info: AppInfo | null = null, iconFile: string | null = null): void {
  const name = info === null ? (title === "" ? executableName : title) : info.shortName;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>CFBundleDevelopmentRegion</key><string>en</string>",
    `  <key>CFBundleExecutable</key><string>${xmlText(executableName)}</string>`,
    `  <key>CFBundleIdentifier</key><string>${xmlText(info === null ? bundleIdentifier(executableName) : info.id)}</string>`,
    "  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>",
    `  <key>CFBundleName</key><string>${xmlText(name)}</string>`,
    ...(info === null || info.name === name ? [] : [`  <key>CFBundleDisplayName</key><string>${xmlText(info.name)}</string>`]),
    "  <key>CFBundlePackageType</key><string>APPL</string>",
    `  <key>CFBundleShortVersionString</key><string>${xmlText(info === null ? "1.0" : info.version)}</string>`,
    `  <key>CFBundleVersion</key><string>${xmlText(info === null ? "1" : info.version)}</string>`,
    ...(iconFile === null ? [] : [`  <key>CFBundleIconFile</key><string>${xmlText(iconFile)}</string>`]),
    "  <key>LSApplicationCategoryType</key><string>public.app-category.utilities</string>",
    "  <key>NSHighResolutionCapable</key><true/>",
    "  <key>NSPrincipalClass</key><string>NSApplication</string>",
    "</dict>",
    "</plist>",
    "",
  ];
  const contents = join(bundleDir, "Contents");
  // The bundle's Contents directory is made from the bundle itself, which the build has already
  // checked: a link at it would put the plist, and the bundle's layout, outside the app.
  makeRealDir(dirChain(contents, dirname(bundleDir)), contents);
  refuseSymlink(join(contents, "Info.plist"), "the app bundle's Info.plist");
  writeFileSync(join(contents, "Info.plist"), lines.join("\n"));
}

/** The file a dev build's runtime watches for recompiled HTML/CSS tables. */
export const DEV_DATA = "dev.json";

export function devDataPath(appDir: string): string {
  return join(appDir, ".native", DEV_DATA);
}

/** Computes and writes the build's element-set fact; returns it for the cache entry. */
function recordElementSet(buildDir: string, pageTags: readonly string[]): ElementSet {
  const set = elementSetFor(buildDir, pageTags);
  writeElementSet(buildDir, set);
  if (process.env["NATIVE_ELEMENT_SET"] === "1") {
    console.error(`native: element set ${set.tags.length} tags ` +
      `(${set.complete ? "complete" : "incomplete"}): ${set.tags.join(" ")}`);
  }
  return set;
}

/** The page's tag list from a written page-tables file, or [] when it has none. */
function readPageTags(file: string): string[] {
  try {
    const data = JSON.parse(readFileSync(file, "utf8")) as { tags?: unknown };
    return Array.isArray(data.tags) ? data.tags.filter((tag): tag is string => typeof tag === "string") : [];
  } catch {
    return [];
  }
}

/** Writes the compiled tables to a file a runtime reads them from, replacing it atomically: a
 *  run that is starting reads either the old tables or the new ones. `buildDir` says the file is
 *  the build directory's, written through writeBuildFile; a bundle's tables directory is refused
 *  when it is a symbolic link instead, since the bundle is shared with the runtime. */
function writeTables(file: string, app: CompiledApp, root: string = dirname(file),
  buildDir: string | null = null): void {
  if (buildDir !== null) {
    writeBuildFile(buildDir, file, JSON.stringify(app.tables));
    return;
  }
  const dir = dirname(file);
  // The tables directory is made one name at a time from the build's output root: a link planted
  // at it would aim this write outside the build. The temporary name is fresh and exclusive, so a
  // link planted there is not written through either.
  makeRealDir(dirChain(dir, root), file);
  assertInsideOutput(dir, root);
  const tmp = join(dir, `.tables-${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(app.tables), { flag: "wx" });
  renameSync(tmp, file);
}

/** Writes the compiled tables where a dev build's runtime reads them. */
export function writeDevData(appDir: string, app: CompiledApp): void {
  writeTables(devDataPath(appDir), app, appDir, prepareBuildDir(appDir));
}

/** Where a release build's runtime reads the compiled tables: a file in the bundle's own
 *  directory, beside the app's files. The executable carries no tables of its own. */
export function pageDataPath(resources: string): string {
  return join(resources, PAGE_TABLES_DIR, PAGE_TABLES_FILE);
}

/** Writes the compiled tables into a build's bundle, where the next launch reads them. */
export function writePageData(resources: string, app: CompiledApp, root: string = resources): void {
  writeTables(pageDataPath(resources), app, root);
}

/** The canvas-family class names a page may name without ever building a
 * canvas: their modules still have to be linked, or the class is an empty
 * stub and the page's pixel buffers break. */
const CANVAS_CLASSES =
  /\b(?:CanvasRenderingContext2D|CanvasGradient|CanvasPattern|ImageData|Path2D|OffscreenCanvas|ImageBitmap|ImageBitmapRenderingContext|DOMMatrix|DOMMatrixReadOnly|DOMPoint|DOMRect|TextMetrics)\b/;

/** The getContext calls in `code`, by their literal kind. A call whose kind is
 * a template literal or any other expression is dynamic: the build cannot
 * prove which kind it is, so both stay. */
function contextKinds(code: string): { two: boolean; webgl: boolean; dynamic: boolean; any: boolean } {
  let two = false;
  let webgl = false;
  let dynamic = false;
  let any = false;
  const re = /\bgetContext\s*\(/g;
  for (let m = re.exec(code); m !== null; m = re.exec(code)) {
    any = true;
    let i = m.index + m[0].length;
    while (i < code.length && /\s/.test(code[i]!)) i++;
    const quote = code[i];
    if (quote === '"' || quote === "'") {
      let value = "";
      for (i++; i < code.length && code[i] !== quote; i++) {
        if (code[i] === "\\" && i + 1 < code.length) i++;
        value += code[i];
      }
      if (value === "2d") two = true;
      else if (value === "webgl" || value === "webgl2" || value === "experimental-webgl") webgl = true;
      else dynamic = true;
    } else {
      // A template literal, an identifier, a member expression: the kind is
      // not a plain string here, so both context kinds stay available.
      dynamic = true;
    }
  }
  return { two, webgl, dynamic, any };
}

/** What the page's sources can reach of the canvas surface. `code` is every
 * module in the app's import graph plus its inline handlers; `complete` is
 * false when a source could not be read, in which case both kinds stay. */
export function canvasFeatureUse(html: string, code: string, complete = true): { two: boolean; webgl: boolean } {
  if (!complete) return { two: true, webgl: true };
  const classes = CANVAS_CLASSES.test(code);
  const webglClasses = /\bWebGL2RenderingContext\b/.test(code);
  const kinds = contextKinds(code);
  const canBuildCanvas =
    /<canvas[\s>]/i.test(html) || /createElement\s*\(\s*["']canvas["']\s*\)/.test(code);
  if (!canBuildCanvas && !classes && !webglClasses && !kinds.any) return { two: false, webgl: false };
  // A named canvas-family class keeps the 2D module even with no canvas tag.
  const two = classes || kinds.two || kinds.dynamic || (kinds.any && !kinds.webgl) || (!kinds.any && !webglClasses);
  const webgl = webglClasses || kinds.webgl || kinds.dynamic;
  return { two, webgl };
}

/** Reads the page and every module the build copied into `sources`, plus the
 * page's inline handlers. `complete` is false when any source could not be
 * read: the caller then keeps both context kinds rather than guess. */
export function canvasFeatureSources(
  htmlPath: string,
  sources: string,
  handlers: readonly { code: string }[],
  scripts: readonly { text: string; path: string | null }[],
): { html: string; code: string; complete: boolean } {
  let html = "";
  let complete = true;
  try {
    html = readFileSync(htmlPath, "utf8");
  } catch {
    complete = false;
  }
  // Every page script: inline text as parsed, and an external file's own
  // bytes. The module graph below adds the modules the page imports.
  const parts: string[] = handlers.map((h) => h.code);
  for (const script of scripts) {
    parts.push(script.text);
    if (script.path === null) continue;
    try {
      parts.push(readFileSync(script.path, "utf8"));
    } catch {
      complete = false;
    }
  }
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
        try {
          parts.push(readFileSync(path, "utf8"));
        } catch {
          complete = false;
        }
      }
    }
  };
  walk(sources);
  const code = parts.join("\n");
  // A page can make its canvas through any element-creating API, not only a literal
  // `createElement("canvas")`: `createElement(tag)`, `innerHTML`, `insertAdjacentHTML` and friends
  // can make one at run time. The element-set scan (#1090) is complete only when every such API
  // names its tag literally; when it can't, keep both context kinds rather than drop the one the
  // page will ask for. A false "incomplete" only costs bytes; a false "complete" changes behavior.
  return { html, code, complete: complete && scanElementSet(code).complete };
}

/** A page's scripts as one string: the dev command rebuilds when this changes, since a script
 *  cannot be applied to a running process. */
export function scriptSignature(scripts: { path: string | null; text: string }[]): string {
  return scripts.map((s) => (s.path !== null ? `file:${s.path}` : `inline:${s.text}`)).join("\u0000");
}

/**
 * Writes the one module a page's classic scripts share, in document order, with the page's handler
 * attributes attached in that scope before the first of them runs. A name a script leaves on the
 * window is bound for the scripts after it, as a browser's global object does. Returns the file.
 *
 * The module is TypeScript when every script in it is (so they keep their checking), and plain
 * JavaScript otherwise; a page that mixes the two loses the checking of its TypeScript scripts,
 * which is the price of their sharing one scope. Inline scripts are JavaScript already.
 */
function writeClassicScripts(srcOut: string, classic: ScriptFile[], handlers: HandlerAttribute[], appDir: string, htmlPath: string): string {
  const ts = classic.filter((s) => s.path !== null && /\.[cm]?tsx?$/.test(s.path));
  const allTs = ts.length === classic.length;
  const mixed = ts.length > 0 && !allTs;
  const out = join(srcOut, allTs || mixed ? ".scripts.ts" : ".scripts.js");
  const lines: string[] = [];
  // The pragma has to be the file's first line, which is why the banner follows it. A page of
  // JavaScript gets it too: its scripts are compiled as JavaScript, not checked as TypeScript,
  // and a minified bundle's inferred types (a `window.x = x` the page never wrote, a nullable
  // minified name) are not the page's errors. A TypeScript script in the page keeps its checks.
  if (!allTs) lines.push("// @ts-nocheck");
  lines.push("// Generated by native: the page's classic scripts, in document order and in one scope.");
  lines.push(`import { reportUncaughtError } from ${JSON.stringify(importPath(dirname(out), join(RUNTIME, "window.ts")))};`);
  if (handlers.length > 0) {
    lines.push(`import { attachHandler } from ${JSON.stringify(importPath(dirname(out), join(RUNTIME, "app.ts")))};`);
    for (const h of handlers) {
      lines.push(`attachHandler(${h.node}, ${JSON.stringify(h.type)}, function (this: any, event: any): any {`);
      lines.push(h.code);
      lines.push("});");
    }
  }
  // A declaration that stays in its script's try is block-scoped there; its value is copied
  // into this object as it initializes, which is how the scripts after it see the name at
  // the module's top level. A JavaScript page needs no type on the carrier: only a
  // TypeScript module checks the string index.
  lines.push(allTs || mixed ? "const __nativeBound: any = {};" : "const __nativeBound = {};");
  const declared = topLevelDeclarations(classic.map((s) => s.text).join("\n"));
  const aliased = new Set<string>();
  const texts = classic.map((s) => s.text);
  // Names a script assigns without declaring are the page's globals in a browser; a module is
  // strict, so they get a binding here and are copied onto the window as each script ends.
  const implicit = [...new Set(texts.flatMap((t) => implicitGlobals(t, declared, aliased)))];
  const statements = texts.map(scriptStatements);
  const names = statements.map((sts) => sts.map((st) => (st.decl ? declNames(st.text) : [])));
  const handlerText = handlers.map((h) => `function () {\n${h.code}\n}`).join("\n");
  // The names a script declares that something outside its own try can see — a handler, or another
  // script — have to be module bindings: a block's own names end with the try.
  const shared = new Set<string>();
  for (let i = 0; i < classic.length; i++) {
    let outside = handlerText;
    for (let j = 0; j < texts.length; j++) if (j !== i) outside += "\n" + texts[j];
    // A function or class this script declares is lowered away from the block it was written in,
    // and scriptc can't reference a block-scoped binding from there, so every name its body uses
    // is a module binding too. (A page's own component class capturing a const is the common case.)
    for (const st of scriptStatements(texts[i])) {
      if (!/^(?:(?:async\s+)?function\b|class\b|abstract\s+class\b)/.test(st.text)) continue;
      outside += "\n" + st.text;
    }
    for (const sts of names[i]) for (const n of sts) if (new RegExp("\\b" + n + "\\b").test(outside)) shared.add(n);
  }
  // A declaration hoisted whole (a function, a class, a destructuring) takes the names in its text
  // with it: they are module bindings too. Repeat, since one of those can name another.
  const allDeclared = new Set<string>();
  for (const sts of names) for (const st of sts) for (const n of st) allDeclared.add(n);
  for (let grew = true; grew; ) {
    grew = false;
    for (let i = 0; i < classic.length; i++) {
      for (let k = 0; k < statements[i].length; k++) {
        const st = statements[i][k];
        if (!st.decl || !names[i][k].some((n) => shared.has(n))) continue;
        if (splitVar(st.text) !== null) continue;
        for (const id of identifiersOf(st.text)) {
          if (!allDeclared.has(id) || shared.has(id)) continue;
          shared.add(id);
          grew = true;
        }
      }
    }
  }
  // A name a script assigns without declaring is a property of the page's global object in a
  // browser. A module is strict, so the binding starts from what the window holds and the window
  // is updated after each script (see implicitGlobals).
  // `var`, not `let`: a `var` of the same name anywhere in the scripts (a block at the top level,
  // say) hoists to this scope too, and two `var`s of one name are one binding where a `let` and a
  // `var` would be a redeclaration error.
  for (const name of implicit) {
    lines.push(allTs || mixed
      ? `var ${name}: any = (window as any).${name};`
      : `var ${name} = window.${name};`);
  }
  for (let i = 0; i < classic.length; i++) {
    const s = classic[i];
    // A script sees its own element through document.currentScript while it runs.
    lines.push(`document.currentScript = document.getElementsByTagName("script")[${s.order}];`);
    // A script's statements run inside a try: a throw stops that script only, as a browser's does,
    // and the next script still runs. A declaration stays where it stood, so the statements before
    // it run first, and only a name something outside the try can see is declared at the top too.
    // That keeps a page's own const a const, with the type it infers, whenever nothing else names
    // it. Two things a browser does differently: a function declared in a later script is callable
    // before that script runs, since modules hoist them all; and a let or const read before its
    // statement gives undefined here where a browser's temporal dead zone throws.
    const decls: string[] = [];
    const body: string[] = [];
    const bound: string[] = [];
    for (let k = 0; k < statements[i].length; k++) {
      const st = statements[i][k];
      // An ambient declaration says what exists rather than making it, so it can stand at the top
      // whatever its name is.
      const ambient = /^declare\b/.test(st.text);
      if (!st.decl || !(ambient || names[i][k].some((n) => shared.has(n)))) {
        body.push(st.text);
        continue;
      }
      // A module binding is declared at the top and given its value where the statement stood.
      // A let or const whose initializers name nothing this script declares can move to the top
      // whole, keeping its inferred types; anything else is split, so its initializer keeps its
      // place in the script (and a TypeScript page gets the split's explicit any).
      if (/^(?:const|let)\b/.test(st.text) && hoistableDecl(st.text, allDeclared)) {
        decls.push(st.text);
        continue;
      }
      const split = splitVar(st.text, allTs || mixed);
      if (split !== null) {
        decls.push(split.decl);
        if (split.inits !== "") body.push(split.inits);
        continue;
      }
      // A shared let, const or class keeps its place and publishes each name as it initializes,
      // so its initializer still runs after the statements it uses.
      const inPlace = inPlaceNames(st.text);
      if (inPlace === null) decls.push(st.text);
      else {
        body.push(st.text);
        body.push(inPlace.map((n) => `__nativeBound[${JSON.stringify(n)}] = ${n};`).join(" "));
        for (const n of inPlace) bound.push(n);
      }
    }
    // A classic script's top-level var and function names are window properties in a browser.
    // A name published through __nativeBound is ready only once the binding is rebuilt below.
    const varNames = windowVarNames(s.text);
    const lateVars = varNames.filter((n) => bound.indexOf(n) >= 0);
    // The bundle is TypeScript when any script is: an arbitrary window property needs the cast
    // there, as Window's own type has no index signature.
    const windowWrite = (n: string): string => allTs || mixed ? `(window as any).${n} = ${n};` : `window.${n} = ${n};`;
    for (const n of varNames) if (bound.indexOf(n) < 0) body.push(windowWrite(n));
    // A name the script wrote to without declaring it is a window property too, written where
    // the script's own statements end as a browser would have left it.
    for (const n of implicit) body.push(windowWrite(n));
    for (const d of decls) lines.push(d);
    lines.push("try {");
    for (const b of body) lines.push(b);
    lines.push("} catch (e) {");
    lines.push("  reportUncaughtError(e);");
    lines.push("}");
    for (const n of bound) lines.push(`var ${n} = __nativeBound[${JSON.stringify(n)}];`);
    for (const n of lateVars) lines.push(windowWrite(n));
    const alias = windowAliases(s.text, aliased, declared);
    if (alias !== "") lines.push(alias);
  }
  lines.push("document.currentScript = null;");
  writeBuildFile(dirname(srcOut), out, withDomImports(lines.join("\n") + "\n", out, true, !(allTs || mixed),
    { appDir, baseFile: htmlPath }));
  return out;
}

/** Resolves an app directory or index.html and compiles its HTML and CSS the way a build does,
 *  following the module graph its scripts import. Diagnostics come back rather than ending the
 *  process, so the check command can report them as they are. A `bundled` compile also collects
 *  the files the app reads, for a build that copies them beside the executable. */
export function compileFrontEnd(input: string, bundled = false): FrontEnd {
  let htmlPath = resolve(input);
  if (existsSync(htmlPath) && statSync(htmlPath).isDirectory()) htmlPath = join(htmlPath, "index.html");
  if (!existsSync(htmlPath)) die(`${input}: no index.html found`);
  const appDir = dirname(htmlPath);
  const publicDir = publicDirOf(appDir);

  const t0 = performance.now();
  const diags = new Diagnostics();
  const bundle = bundled ? new AssetBundle(appDir, publicDir) : null;
  // A public directory is the site root, so every file in it goes to the bundle as it is, whether
  // or not the build can see a reference to it: that is what a URL a script builds at runtime
  // names. It goes in first, so a referenced file with the same path takes a name beside it.
  if (bundle !== null) bundle.addPublicDir();
  if (bundle !== null) collectScriptAssets(appDir, bundle);
  const app = compileApp(htmlPath, diags, {
    // "/x" is a public URL when there is a public directory; without one it keeps naming a file
    // beside the page, as it always has.
    root: publicDir ?? undefined,
    publicDir: publicDir ?? undefined,
    scriptDependencies: (scripts) => scriptDependencyText(appDir, scripts),
    bundle: bundle ?? undefined,
  });
  // A page's scripts load files the walk over its source files didn't see: an inline script's
  // literal fetch() is one of them. They resolve against the page's directory, as at runtime.
  if (bundle !== null) {
    collectScriptAssets(appDir, bundle, [
      ...app.scripts.map((s) => ({ path: s.path ?? join(appDir, "_.js"), text: s.text })),
      ...app.handlers.map((h) => ({ path: join(appDir, "_.js"), text: h.code })),
    ]);
  }
  return { htmlPath, appDir, app, diags, bundle, frontEndMs: performance.now() - t0 };
}

/** The page an input names: a directory's index.html, or the file itself. */
export function htmlPathOf(input: string): string {
  let htmlPath = resolve(input);
  if (existsSync(htmlPath) && statSync(htmlPath).isDirectory()) htmlPath = join(htmlPath, "index.html");
  return htmlPath;
}

/** The app directory an input names. */
export function appDirOf(input: string): string {
  return dirname(htmlPathOf(input));
}

/** The executable a build with this output writes. */
export function outputPath(appDir: string, out: string | null): string {
  return resolve(out ?? join(appDir, basename(appDir)));
}

/** The private directory one build compiles in, beside its output. scriptc writes its scratch
 *  (`.scriptc-<label>-<pid>-<random>`) beside whatever output path it is given, and on macOS a
 *  bundled build's output is inside the .app's Contents/MacOS. Giving each output its own stable
 *  scratch directory keeps that scratch out of the bundle, lets a reuse or page-only build sweep
 *  only the directory it owns, and keeps two concurrent builds of different outputs in one
 *  directory from deleting each other's files. The name is stable per output so scriptc's
 *  executable cache (keyed by the output path) still hits across builds. */
export function scriptcScratchDir(output: string): string {
  const tag = createHash("sha256").update(basename(output)).digest("hex").slice(0, 16);
  return join(dirname(output), `.scriptc-build-${tag}`);
}

/** The marker a published debug-symbol bundle carries with the output that made it, so a later
 *  build can tell its own bundle from a directory it must not delete. */
const DSYM_OWNER = ".native-build-output";

/** lstat that treats "a component is missing or is not a directory" as "nothing is there".
 *  Without this, a regular file above the output path makes lstat throw a raw ENOTDIR before the
 *  build's own "is a file, not a directory" diagnostic can report it. */
function lstatIfPresent(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Refuses a symbolic link where a build is about to write. Building through a link is how an
 *  untrusted app could make the output (or the .app's Contents/MacOS) name a directory outside
 *  the project, so none of the published paths may be a link. */
function refuseSymlink(path: string, what: string): void {
  if (lstatIfPresent(path)?.isSymbolicLink() === true)
    die(`can't write ${relative(process.cwd(), path)}: ${what} is a symbolic link, not a directory`);
}

/** A path as the build's own one-line diagnostics name it: relative to where it was run. */
function shownPath(path: string): string {
  return relative(process.cwd(), path) || path;
}

/** The diagnostic for a link or a file where a directory must go, or null when every directory
 *  that exists on the chain is a real one. */
function chainProblem(chain: DirChain, target: string): string | null {
  const bad = linkedComponent(chain);
  if (bad === null) return null;
  return `can't write ${shownPath(target)}: ${shownPath(bad.path)} is ${bad.link ? "a symbolic link" : "a file"}, not a directory`;
}

/** Refuses a link, or a file where a directory must go, anywhere between a trusted root and a
 *  directory the build writes into. A link there would put the directory the build creates, and
 *  everything it publishes beside it, wherever the link points. */
function refuseChain(chain: DirChain, target: string): void {
  const problem = chainProblem(chain, target);
  if (problem !== null) die(problem);
}

/** Makes the directories that hold `target` real ones, one name at a time from the chain's trusted
 *  root, and refuses a link or a file on the way instead of creating the rest through it. */
function makeRealDir(chain: DirChain, target: string): void {
  const bad = makeChain(chain);
  if (bad !== null)
    die(`can't write ${shownPath(target)}: ${shownPath(bad.path)} is ${bad.link ? "a symbolic link" : "a file"}, not a directory`);
}

/** Checks the published output paths before anything is compiled or moved: every directory the
 *  build creates or writes through must be a real one, and the executable may not be a directory.
 *  Inside the app those names are walked from the app's canonical directory; an `-o` path outside
 *  it is walked from the volume's root, so a link anywhere on it is found. `dirChain` follows only
 *  a recognized alias spelling (macOS's `/tmp` -> `/private/tmp`, a home or temporary directory
 *  reached through a link). */
function assertSafeOutput(paths: OutputPaths, output: string, appDir: string): void {
  refuseChain(dirChain(dirname(output), appDir), output);
  if (paths.bundle !== null) {
    refuseChain(dirChain(paths.bundle, appDir), output);
    // The bundle's own layout is the build's to create: a link at one of these names would take
    // the executable, or the app's files, outside the bundle.
    refuseChain(dirChain(join(paths.bundle, "Contents"), appDir), output);
    refuseChain(dirChain(join(paths.bundle, "Contents", "MacOS"), appDir), output);
    refuseChain(dirChain(join(paths.bundle, "Contents", "Resources"), appDir), output);
  } else if (paths.resources !== "") {
    refuseChain(dirChain(paths.resources, appDir), output);
  }
  refuseSymlink(output, "the executable");
  const existing = lstatIfPresent(output);
  if (existing?.isDirectory() === true)
    die(`can't write ${relative(process.cwd(), output)}: it is a directory, not a file`);
  if (paths.alias !== output && paths.alias !== paths.bundle) {
    refuseSymlink(paths.alias, "the output path");
    const alias = lstatIfPresent(paths.alias);
    if (alias?.isDirectory() === true) die(`can't write ${relative(process.cwd(), paths.alias)}: it is a directory, not a file`);
  }
}

/** Removes a scratch directory an earlier build left at this output's name, before this build
 *  makes the directory its own. The scratch name is derived from this output, so a directory there
 *  belongs to an earlier build of it; nothing has been recorded for the new directory yet. The
 *  names above it are checked first: a link planted at one of them would aim the recursive removal
 *  at another directory, so nothing is removed then. A link or file at the scratch name itself is
 *  unlinked, never followed, and only a real directory is removed recursively. */
function removeStaleScratch(output: string, appDir: string): void {
  const dir = scriptcScratchDir(output);
  const chain = dirChain(dir, appDir);
  const above: DirChain = { root: chain.root, segments: chain.segments.slice(0, -1) };
  if (linkedComponent(above) !== null) return;
  const existing = lstatIfPresent(dir);
  if (existing === undefined) return;
  if (existing.isDirectory()) rmSync(dir, { recursive: true, force: true });
  else unlinkSync(dir);
}

/** Removes the scratch directory this build made, after the compiler ran. The output's directory
 *  and the scratch itself must still carry the identities recorded when the build checked and
 *  made them: a link, or a real directory that took either name's place, is not this build's to
 *  remove, so nothing is deleted then. The names above the scratch are checked again as well, so a
 *  link planted at one of them after the build started is never followed. */
function removeOwnedScratch(output: string, appDir: string, ownership: ScratchOwnership): void {
  const dir = scriptcScratchDir(output);
  if (!sameIdentity(dirname(output), ownership.parent) || !sameIdentity(dir, ownership.scratch)) return;
  const chain = dirChain(dir, appDir);
  const above: DirChain = { root: chain.root, segments: chain.segments.slice(0, -1) };
  if (linkedComponent(above) !== null) return;
  const existing = lstatIfPresent(dir);
  if (existing === undefined) return;
  if (existing.isDirectory()) rmSync(dir, { recursive: true, force: true });
  else unlinkSync(dir);
}

/** Creates this output's scratch directory after clearing a stale one, one name at a time from the
 *  checked output directory, so a link planted at its name is refused instead of followed, and
 *  returns it with the identity recorded just after it was made, so publication can tell it is
 *  still the same directory. */
function prepareScratchDir(output: string, appDir: string): { dir: string; identity: DirIdentity | null } {
  removeStaleScratch(output, appDir);
  const dir = scriptcScratchDir(output);
  const chain = dirChain(dir, appDir);
  makeRealDir({ root: chain.root, segments: chain.segments.slice(0, -1) }, output);
  const existing = lstatIfPresent(dir);
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) die(`refusing to build into ${output}: ${dir} is a symbolic link`);
    die(`refusing to build into ${output}: scratch directory ${dir} already exists`);
  }
  mkdirSync(dir);
  return { dir, identity: identityOf(dir) };
}

/** Moves a file over `to`. A symbolic link or directory already at the destination is refused:
 *  the build replaces only a regular file it wrote, never a directory it cannot prove it made. */
function replaceFile(from: string, to: string): void {
  const existing = lstatIfPresent(to);
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) die(`refusing to replace ${relative(process.cwd(), to)}: it is a symbolic link`);
    if (!existing.isFile()) die(`refusing to replace ${relative(process.cwd(), to)}: it is not a regular file`);
  }
  try {
    renameSync(from, to);
  } catch {
    // A Windows rename does not replace an existing file; remove the file (never recursive).
    rmSync(to, { force: true });
    renameSync(from, to);
  }
}

/** Publishes a build's debug-symbol bundle. An existing bundle is replaced only when it carries
 *  this output's marker (a bundle this build wrote earlier); anything else is refused rather than
 *  deleted. */
function publishDebugSymbols(from: string, to: string, output: string): void {
  const existing = lstatIfPresent(to);
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) die(`refusing to replace ${relative(process.cwd(), to)}: it is a symbolic link`);
    if (!existing.isDirectory()) die(`refusing to replace ${relative(process.cwd(), to)}: it is not a directory`);
    let owner: string | null = null;
    try {
      owner = readFileSync(join(to, DSYM_OWNER), "utf8");
    } catch {
      // No marker: not a bundle this build made.
    }
    if (owner !== output) die(`refusing to replace ${relative(process.cwd(), to)}: it is a directory this build did not create`);
    rmSync(to, { recursive: true, force: true });
  }
  renameSync(from, to);
  writeFileSync(join(to, DSYM_OWNER), output);
}

/** Removes this output's own debug-symbol bundle from an earlier build, if one is there. A link
 *  or a directory without this output's marker is left alone. */
function removeOwnedDebugSymbols(output: string): void {
  const to = `${output}.dSYM`;
  const existing = lstatIfPresent(to);
  if (existing === undefined || existing.isSymbolicLink() || !existing.isDirectory()) return;
  let owner: string | null = null;
  try {
    owner = readFileSync(join(to, DSYM_OWNER), "utf8");
  } catch {
    return;
  }
  if (owner === output) rmSync(to, { recursive: true, force: true });
}

/** Publishes a finished build from its private scratch directory: the executable takes the
 *  requested path, a debug-symbol bundle takes the executable's name, and the runtime data files
 *  go to a holding directory the caller installs once the bundle exists. Nothing else in the
 *  directory is published; the scratch is removed. */
function installStagedBuild(staged: string, output: string, appDir: string, ownership: ScratchOwnership): string | null {
  const dir = dirname(staged);
  // The staging directory the compiler wrote into must still be the one this build made: the
  // files published below are read from it, and a replaced directory's files are not this build's.
  // `lstat` is used, so a link that resolves to the recorded directory is refused too.
  if (!sameIdentity(dir, ownership.scratch)) die(`can't write ${relative(process.cwd(), output)}: its staging directory changed while the build ran`);
  const name = basename(staged);
  replaceFile(staged, output);
  let publishedSymbols = false;
  // Runtime data (ICU's icudt78l.dat) waits here until the bundle's resources exist.
  let held: string | null = null;
  for (const entry of readdirSync(dir)) {
    // Only the executable, its debug symbols and the runtime's data files are published; an
    // interrupted or older compiler's IR stays in the scratch and is removed with it.
    if (entry.startsWith(".scriptc-") || entry.endsWith(".ll")) continue;
    const from = join(dir, entry);
    if (entry === `${name}.dSYM`) {
      publishDebugSymbols(from, `${output}.dSYM`, output);
      publishedSymbols = true;
      continue;
    }
    if (held === null) held = mkdtempSync(join(tmpdir(), "native-data-"));
    copyFileSync(from, join(held, entry));
    rmSync(from, { force: true });
  }
  // A release build has no symbols; do not leave an earlier dev build's bundle behind.
  if (!publishedSymbols) removeOwnedDebugSymbols(output);
  // The scratch goes the same way it would in the caller's `finally`: only while both recorded
  // identities still name this build's own directories.
  removeOwnedScratch(output, appDir, ownership);
  return held;
}

/** Installs the runtime's data files (ICU's icudt78l.dat) where the runtime reads them. On
 *  Linux and Windows that is beside the executable. A macOS bundle may hold only its executable
 *  in Contents/MacOS — codesign refuses a bundle with a data file there ("In subcomponent") — so
 *  there the file is a resource in Contents/Resources and a relative symbolic link beside the
 *  executable keeps the path the runtime opens. */
function installRuntimeData(held: string, paths: OutputPaths): void {
  const root = paths.bundle ?? dirname(paths.executable);
  for (const name of readdirSync(held)) {
    const from = join(held, name);
    if (paths.bundle === null) {
      installRuntimeDataFile(from, join(dirname(paths.executable), name), root);
      continue;
    }
    const to = join(paths.resources, name);
    installRuntimeDataFile(from, to, root);
    const link = join(dirname(paths.executable), name);
    const existing = lstatIfPresent(link);
    if (existing !== undefined && existing.isSymbolicLink()) continue;
    if (existing !== undefined) rmSync(link, { force: true });
    symlinkSync(relative(dirname(paths.executable), to), link);
  }
}

/**
 * The runtime data files a bundle cleanup keeps: the names the compiler's own runtime pack
 * installs, and only in a bundle that holds them. A macOS bundle keeps ICU's data in
 * Contents/Resources; on Linux and Windows the data sits beside the executable, so nothing in
 * the resources directory is runtime data and nothing there is kept. A name is kept only while
 * it is a regular file: a directory or a symbolic link a project planted must never survive the
 * clean, whatever a build record says.
 */
function preservedRuntimeData(paths: OutputPaths): string[] {
  if (paths.bundle === null || paths.resources === "") return [];
  const keep: string[] = [];
  for (const name of runtimeDataFileNames()) {
    const held = lstatIfPresent(join(paths.resources, name));
    if (held !== undefined && held.isFile() && !held.isSymbolicLink()) keep.push(name);
  }
  return keep;
}

/** The (device, inode) identity of a directory a build checked, so a later step can tell whether
 *  the directory it would publish or clean through is still the one that was checked: two real
 *  directories can carry one name, and a path check alone cannot tell them apart. */
export interface DirIdentity {
  dev: number;
  ino: number;
}

/** The identities one build invocation recorded for the two directories it publishes or removes
 *  through: the output's directory, and the scratch directory it made. They live on the invocation
 *  rather than in a module-level map, so a check can only compare a directory against what this
 *  build itself observed. An overlapping emit for the same path therefore cannot lend a check
 *  another invocation's expectations, which may name a directory it never checked. */
interface ScratchOwnership {
  /** The output's directory, as recorded when this build made or checked it. */
  parent: DirIdentity | null;
  /** The scratch directory this build made, as recorded just after it did. */
  scratch: DirIdentity | null;
}

/** The identity of the directory at `path`, or null when the name is not a real directory (a
 *  symbolic link included) or the filesystem reports no inode number to compare. `lstat` is used
 *  so a link that resolves to the recorded directory is still a different directory entry. */
function identityOf(path: string): DirIdentity | null {
  try {
    const held = lstatSync(path);
    if (held.isSymbolicLink() || !held.isDirectory() || (held.ino === 0 && held.dev === 0)) return null;
    return { dev: held.dev, ino: held.ino };
  } catch {
    return null;
  }
}

/** Whether the directory at `path` still carries `expected`, the identity this build recorded for
 *  it. A null identity means the build never observed a real directory there, so the check fails
 *  closed: every caller publishes or removes through a directory it recorded first. */
function sameIdentity(path: string, expected: DirIdentity | null): boolean {
  if (expected === null) return false;
  const now = identityOf(path);
  return now !== null && now.dev === expected.dev && now.ino === expected.ino;
}

/** Checks the published output paths again immediately before a step that publishes or removes
 *  through them. The compiler runs for a while, and the path strings a build holds can name other
 *  directories by the time it returns: a fresh path check catches a link planted on the way, and
 *  the recorded identity catches a real directory that took the checked one's place. Exported for
 *  the tests, which check that an identity belongs to the invocation that recorded it. */
export function revalidateOutput(paths: OutputPaths, output: string, appDir: string, parent: DirIdentity | null): void {
  assertSafeOutput(paths, output, appDir);
  const dir = dirname(output);
  if (!sameIdentity(dir, parent)) die(`can't write ${relative(process.cwd(), output)}: its directory changed while the build ran`);
}

/** Creates the output's directory and checks that it is a real directory, not a symbolic link: a
 *  link anywhere above it could name a directory outside the project, and every later write (the
 *  scratch, the executable, the bundle) would follow it. The directory is made one name at a time
 *  from the trusted root, so `mkdir -p` never creates the rest through a link. The directory's
 *  identity is returned as the parent half of the pair this invocation checks its later publishes
 *  and cleanups against; the tests check that the pair belongs to the invocation that recorded it. */
export function ensureOutputDir(appDir: string, output: string): DirIdentity | null {
  makeRealDir(dirChain(dirname(output), appDir), output);
  // A reused executable never runs scriptc again, so the cleanup has to happen here too: a
  // scratch directory an earlier build was killed inside would otherwise stay in the bundle. It
  // is keyed by this output, so another output's build is untouched, and it is removed as stale
  // (nothing has been recorded for this build's own scratch yet).
  removeStaleScratch(output, appDir);
  return identityOf(dirname(output));
}

/** The page's compiled statistics, as the summary line prints them. */
function summaryOf(app: CompiledApp): string {
  const s = app.stats;
  return `${s.elements} nodes, ${s.rules} rules (${s.conditionalRules} conditional, ${s.rulesDropped} dead removed` +
    (s.dynamicSelectors > 0 ? `, ${s.dynamicSelectors} runtime selectors` : "") +
    (s.staticChains + s.runtimeChains > 0 ? `, combinators: ${s.staticChains} resolved at build time, ${s.runtimeChains} at runtime` : "") + ")";
}

/** Writes what a build printed, and the line that summarises it. `scriptc` is the time it took in
 *  milliseconds, "cached" when an executable an earlier build stored was reused, or "skipped" when
 *  the program was unchanged and only the page's data needed writing. */
function report(output: string, bytes: number, summary: string, nativeMs: number, scriptc: number | string,
  assets?: BundleCopy): void {
  const time = typeof scriptc === "number" ? `${(scriptc / 1000).toFixed(1)}s` : scriptc;
  const copied = assets === undefined || assets.count === 0 ? ""
    : `, ${assets.count} asset${assets.count === 1 ? "" : "s"} (${(assets.bytes / 1024).toFixed(0)} KB)`;
  console.error(
    `native: ${relative(process.cwd(), output)} (${(bytes / 1024 / 1024).toFixed(1)} MB) — ${summary}; ` +
      `native ${nativeMs.toFixed(0)}ms, scriptc ${time}${copied}`,
  );
}

/** The libraries ANGLE comes as: EGL, the ES implementation, and the shader compiler under it. */
const ANGLE_LIBRARIES = ["libEGL.dll", "libGLESv2.dll", "d3dcompiler_47.dll"];

/** The optional package that carries ANGLE for the Windows host. Its `os` and `cpu` fields keep it
 *  to win32-x64, so npm installs it beside the CLI exactly on the machines a Windows build runs on,
 *  and a build asks for it nowhere else. */
const ANGLE_PACKAGE = join("@native-sdk", "angle-win32-x64");

/** Where the ANGLE build this app's WebGL 2 uses is: NATIVE_ANGLE_DIR when it is set, so a build
 *  can use another ANGLE build (a cross-build from Linux or macOS has to, since the package is not
 *  installed there), and otherwise the @native-sdk/angle-win32-x64 package installed beside the
 *  CLI. Null when neither is there. */
function angleDirectory(): string | null {
  const chosen = process.env.NATIVE_ANGLE_DIR;
  if (chosen !== undefined && chosen !== "") return chosen;
  return installedPackage(ROOT, ANGLE_PACKAGE);
}

/** Copies ANGLE's libraries into a Windows app's resources. The host loads them from there first,
 *  so the app carries WebGL 2 with it and needs no ANGLE on the machine it runs on; without them a
 *  page that asks for WebGL 2 gets the same null a browser without WebGL gives. */
function installAngleLibraries(resources: string): void {
  const dir = angleDirectory();
  if (dir === null) return;
  for (const name of ANGLE_LIBRARIES) {
    const source = join(dir, name);
    if (!existsSync(source)) continue;
    const to = join(resources, name);
    // A link planted at the library's name is unlinked, so the copy is a file of the bundle's.
    if (lstatIfPresent(to)?.isSymbolicLink() === true) rmSync(to, { force: true });
    copyFileSync(source, to);
  }
}

/** The iconset entries an .icns holds: the pixel size and the name iconutil expects. */
const ICNS_ENTRIES: readonly (readonly [number, string])[] = [
  [16, "icon_16x16.png"], [32, "icon_16x16@2x.png"],
  [32, "icon_32x32.png"], [64, "icon_32x32@2x.png"],
  [128, "icon_128x128.png"], [256, "icon_128x128@2x.png"],
  [256, "icon_256x256.png"], [512, "icon_256x256@2x.png"],
  [512, "icon_512x512.png"], [1024, "icon_512x512@2x.png"],
];

/** Builds an .icns from a PNG with the system's sips and iconutil; false when either is
 *  missing or the image can't be read. */
function writeIcns(png: string, out: string): boolean {
  const dir = mkdtempSync(join(tmpdir(), "native-icon-"));
  try {
    const iconset = join(dir, "AppIcon.iconset");
    mkdirSync(iconset);
    for (const [size, name] of ICNS_ENTRIES) {
      const r = spawnSync("sips", ["-z", String(size), String(size), png, "--out", join(iconset, name)], { encoding: "utf8" });
      if (r.status !== 0) return false;
    }
    return spawnSync("iconutil", ["-c", "icns", iconset, "-o", out], { encoding: "utf8" }).status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes the app facts and the icon a bundle carries. Returns the icon's name for the Info.plist
 *  (without its extension) when the bundle has one. */
function writeAppMetadata(resources: string, info: AppInfo): string | null {
  const dir = join(resources, PAGE_TABLES_DIR);
  // Made from the resources directory one name at a time: a link at it would put the app's facts
  // and icon outside the bundle.
  makeRealDir(dirChain(dir, resources), dir);
  refuseSymlink(join(dir, "app.json"), "the app bundle's app.json");
  writeFileSync(join(dir, "app.json"), JSON.stringify(bundledInfo(info), null, 2) + "\n");
  if (info.icon === null) return null;
  const png = join(dir, "icon.png");
  refuseSymlink(png, "the app bundle's icon");
  copyFileSync(info.icon.source, png);
  if (!MACOS) return null;
  refuseSymlink(join(resources, "AppIcon.icns"), "the app bundle's AppIcon.icns");
  return writeIcns(png, join(resources, "AppIcon.icns")) ? "AppIcon" : null;
}

/** Removes the files an earlier build put in the bundle's resources, keeping the runtime's data
 *  files: on macOS such a file is a resource in Contents/Resources, and a page-only build does
 *  not run the compiler to install it again. A link whose file is gone is removed with it. */
function removeBundleFiles(paths: OutputPaths): void {
  clearBundleDir(paths.resources, preservedRuntimeData(paths),
    paths.bundle ?? dirname(paths.executable));
  // A link beside the executable that pointed at a data file in the bundle is removed with it.
  removeStaleRuntimeLinks(dirname(paths.executable), paths.resources);
}

/** Puts the app's own files in place: the bundle beside the executable, the macOS wrapper
 *  that makes it a Finder app, and the requested path as a way to run it. A bundled build also
 *  writes the app's identity and icon. Exported for the packaging tests, which call it directly. */
export function installBundle(paths: OutputPaths, output: string, title: string, files: readonly BundleFile[],
  info: AppInfo | null, appDir: string): BundleCopy {
  // Every build path installs files here, including a page-only edit that skipped scriptc. Refuse
  // a symlinked bundle/output path before writing through it. Publishing never sweeps a scratch
  // directory: a caller that can still see an earlier build's scratch (the pre-compile, cache and
  // page-only paths) removes it explicitly before reaching here, and a fresh build's own cleanup
  // has already run under its identity check. Sweeping again here would delete a directory that
  // check deliberately left alone, which is not necessarily stale.
  assertSafeOutput(paths, output, appDir);
  if (paths.resources === "") return { count: 0, bytes: 0 };
  // The resources directory, and a macOS bundle's Contents with it, is made from the app
  // directory one name at a time: a link planted at one of those names would carry the app's
  // files, and its runtime data, outside the bundle.
  if (files.length > 0 || paths.bundle !== null || info !== null || buildingWindows()) makeRealDir(dirChain(paths.resources, appDir), output);
  let copy: BundleCopy = { count: 0, bytes: 0 };
  if (files.length > 0) {
    copy = copyBundle(files, paths.resources, preservedRuntimeData(paths),
      paths.bundle ?? dirname(paths.executable));
  }
  else {
    // An app bundle always has a Resources directory; one whose app has no files leaves it
    // empty, and an earlier build's files don't stay. A Linux build with nothing to bundle has
    // no resources directory at all, unless a release build writes its app facts there.
    removeBundleFiles(paths);
  }
  const icon = info === null ? null : writeAppMetadata(paths.resources, info);
  if (buildingWindows()) installAngleLibraries(paths.resources);
  if (paths.bundle !== null) {
    writeInfoPlist(paths.bundle, basename(output), title, info, icon);
    // The requested path keeps working as a way to run the app (a hard link to the same
    // binary, so no second copy), and the host finds the .app's Resources from it.
    if (paths.alias !== paths.bundle) {
      if (existsSync(paths.alias) && statSync(paths.alias).isDirectory()) {
        die(`can't write ${relative(process.cwd(), paths.alias)}: it is a directory, and the app bundle is ${relative(process.cwd(), paths.bundle)}`);
      }
      rmSync(paths.alias, { force: true });
      try {
        linkSync(output, paths.alias);
      } catch {
        // A filesystem without hard links (or a different one) takes a copy instead.
        copyFileSync(output, paths.alias);
      }
    }
  }
  return copy;
}

/** Replaces the linker's ad-hoc signature on a plain macOS build with one codesign writes.
 *  The compiler's linker hashes 4 KiB pages on every target; an arm64 Mac's pages are 16 KiB,
 *  so the signature it leaves carries four times the hashes the loader checks (about 380 KB on
 *  a 68 MB app). codesign uses the platform's page size. A release build is signed again, with
 *  the hardened runtime, after its resources are in place. */
function signPlainMacBuild(paths: OutputPaths): void {
  // codesign reads the bundle an executable path sits in, and a data file the compiler installs
  // into Contents/MacOS (ICU's icudt78l.dat) is not a code item there, so signing in place fails
  // with "In subcomponent". Sign a copy outside the bundle and write the signed bytes back over
  // the executable; the file keeps its inode, so the output path's hard link is still the same one.
  const dir = mkdtempSync(join(tmpdir(), "native-sign-"));
  const staged = join(dir, basename(paths.executable));
  try {
    copyFileSync(paths.executable, staged);
    const sign = spawnSync("codesign", ["--force", "--sign", "-", staged], { encoding: "utf8" });
    if (sign.status !== 0) {
      const why = (sign.stderr ?? "").trim().split("\n")[0];
      console.error(`native: could not re-sign ${basename(paths.executable)}${why === "" ? "" : ` (${why})`}`);
      return;
    }
    copyFileSync(staged, paths.executable);
    // A copy that had to replace the file rather than write through it would leave the output
    // path's hard link on the unsigned inode; point it at the signed file again.
    if (paths.alias !== paths.bundle) {
      const signed = statSync(paths.executable);
      const alias = existsSync(paths.alias) ? statSync(paths.alias) : null;
      if (alias === null || alias.ino !== signed.ino || alias.dev !== signed.dev) {
        rmSync(paths.alias, { force: true });
        try {
          linkSync(paths.executable, paths.alias);
        } catch {
          copyFileSync(paths.executable, paths.alias);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Signs a build's .app on macOS: a plain build gets the compact signature above, a release
 *  build is signed and packaged by packageMacApp. A dev build and a build on another platform
 *  have nothing to do here. */
function packageRelease(paths: OutputPaths, info: AppInfo | null, release: boolean): void {
  if (!MACOS || paths.bundle === null) return;
  if (!release) {
    signPlainMacBuild(paths);
    return;
  }
  if (info === null) return;
  packageMacApp({ bundle: paths.bundle, executable: paths.executable, alias: paths.alias }, info);
}

/** Reuses a stored build: copies its executable and tables into place, writes its bundle,
 *  prints what the build printed, and reports it as a hit. */
function reuseBuild(cache: BuildCache, entry: CacheEntry, paths: OutputPaths, dev: boolean,
  appDir: string, app: CompiledApp | null, t0: number, printDiagnostics: boolean,
  files: readonly BundleFile[], title: string, info: AppInfo | null = null, release: boolean = false): BuildResult {
  const output = paths.executable;
  const parent = ensureOutputDir(appDir, output);
  // The cached executable and its tables are published through the output paths: check them once
  // more immediately before the restore writes through them.
  revalidateOutput(paths, output, appDir, parent);
  cache.restore(entry, output, dev ? devDataPath(appDir) : null, appDir);
  writeManifest(appDir, entry.files);
  const assets = installBundle(paths, output, title, files, info, appDir);
  // The entry carries the runtime's data files too: an Intl program answered from the cache has
  // to put them back where its runtime reads them, which this build never ran the compiler for.
  const restoredData = cache.restoreData(entry);
  if (restoredData !== null) {
    try {
      installRuntimeData(restoredData, paths);
    } finally {
      rmSync(restoredData, { recursive: true, force: true });
    }
  }
  // The entry keeps the page tables a release build reads; writing them into the bundle a build
  // has just made is all a markup edit needs, and this build didn't even parse the page.
  let pageTags: string[] = [];
  if (!dev && paths.resources !== "") {
    cache.restorePage(entry, pageDataPath(paths.resources), paths.bundle ?? dirname(paths.executable));
    pageTags = readPageTags(pageDataPath(paths.resources));
    packageRelease(paths, info, release);
    if (entry.program !== "") {
      const built = statSync(output);
      writeBuildRecord(appDir, output, { program: entry.program, size: built.size, mtimeMs: built.mtimeMs });
    }
  }
  // A cache hit writes the build's element-set fact too, a dev one included: the entry carries
  // it. An entry stored before the fact existed has no sources this build can vouch for
  // (`.native/src` may be another program's), so it writes no tags as incomplete — that only
  // costs the runtime's full interface set, never a missing one.
  {
    const set = entry.elementSet ?? { tags: pageTags, complete: false };
    writeElementSet(join(appDir, ".native"), set);
    if (process.env["NATIVE_ELEMENT_SET"] === "1") {
      console.error(`native: element set ${set.tags.length} tags ` +
        `(${set.complete ? "complete" : "incomplete"}): ${set.tags.join(" ")}`);
    }
  }
  if (printDiagnostics && entry.diagnostics !== "") process.stderr.write(entry.diagnostics);
  if (entry.stderr !== "") process.stderr.write(entry.stderr);
  const nativeMs = performance.now() - t0;
  report(paths.bundle ?? output, entry.bytes, entry.summary, nativeMs, "cached", assets);
  return { output, resources: paths.resources, assets, nativeMs, scriptcMs: 0, cached: true, app: app ?? undefined };
}

/** A page compiled for a build, with its diagnostics printed and any error fatal. */
export function openApp(input: string, bundled = false): AppBuild {
  const { htmlPath, appDir, app, diags, bundle, frontEndMs } = compileFrontEnd(input, bundled);
  const diagnostics = diags.list.length > 0 ? diags.format(color) : "";
  if (diagnostics !== "") console.error(diagnostics);
  if (diags.errorCount > 0) die(`${diags.errorCount} error(s)`);
  return { htmlPath, appDir, app, bundle, frontEndMs, diagnostics };
}


/** The end of a string literal that starts at `i`: the index after its closing quote. Throws on a
 *  literal that never closes, which makes the caller keep the whole text (fail closed). */
function stringLiteralEnd(text: string, i: number): number {
  const quote = text.charAt(i);
  let j = i + 1;
  while (j < text.length) {
    const ch = text.charAt(j);
    if (ch === "\\") { j += 2; continue; }
    if (ch === quote) return j + 1;
    if (ch === "\n" && quote !== "`") break;
    j++;
  }
  throw new Error("unterminated string");
}

/** The end of a template literal that starts at `i`, with `${…}` expressions and nested
 *  templates skipped. Throws when it never closes. */
function templateLiteralEnd(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length) {
    const ch = text.charAt(j);
    if (ch === "\\") { j += 2; continue; }
    if (ch === "`") return j + 1;
    if (ch === "$" && text.charAt(j + 1) === "{") { j = templateExpressionEnd(text, j + 2); continue; }
    j++;
  }
  throw new Error("unterminated template");
}

/** The index after the `}` that closes a template's `${` expression. */
function templateExpressionEnd(text: string, j: number): number {
  let depth = 1;
  while (j < text.length) {
    const ch = text.charAt(j);
    if (ch === "'" || ch === '"') { j = stringLiteralEnd(text, j); continue; }
    if (ch === "`") { j = templateLiteralEnd(text, j); continue; }
    if (ch === "/" && text.charAt(j + 1) === "/") { while (j < text.length && text.charAt(j) !== "\n") j++; continue; }
    if (ch === "/" && text.charAt(j + 1) === "*") {
      j += 2;
      while (j < text.length && !(text.charAt(j) === "*" && text.charAt(j + 1) === "/")) j++;
      if (j >= text.length) throw new Error("unterminated comment");
      j += 2;
      continue;
    }
    if (ch === "{") { depth++; j++; continue; }
    if (ch === "}") { depth--; j++; if (depth === 0) return j; continue; }
    j++;
  }
  throw new Error("unterminated template expression");
}

/** The end of a regular expression literal that starts at `i`, or null when the slashes are a
 *  division instead. Character classes are followed, so a `/` inside `[…]` doesn't close it. */
function regexLiteralEnd(text: string, i: number): number | null {
  let j = i + 1;
  let inClass = false;
  while (j < text.length) {
    const ch = text.charAt(j);
    if (ch === "\\") { j += 2; continue; }
    if (ch === "\n") return null;
    if (ch === "[") { inClass = true; j++; continue; }
    if (ch === "]") { inClass = false; j++; continue; }
    if (ch === "/" && !inClass) {
      j++;
      while (j < text.length && /[a-z]/i.test(text.charAt(j))) j++;
      return j;
    }
    j++;
  }
  return null;
}

/** Keywords after which an expression — and so a regular expression literal — may start. */
const EXPRESSION_KEYWORDS = new Set(["await", "case", "delete", "do", "else", "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield"]);

/** The text without its comments: a small tokenizer, not a regex. String, template and regular
 *  expression literals are copied whole, so a `//` inside one is not a comment (a URL in a string,
 *  `/[//]/`, a `https://` template). When the text can't be tokenized — an unterminated literal or
 *  block comment — the original text is returned, so the scan sees more rather than less: it fails
 *  closed. */
function withoutComments(text: string): string {
  let out = "";
  let i = 0;
  let expectExpression = true;
  const braces: boolean[] = [];
  try {
    while (i < text.length) {
      const ch = text.charAt(i);
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { out += ch; i++; continue; }
      if (ch === "/" && text.charAt(i + 1) === "/") { while (i < text.length && text.charAt(i) !== "\n") i++; continue; }
      if (ch === "/" && text.charAt(i + 1) === "*") {
        i += 2;
        while (i < text.length && !(text.charAt(i) === "*" && text.charAt(i + 1) === "/")) i++;
        if (i >= text.length) throw new Error("unterminated comment");
        i += 2;
        continue;
      }
      // A regex literal where an expression may start; `</` (a JSX closing tag) is not one.
      if (ch === "/" && expectExpression && text.charAt(i - 1) !== "<") {
        const end = regexLiteralEnd(text, i);
        if (end !== null) { out += text.slice(i, end); i = end; expectExpression = false; continue; }
      }
      if (ch === "'" || ch === '"') {
        const end = stringLiteralEnd(text, i);
        out += text.slice(i, end);
        i = end;
        expectExpression = false;
        continue;
      }
      if (ch === "`") {
        const end = templateLiteralEnd(text, i);
        out += text.slice(i, end);
        i = end;
        expectExpression = false;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i)) as RegExpExecArray;
        out += word[0];
        i += word[0].length;
        expectExpression = EXPRESSION_KEYWORDS.has(word[0]);
        continue;
      }
      if (/[0-9]/.test(ch)) {
        const number = /^[0-9][\w.]*/.exec(text.slice(i)) as RegExpExecArray;
        out += number[0];
        i += number[0].length;
        expectExpression = false;
        continue;
      }
      if (ch === "{") { braces.push(!expectExpression); out += ch; i++; expectExpression = true; continue; }
      if (ch === "}") {
        const block = braces.length === 0 ? true : braces.pop() === true;
        out += ch;
        i++;
        expectExpression = block;
        continue;
      }
      if (ch === ")" || ch === "]" || ch === ".") { out += ch; i++; expectExpression = false; continue; }
      if ((ch === "+" || ch === "-") && text.charAt(i + 1) === ch) {
        out += ch + ch;
        i += 2;
        expectExpression = false;
        continue;
      }
      out += ch;
      i++;
      expectExpression = true;
    }
  } catch (e) {
    return text;
  }
  return out;
}

/** The scripts of the build: the app's copies, a package's copies, the page's classic bundle, its
 *  inline scripts and its generated handler file. All of them run and can reach a global, so all
 *  of them are scanned; declarations are skipped (they describe no runtime access). The text is
 *  raw here: computed reads are looked for in the code as written, comments included, so a
 *  tokenizer mistake can only add links, never hide one. */
function programTexts(srcDir: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(srcDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(srcDir, entry.name);
    if (entry.isDirectory()) {
      programTexts(path, out);
      continue;
    }
    if (/\.d\.[cm]?ts$/.test(entry.name) || entry.name === "package.json") continue;
    if (!/\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)) continue;
    try {
      out.push(readFileSync(path, "utf8"));
    } catch {
      // A file that vanished contributes nothing.
    }
  }
  return out;
}

const GLOBAL_OBJECTS = ["window", "globalThis", "self", "document"] as const;

/** A character a JavaScript identifier can hold. */
function isWordChar(ch: string): boolean {
  return /[\w$]/.test(ch);
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && (text.charAt(i) === " " || text.charAt(i) === "\t" || text.charAt(i) === "\n" || text.charAt(i) === "\r")) i++;
  return i;
}

/** Whether `text` at `i` starts `word` as its own token. */
function atWord(text: string, i: number, word: string): boolean {
  if (!text.startsWith(word, i)) return false;
  if (i > 0 && isWordChar(text.charAt(i - 1))) return false;
  return !isWordChar(text.charAt(i + word.length));
}

/** Where a type expression starting at `i` ends: the first delimiter at bracket depth 0. */
function skipType(text: string, i: number): number {
  let angle = 0, square = 0, paren = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === "<") angle++;
    else if (ch === ">" && angle > 0) angle--;
    else if (ch === "[") square++;
    else if (ch === "]") { if (square === 0) return i; square--; }
    else if (ch === "(") paren++;
    else if (ch === ")") { if (paren === 0) return i; paren--; }
    else if (angle === 0 && square === 0 && paren === 0 && "?,;:=\n{}".indexOf(ch) >= 0) return i;
    i++;
  }
  return i;
}

/** After an expression atom ends at `i`: the next significant character, with trailing type
 *  assertions (`as T`, `satisfies T`) and parentheses skipped. This is how an alias, a cast and
 *  parentheses are followed to whatever they were applied to. */
function skipCasts(text: string, i: number): number {
  for (;;) {
    i = skipSpace(text, i);
    if (text.charAt(i) === ")") { i++; continue; }
    if (atWord(text, i, "as")) { i = skipType(text, skipSpace(text, i + 2)); continue; }
    if (atWord(text, i, "satisfies")) { i = skipType(text, skipSpace(text, i + 9)); continue; }
    return i;
  }
}

/** Where the expression that starts at `i` ends: `;`, a newline or a comma at depth 0. */
function expressionEnd(text: string, i: number): number {
  let paren = 0, square = 0, brace = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === "(") paren++;
    else if (ch === ")") { if (paren === 0) return i; paren--; }
    else if (ch === "[") square++;
    else if (ch === "]") { if (square === 0) return i; square--; }
    else if (ch === "{") brace++;
    else if (ch === "}") { if (brace === 0) return i; brace--; }
    else if (paren === 0 && square === 0 && brace === 0 && (ch === ";" || ch === "\n" || ch === "\r" || ch === ",")) return i;
    i++;
  }
  return i;
}

/** True when the text reads `name` as a computed property — `name[`, `name?.[` — with casts and
 *  parentheses allowed around the name. */
function readsComputed(text: string, name: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(name, from);
    if (at < 0) return false;
    from = at + name.length;
    if (at > 0 && isWordChar(text.charAt(at - 1))) continue;
    if (isWordChar(text.charAt(at + name.length))) continue;
    let i = skipCasts(text, at + name.length);
    if (text.charAt(i) === "?" && text.charAt(i + 1) === ".") i = skipSpace(text, i + 2);
    if (text.charAt(i) === "[") return true;
  }
}

/** True when the initializer that starts at `i` can hold a global object: the object itself
 *  through parentheses and casts, an alias, or — fail-closed — a bare use of one anywhere in the
 *  expression (`cond ? window : other`, `maybe(window)`). A property read (`window.location`) is
 *  a value of some other type, so it isn't followed. */
function initializerHoldsGlobal(text: string, i: number, names: Set<string>): boolean {
  let j = skipSpace(text, i);
  while (text.charAt(j) === "(") j = skipSpace(text, j + 1);
  const head = /^[A-Za-z_$][\w$]*/.exec(text.slice(j));
  if (head !== null && names.has(head[0])) {
    const after = skipCasts(text, j + head[0].length);
    const ch = text.charAt(after);
    if (ch === "" || ch === ";" || ch === "," || ch === "\n" || ch === "\r" || ch === ")" || ch === "}") return true;
  }
  const end = expressionEnd(text, i);
  const expression = text.slice(i, end);
  for (const global of GLOBAL_OBJECTS) {
    const re = new RegExp(`(?<![.\\w$])${global}(?![\\w$])`, "g");
    let hit = re.exec(expression);
    while (hit !== null) {
      const after = skipSpace(expression, hit.index + global.length);
      const ch = expression.charAt(after);
      // A bare use of the global object: not `window.location` or `window[...]`.
      if (ch !== "." && ch !== "[") return true;
      hit = re.exec(expression);
    }
  }
  return false;
}

/** Every identifier that can hold a global object: one assigned the object itself through
 *  parentheses and casts, an alias of an alias, or — fail-closed — an identifier whose
 *  initializer uses a global object in a way the scan can't resolve. */
function globalAliasNames(texts: readonly string[]): string[] {
  const names = new Set<string>(GLOBAL_OBJECTS);
  let grew = true;
  while (grew) {
    grew = false;
    for (const text of texts) {
      const declaration = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*/g;
      for (const match of text.matchAll(declaration)) {
        if (names.has(match[1])) continue;
        if (initializerHoldsGlobal(text, match.index + match[0].length, names)) {
          names.add(match[1]);
          grew = true;
        }
      }
      // A bare assignment (`root = window`) can put the object in a variable too.
      const assignment = /(?<![.\w$:<>])([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g;
      for (const match of text.matchAll(assignment)) {
        if (names.has(match[1])) continue;
        if (initializerHoldsGlobal(text, match.index + match[0].length, names)) {
          names.add(match[1]);
          grew = true;
        }
      }
    }
  }
  return [...names].filter((name) => !(GLOBAL_OBJECTS as readonly string[]).includes(name));
}

/** A token of the escape scan. Comments are dropped; string, template and regular expression
 *  literals stay whole, so a `//` inside one is not a comment. */
type EscapeToken = { kind: "id" | "number" | "string" | "template" | "regex" | "punct"; text: string; start: number; end: number };

/** Where code starts again after JSX text: the next tag or `{` expression. -1 when there is
 *  none, which means the quote was not JSX text. */
function jsxBoundary(text: string, i: number): number {
  for (let j = i; j < text.length; j++) {
    if (text.charAt(j) === "<" || text.charAt(j) === "{") return j;
  }
  return -1;
}

/** Punctuators the escape scan tells apart, longest first. */
const ESCAPE_PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "&&=", "||=", "??=", "<<=", ">>=", ">>>",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "++", "--", "**", "+=", "-=",
  "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "?.",
];

/** The text as tokens for the escape scan, or null when it can't be tokenized (an unterminated
 *  literal or comment), in which case the caller links: it fails closed. */
function scanTokens(text: string): EscapeToken[] | null {
  const tokens: EscapeToken[] = [];
  const braces: boolean[] = [];
  let expectExpression = true;
  let i = 0;
  try {
    while (i < text.length) {
      const ch = text.charAt(i);
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue; }
      if (ch === "/" && text.charAt(i + 1) === "/") { while (i < text.length && text.charAt(i) !== "\n") i++; continue; }
      if (ch === "/" && text.charAt(i + 1) === "*") {
        i += 2;
        while (i < text.length && !(text.charAt(i) === "*" && text.charAt(i + 1) === "/")) i++;
        if (i >= text.length) return null;
        i += 2;
        continue;
      }
      // A regex literal where an expression may start; `</` (a JSX closing tag) is not one.
      if (ch === "/" && expectExpression && text.charAt(i - 1) !== "<") {
        const end = regexLiteralEnd(text, i);
        if (end !== null) { tokens.push({ kind: "regex", text: text.slice(i, end), start: i, end }); i = end; expectExpression = false; continue; }
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        let end = 0;
        try {
          end = ch === "`" ? templateLiteralEnd(text, i) : stringLiteralEnd(text, i);
        } catch {
          // JSX text can hold an apostrophe or a quote ("Don't", 'he said "hi"'), which isn't a
          // string. Skip to the next tag or `{` expression, where code starts again; when there
          // is none the text isn't a page with JSX text, so it fails closed.
          const next = jsxBoundary(text, i + 1);
          if (next < 0) return null;
          i = next;
          continue;
        }
        tokens.push({ kind: ch === "`" ? "template" : "string", text: text.slice(i, end), start: i, end });
        i = end;
        expectExpression = false;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i)) as RegExpExecArray;
        tokens.push({ kind: "id", text: word[0], start: i, end: i + word[0].length });
        i += word[0].length;
        expectExpression = EXPRESSION_KEYWORDS.has(word[0]);
        continue;
      }
      if (/[0-9]/.test(ch)) {
        const number = /^[0-9][\w.]*/.exec(text.slice(i)) as RegExpExecArray;
        tokens.push({ kind: "number", text: number[0], start: i, end: i + number[0].length });
        i += number[0].length;
        expectExpression = false;
        continue;
      }
      let punct = ch;
      for (const candidate of ESCAPE_PUNCTUATORS) {
        if (text.startsWith(candidate, i)) { punct = candidate; break; }
      }
      tokens.push({ kind: "punct", text: punct, start: i, end: i + punct.length });
      i += punct.length;
      if (punct === "{") { braces.push(!expectExpression); expectExpression = true; }
      else if (punct === "}") { expectExpression = braces.length === 0 ? true : braces.pop() === true; }
      else if (punct === ")" || punct === "]" || punct === "." || punct === "?." || punct === "++" || punct === "--") expectExpression = false;
      else expectExpression = true;
    }
  } catch (e) {
    return null;
  }
  return tokens;
}

/** Keywords that are followed by an expression rather than called: `if (…)` groups, `return x`
 *  isn't a call, and `new Foo(…)` is a call to Foo. */
const CALL_EXCLUDED_KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "with", "return", "throw", "typeof", "void", "delete",
  "await", "yield", "in", "of", "instanceof", "case", "do", "else", "var", "let", "const",
  "function", "class", "new",
]);

/** Callees that take a value only as itself: they never read the object's properties, so passing
 *  a global object to one of them doesn't let a computed access hide in it. */
const VALUE_ONLY_CALLEES = new Set([
  "String", "Boolean", "Number", "parseInt", "parseFloat", "isNaN", "isFinite",
  "Object.is", "Array.isArray",
]);

/** A `(` while the escape scan walks the code: whether it opens a call (and the callee's name),
 *  whether the current argument is an arrow function (whose body isn't a value passed to the
 *  callee), and the brace depth and enclosing call it was opened in. */
type EscapeFrame = { call: boolean; callee: string; arrow: boolean; braceDepth: number; owner: EscapeFrame | null; };

/** The innermost call that contains `frame`. */
function enclosingCall(frame: EscapeFrame | null): EscapeFrame | null {
  for (let f = frame; f !== null; f = f.owner) if (f.call) return f;
  return null;
}

/** True when a destructuring pattern with a computed key is initialized from a global object:
 *  `const { [key]: v } = root` can read any property, so the object escapes. Casts and
 *  parentheses around the global, and a type annotation after the pattern, are followed. */
function computedDestructureEscapes(tokens: readonly EscapeToken[], text: string, names: ReadonlySet<string>): boolean {
  const isPunct = (t: EscapeToken | undefined, p: string): boolean => t !== undefined && t.kind === "punct" && t.text === p;
  for (let i = 0; i < tokens.length; i++) {
    if (!isPunct(tokens[i], "}") && !isPunct(tokens[i], "]")) continue;
    // The opening bracket of the pattern.
    let depth = 0;
    let open = -1;
    for (let j = i; j >= 0; j--) {
      const t = tokens[j];
      if (t.kind !== "punct") continue;
      if (t.text === "}" || t.text === "]") depth++;
      else if (t.text === "{" || t.text === "[") { depth--; if (depth === 0) { open = j; break; } }
    }
    if (open < 0) continue;
    let computed = false;
    for (let j = open + 1; j < i; j++) if (isPunct(tokens[j], "[")) { computed = true; break; }
    if (!computed) continue;
    // `=`, or a type annotation then `=`.
    let k = i + 1;
    if (isPunct(tokens[k], ":")) {
      let angle = 0, braces = 0, squares = 0, parens = 0;
      for (k++; k < tokens.length; k++) {
        const t = tokens[k];
        if (t.kind !== "punct") continue;
        if (t.text === "<") angle++;
        else if (t.text === ">" && angle > 0) angle--;
        else if (t.text === "{") braces++;
        else if (t.text === "}") { if (braces === 0) break; braces--; }
        else if (t.text === "[") squares++;
        else if (t.text === "]") { if (squares === 0) break; squares--; }
        else if (t.text === "(") parens++;
        else if (t.text === ")") { if (parens === 0) break; parens--; }
        else if (angle === 0 && braces === 0 && squares === 0 && parens === 0 && t.text === "=") break;
      }
    }
    if (!isPunct(tokens[k], "=")) continue;
    // The initializer: a global object itself, through parentheses and casts.
    let m = k + 1;
    while (isPunct(tokens[m], "(")) m++;
    const source = tokens[m];
    if (source === undefined || source.kind !== "id" || !names.has(source.text)) continue;
    const after = skipCasts(text, source.end);
    const ch = text.charAt(after);
    if (ch === "." || ch === "[" || (ch === "?" && text.charAt(after + 1) === ".")) continue;
    return true;
  }
  return false;
}

/** True when a global object escapes to code the name scan can't follow: it is passed as a call
 *  argument (other than to a value-only callee), spread, iterated, returned, or destructured with
 *  a computed key. Any of those can read a computed property, so the caller links every network
 *  API. Text that can't be tokenized counts as an escape: it fails closed. */
function globalEscapes(text: string, names: readonly string[]): boolean {
  const tokens = scanTokens(text);
  if (tokens === null) return true;
  const globals = new Set<string>(names);
  if (computedDestructureEscapes(tokens, text, globals)) return true;
  const isPunct = (t: EscapeToken | undefined, p: string): boolean => t !== undefined && t.kind === "punct" && t.text === p;
  let braceDepth = 0;
  const frames: EscapeFrame[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct") {
      if (t.text === "{") braceDepth++;
      else if (t.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (t.text === "(") {
        const prev = tokens[i - 1];
        let call = false;
        let calleeAt = -1;
        if (prev !== undefined) {
          if (prev.kind === "id") {
            call = !CALL_EXCLUDED_KEYWORDS.has(prev.text);
            calleeAt = i - 1;
          } else if (isPunct(prev, ")") || isPunct(prev, "]") || isPunct(prev, "?.")) {
            call = true;
          } else if (isPunct(prev, ">") || isPunct(prev, "!")) {
            // A generic call (`f<T>(…)`) or a non-null assertion (`f!(…)`): the identifier
            // before the `<` (or the `!`) is the callee.
            let at = i - 2;
            if (isPunct(prev, ">")) {
              // Walk back over balanced angle brackets. A statement delimiter at the outer level
              // means there is no generic here (`a > (b)` is a comparison, not a call).
              let angle = 1;
              for (; at >= 0; at--) {
                if (isPunct(tokens[at], ">")) angle++;
                else if (isPunct(tokens[at], "<")) { angle--; if (angle === 0) { at--; break; } }
                else if (angle === 1 && (isPunct(tokens[at], ";") || isPunct(tokens[at], "{") || isPunct(tokens[at], "}") || isPunct(tokens[at], "="))) { at = -1; break; }
              }
            }
            const name = tokens[at];
            if (name !== undefined && name.kind === "id" && !CALL_EXCLUDED_KEYWORDS.has(name.text)) {
              call = true;
              calleeAt = at;
            }
          }
        }
        let callee = "";
        if (call && calleeAt >= 0) {
          const parts = [tokens[calleeAt].text];
          let j = calleeAt - 1;
          while (j >= 1 && (isPunct(tokens[j], ".") || isPunct(tokens[j], "?."))) {
            const name = tokens[j - 1];
            if (name === undefined || name.kind !== "id") break;
            parts.unshift(name.text);
            j -= 2;
          }
          callee = parts.join(".");
        }
        frames.push({ call, callee, arrow: false, braceDepth, owner: frames.length === 0 ? null : enclosingCall(frames[frames.length - 1]) });
      } else if (t.text === ")") frames.pop();
      else if (t.text === ",") { const top = frames[frames.length - 1]; if (top !== undefined) top.arrow = false; }
      else if (t.text === "=>") { const top = frames[frames.length - 1]; if (top !== undefined) top.arrow = true; }
      continue;
    }
    if (t.kind !== "id" || !globals.has(t.text)) continue;
    // A property name after `.` is not the global object.
    const prev = tokens[i - 1];
    if (isPunct(prev, ".") || isPunct(prev, "?.")) continue;
    // Spread, iteration, or a return: the object leaves this expression.
    let j = i - 1;
    while (j >= 0 && isPunct(tokens[j], "(")) j--;
    const before = tokens[j];
    if (before !== undefined && ((before.kind === "punct" && before.text === "...")
      || (before.kind === "id" && (before.text === "of" || before.text === "in" || before.text === "return" || before.text === "yield")))) return true;
    // A derived value is not the object itself.
    const after = skipCasts(text, t.end);
    const ch = text.charAt(after);
    if (ch === "." || ch === "[" || (ch === "?" && text.charAt(after + 1) === ".")) continue;
    // Passed as a call argument, unless the callee only takes the value as itself.
    const frame = enclosingCall(frames.length === 0 ? null : frames[frames.length - 1]);
    if (frame !== null && !frame.arrow && frame.braceDepth === braceDepth && !VALUE_ONLY_CALLEES.has(frame.callee)) return true;
  }
  return false;
}

/** Whether the program could reach a global in a way a name scan can't see: a computed property
 *  access on a global object — followed through aliases, casts and parentheses (`(root as
 *  any)[k]`, `(root)[k]`, `const root = (window as any)`) — a feature test with `in`, generated
 *  code (`eval`, `Function`), or the object escaping to code the scan can't follow (passed to a
 *  function, spread, iterated, returned, destructured with a computed key). A program it can't
 *  tell about links every network API, so code that works in Chrome — where the APIs are always
 *  present — never sees `undefined`. Exported for the test that builds one program of each shape. */
export function programReachesGlobalsDynamically(srcDir: string): boolean {
  const texts = programTexts(srcDir);
  const names = [...GLOBAL_OBJECTS, ...globalAliasNames(texts)];
  const escaped = names.map((name) => name.replace(/[$]/g, "\\$&")).join("|");
  const generated = /\b(?:eval|Function)\s*\(/;
  // A quoted name is the feature-detection form; the broad form (any identifier) is matched only
  // in comment-free text, so a comment's prose ("in document order") is not a test. A computed
  // read is looked for in the raw text: comment stripping can never hide one.
  const quotedInTest = new RegExp(`["'][^"'\\n]*["']\\s+in\\s+(?:${escaped})\\b`);
  const broadInTest = new RegExp(`\\bin\\s+(?:${escaped})\\b`);
  for (const text of texts) {
    if (generated.test(text) || quotedInTest.test(text) || broadInTest.test(withoutComments(text))) return true;
    for (const name of names) if (readsComputed(text, name)) return true;
    if (globalEscapes(text, names)) return true;
  }
  return false;
}

/** Whether a script creates an audio or video element, which loads its source through fetch (a
 *  bundled clip has no other reader) and so links the network APIs even when it names none. */
export function programCreatesMedia(srcDir: string): boolean {
  const createsPatterns = [
    // A literal tag: document.createElement("video"), React.createElement("video").
    /\.createElement(?:NS)?\s*\([^)]*?["'`](?:audio|video)["'`]/,
    // A tag in a variable or computed expression: fail closed, it may name a media element.
    /\.createElement(?:NS)?\s*\(\s*(?!["'`])/,
    // The JSX element itself, before the build's transform lowers it.
    /<(?:audio|video)(?=[\s/>])/,
    // A framework's own element call: jsx("video", …), h("audio", …), createElement("video", …).
    /\b(?:jsx|jsxs|jsxDEV|h|createElement)\s*\(\s*["'`](?:audio|video)["'`]/,
    // The page's audio constructor.
    /\bnew\s+Audio\s*\(/,
  ];
  for (const text of programTexts(srcDir)) {
    for (const creates of createsPatterns) if (creates.test(text)) return true;
  }
  return false;
}

/** What a scriptc run printed and how it ended. */
export interface ScriptcResult {
  status: number | null;
  /** The signal that ended the compiler, when one did; `status` is null in that case. */
  signal?: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Runs `command` with its output collected, handing each scriptc timing line to `onTiming` as it
 *  is written instead of collecting it: that is what lets the build follow its phases while the
 *  compiler works. A timing line is only taken out of the output when a reader takes it. */
function runStreaming(command: string, args: string[], options: SpawnOptions,
  onTiming?: (event: TimingEvent) => void): Promise<ScriptcResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, options);
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error: error as Error });
      return;
    }
    let stdout = "";
    let stderr = "";
    let partial = "";
    const take = (line: string): boolean => {
      const event = onTiming === undefined ? null : parseTimingLine(line);
      if (event === null) return false;
      onTiming!(event);
      return true;
    };
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = partial + chunk.toString("utf8");
      const lines = text.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) if (!take(line)) stderr += line + "\n";
    });
    let done = false;
    const settle = (status: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
      if (done) return;
      done = true;
      if (partial !== "" && !take(partial)) stderr += partial;
      resolve(error === undefined ? { status, signal, stdout, stderr } : { status, signal, stdout, stderr, error });
    };
    // A command that couldn't start reports `error` and then closes with no status.
    child.on("error", (error) => settle(null, null, error));
    child.on("close", (status, signal) => settle(status, signal));
  });
}

/**
 * Runs the scriptc command with `args`, as the build does: the compiler from findScriptc(), with
 * the batch shim a shell needs on Windows. `env` adds to the environment for this run. When
 * `onTiming` is given, scriptc's SCRIPTC_TIMING lines are passed to it rather than collected.
 */
export async function runScriptc(args: string[], env?: NodeJS.ProcessEnv,
  onTiming?: (event: TimingEvent) => void): Promise<ScriptcResult> {
  const scriptcPath = findScriptc();
  // The compiler's warnings for a large program (the whole SDK runtime) run past a megabyte. A
  // spawnSync had to be given a maxBuffer well above its 1 MB default to keep them; this reader
  // streams and keeps every line, so nothing is truncated at any size.
  const options: SpawnOptions = env === undefined
    ? { stdio: ["ignore", "pipe", "pipe"] }
    : { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } };
  if (isBatchShim(scriptcPath)) {
    // cmd strips the first and last quote of a /c line that starts with one, so the line carries a
    // wrapping pair of its own: without it the trailing arguments are cut off and the compiler
    // sees no command at all.
    const command = '"' + [batchQuote(scriptcPath), ...args.map(batchQuote)].join(" ") + '"';
    return runStreaming(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command],
                        { ...options, windowsVerbatimArguments: true }, onTiming);
  }
  return runStreaming(scriptcPath, args, options, onTiming);
}

/** Links scriptc's contract types into a build directory, so generated code resolves them from
 *  native's own install. Replaces a link left by an earlier native install or checkout
 *  (existsSync is false for a dangling link). `root` is the directory every path is checked
 *  against: the build directory itself, or the cache directory a dev host is built in. */
export function linkScriptcTypes(buildDir: string, root: string = buildDir): void {
  const typesLink = join(buildDir, "node_modules", "@scriptc", "types");
  // The directory chain is made real first, before the link is read: a link planted at
  // node_modules is replaced even when the types link it holds already names the SDK's own
  // install, so nothing under the build directory keeps pointing outside it.
  ensureBuildParent(root, typesLink);
  const typesTarget = installedPackage(ROOT, join("@scriptc", "types")) ?? join(ROOT, "node_modules", "@scriptc", "types");
  let current: string | null = null;
  try {
    current = readlinkSync(typesLink);
  } catch {
    current = null;
  }
  // A junction is the directory link Windows makes without Developer Mode or an administrator;
  // elsewhere a plain symbolic link is what a link is.
  const linkType: "dir" | "junction" = process.platform === "win32" ? "junction" : "dir";
  const sameTarget = current !== null && resolve(current) === resolve(typesTarget);
  if (!sameTarget) {
    // The name it takes is cleared of anything already there, a link included, without following
    // it.
    removeBuildPath(root, typesLink);
    symlinkSync(typesTarget, typesLink, linkType);
  }
}

/** Makes the directory `file` goes into under `root`, one component at a time, so nothing the
 *  build writes below it goes through a symbolic link. */
function ensureBuildParent(root: string, file: string): void {
  const rel = relative(resolve(root), resolve(dirname(file)));
  if (rel === "") return;
  ensureBuildSubdir(root, rel.split(sep).join("/"));
}

/** The boot module a dev build compiles: it mounts the page through the generated tables, which
 *  the runtime replaces from the dev data file as the dev command rebuilds them. The tables are
 *  one object literal, so the build can hand the same shape to the runtime as plain parsed data
 *  (see runtime/app/dev.ts). */
export function devBootSource(buildDir: string, absolute = false): string {
  const runtimeModule = (file: string): string =>
    absolute ? join(RUNTIME, file).split("\\").join("/") : importPath(buildDir, join(RUNTIME, file));
  return [
    "// Generated by native. Builds the DOM before any user module runs.",
    `import { mountDev } from ${JSON.stringify(runtimeModule("app/dev.ts"))};`,
    `import * as G from "./gen.ts";`,
    "const t = {",
    ...TABLE_FIELDS.map(([f, g]) => `  ${f}: G.${g},`),
    "};",
    "mountDev(t);",
    "",
  ].join("\n");
}

/** The host objects a build compiles: the platform's own source and the portable engine sources,
 *  each to its own object, cached in the build directory. The key covers every source's content
 *  and the toolchain that compiles it — not either one's mtime. The toolchain belongs in the key:
 *  a build directory that arrives from another machine holds objects for that machine's ABI and
 *  runtime, and linking them here would mix two C runtimes in one process. */
interface HostObjectsPlan {
  sources: string[];
  objects: string[];
  builds: { cc: string; args: string[] }[];
  key: string;
  /** A line to print when the build could not precompile the compositor's Metal shaders. */
  note: string;
}

function hostObjectsPlan(buildDir: string, withPickers: boolean = true): HostObjectsPlan {
  const sources = hostSources(HOST, process.platform, buildTarget(), withPickers);
  // The macOS host includes the compositor's shaders as a header this prepares: the metallib
  // the app carries, or the source it compiles when the build had no Metal toolchain.
  const shaders = buildingWindows() ? null : prepareMetalShaders(HOST, buildDir);
  const includeDirs = shaders === null ? [] : [buildDir];
  const objects = sources.map((source) => join(buildDir, basename(source).replace(/\.(m|c|cpp)$/, ".o")));
  const builds = sources.map((source, i) =>
    isPlatformSource(source, HOST, process.platform, buildTarget())
      ? hostCompileCommand(source, objects[i], process.platform, buildTarget(), includeDirs)
      : isCompositorBackend(source)
        ? hostCompositorCompileCommand(source, objects[i])
        : hostCommonCompileCommand(source, objects[i], HOST));
  const key = createHash("sha256")
    .update(sources.map(hostSourceDigest).join("\0"))
    .update("\0")
    .update(shaders === null ? "" : shaders.key)
    .update("\0")
    .update(builds
      .map((build) => [build.cc, ...build.args.filter((arg) => !sources.includes(arg) && !objects.includes(arg))].join("\0"))
      .join("\0"))
    .digest("hex");
  return { sources, objects, builds, key, note: shaders === null ? "" : shaders.note };
}

/** The content and toolchain digest of the host objects a build directory would compile. */
export function hostBuildKey(buildDir: string): string {
  return hostObjectsPlan(buildDir).key;
}

/** Compiles the host objects into `buildDir` when the keyed ones aren't there, and writes the
 *  host's ffi.json beside them. `extraLibrary` is another object the link takes (the Windows app
 *  icon's resource). Answers the objects. */
export function buildHostObjects(buildDir: string, extraLibrary: string | null = null, withPickers: boolean = true): string[] {
  const { sources, objects, builds, key, note } = hostObjectsPlan(buildDir, withPickers);
  if (note !== "") {
    process.stderr.write(`native: ${note}; the app will compile the shaders when it starts\n`);
  }
  const keyFile = objects[0] + ".key";
  if (!objects.every((obj) => existsSync(obj)) || !existsSync(keyFile) || readFileSync(keyFile, "utf8") !== key) {
    for (let i = 0; i < sources.length; i++) {
      const build = builds[i];
      // What a link at the object's name would hold is cleared first, so the compiler writes a
      // file of its own and never through it.
      clearToolOutput(buildDir, objects[i]);
      // The compiler's own diagnostics are what says why a host didn't build, so they are
      // captured rather than inherited: a runner that loses a child's console still gets them.
      const cc = spawnSync(build.cc, build.args, { encoding: "utf8" });
      const said = `${cc.stdout ?? ""}${cc.stderr ?? ""}`.trim();
      if (cc.status !== 0) {
        // Say what the compiler said, and when it said nothing, what was run and how it ended.
        if (said !== "") process.stderr.write(said + "\n");
        const failure = cc.error !== undefined ? cc.error.message : `exit ${cc.status}`;
        // The one line a gate prints is the last one, so the compiler's first error rides along.
        const firstError = said.split("\n").find((line) => /error|fatal/i.test(line)) ?? "";
        const detail = firstError === "" ? "" : " — " + firstError.trim();
        die(`failed to compile the native host: ${failure}${detail}`);
      } else if (said !== "") {
        process.stderr.write(said + "\n");
      }
    }
    writeBuildFile(buildDir, keyFile, key);
  }
  const manifest = JSON.parse(readFileSync(join(HOST, "ffi.json"), "utf8"));
  // A build that can't open a picker doesn't name the dialog functions in its manifest: their
  // host code isn't linked, and nothing in the program calls them.
  if (!withPickers) {
    manifest.functions = manifest.functions.filter((f: { name: string }) => !/^hostPick(Open|Save|Dir)$/.test(f.name));
  }
  manifest.libraries = objects;
  if (extraLibrary !== null) manifest.libraries.push(extraLibrary);
  // A Windows build links the import library for the system's winsqlite3.dll beside the host's
  // own objects; there is no sqlite3 to link the way Linux and macOS link theirs.
  if (buildingWindows()) manifest.libraries.push(windowsSqliteImportLibrary(HOST, buildDir));
  applyHostLink(manifest);
  writeBuildFile(buildDir, join(buildDir, "ffi.json"), JSON.stringify(manifest, null, 2));
  return objects;
}

/** The build's feature scan over the page, its scripts and handlers, and the sources the build
 *  copied. Renderer sources and the runtime's own modules are never the page's code. */
function scanBuildFeatures(built: AppBuild, srcOut: string, copied: Vendored): FeatureScan {
  const runtimeDir = join(ROOT, "runtime");
  const app: FeatureSource[] = [];
  const deps: FeatureSource[] = [];
  let unreadable = false;
  const read = (path: string): string => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      unreadable = true;
      return "";
    }
  };
  for (const original of copied.appFiles) {
    if (below(original, runtimeDir)) continue;
    const out = join(srcOut, relative(built.appDir, original));
    app.push({ path: out, text: read(out) });
  }
  for (const [original, out] of copied.bySource) {
    if (below(original, runtimeDir) || transparentRenderer(original)) continue;
    deps.push({ path: out, text: read(out) });
  }
  let html = "";
  try {
    html = readFileSync(built.htmlPath, "utf8");
  } catch {
    unreadable = true;
  }
  return scanFeatures({
    html,
    handlers: built.app.handlers.map((h) => h.code),
    scripts: built.app.scripts,
    app,
    deps,
    pageTags: built.app.tables.tags,
    unreadable,
  });
}

/** Writes the generated canvas-features module the way `.element-set.json` is written (#1090): a
 *  symbolic link or anything that isn't a regular file planted at the name is refused rather than
 *  written through, and the text lands in a fresh temporary directory and is renamed into place,
 *  so a hard link at the name is replaced instead of written through. A project can plant such an
 *  entry at `.native/canvas-features.ts` before a cache-miss build; the build directory itself is
 *  a real directory, so directory preparation leaves the entry alone. */
function writeCanvasFeatures(buildDir: string, text: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "native-canvas-features-"));
  try {
    const temp = join(scratch, "canvas-features.ts");
    writeFileSync(temp, text);
    installRuntimeDataFile(temp, join(buildDir, "canvas-features.ts"), buildDir);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Writes the build directory and runs scriptc. In a dev build the executable mounts the page
 *  through runtime/app/dev.ts, which reloads tables from the dev data file as they change; a
 *  release build writes the tables into its bundle and its executable reads them there, so a
 *  build whose program matches the one the executable was built from skips scriptc entirely.
 *  A build whose inputs match one an earlier build stored reuses that build's executable. */
export async function emitApp(built: AppBuild, out: string | null, dev: boolean = false, fastHint?: string,
  info: AppInfo | null = null, progress?: BuildProgress, release: boolean = false): Promise<BuildResult> {
  const { appDir, app } = built;
  const t0 = performance.now();
  // The build directory is checked before the cache, the compiler or any write can reach it: a
  // link planted at it would aim every later write at another directory.
  const buildDir = prepareBuildDir(appDir);
  const srcOut = join(buildDir, "src");
  const wanted = outputPath(appDir, out);
  const paths = outputPaths(wanted, built.bundle !== null);
  const output = paths.executable;
  // Refuse a symlinked output/bundle path before the cache, the compiler or a move can write
  // through it. Cached and page-only builds reach installBundle too, which checks again.
  assertSafeOutput(paths, output, appDir);
  // The cache is consulted before anything in the build directory is touched: a hit means
  // none of it is written.
  const cache = BuildCache.open();
  const fast = cache === null ? "" : fastHint ?? fastKey({ appDir, out: wanted, dev, packaged: info !== null, root: ROOT, input: built.htmlPath });
  if (cache !== null) {
    const hit = cache.lookupFast(fast);
    // A release build reads its page tables from the bundle, so an entry without them can't
    // answer it: the build goes on and stores an entry that has them.
    if (hit !== null && (dev || hit.pageTables)) {
      progress?.finish();
      return reuseBuild(cache, hit, paths, dev, appDir, app, t0, false,
        built.bundle === null ? hit.assets : built.bundle.files, app.title, info, release);
    }
  }
  // The vendored sources are this build's own: a link left at the directory is unlinked itself,
  // never followed, and a real directory is made in its place.
  removeBuildPath(buildDir, srcOut);
  ensureBuildSubdir(buildDir, "src");

  // The generated modules and the app's copied sources are ES modules whatever package the app
  // sits in; without this, an app inside a CommonJS package would have its build dir read as CommonJS.
  writeBuildFile(buildDir, join(buildDir, "package.json"), '{ "type": "module" }\n');
  // A dev build's executable carries the tables it first mounts and reloads newer ones from the
  // dev data file. A release build's tables are data in the bundle instead (see
  // runtime/app/page.ts), so the page is not compiled into its executable at all: an edit to the
  // markup or styles rewrites that file and needs nothing compiled.
  if (dev) writeBuildFile(buildDir, join(buildDir, "gen.ts"), app.genSource);
  else removeBuildPath(buildDir, join(buildDir, "gen.ts"));
  if (dev) writeDevData(appDir, app);
  linkScriptcTypes(buildDir);
  const boot = ["// Generated by native. Builds the DOM before any user module runs."];
  if (dev) {
    boot.push(...devBootSource(buildDir).split("\n"));
  } else {
    boot.push(
      // The tables are data in the app's bundle, which the runtime reads as the app starts.
      `import { mountPage } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "app/page.ts")))};`,
      "mountPage();",
      "",
    );
  }
  writeBuildFile(buildDir, join(buildDir, "boot.ts"), boot.join("\n"));

  // The copied scripts are rewritten with DOM imports as they are copied,
  // before the feature scan below has seen the module graph. Point them at a
  // bootstrap features module that re-exports the real classes, so a script
  // naming a canvas or WebGL class never imports one from dom.ts (which no
  // longer re-exports them); the scan then rewrites this file in place.
  writeCanvasFeatures(buildDir, [
    "// Generated by native: replaced after the feature scan.",
    `export { CanvasRenderingContext2D, ImageData } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "canvas.ts")))};`,
    `export { WebGL2RenderingContext } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "webgl.ts")))};`,
    "",
  ].join("\n"));
  setFeatureGlobalsFile(join(buildDir, "canvas-features.ts"));

  const copied = copySources(appDir, srcOut);
  // The features the program can reach, written as the generated module the runtime imports as
  // `@native/features` (see features.ts). It is written before the JSX runtime's shim so the
  // scan reads only what the page's own sources reach.
  const features = scanBuildFeatures(built, srcOut, copied);
  writeBuildFile(buildDir, join(buildDir, FEATURES_FILE), featuresSource(features));
  if (process.env["NATIVE_FEATURES"] === "1") {
    console.error(`native: features file input ${features.fileInput ? "on" : "off"}, ` +
      `drop files ${features.dropFiles ? "on" : "off"} (${features.complete ? "complete" : "incomplete"} element set, ${features.tags.length} tags)`);
  }

  // A build that cannot reach a canvas compiles neither context
  // implementation: the generated feature surface installs only the ones the
  // page can use, and dom.ts never imports the modules directly.
  const canvasSources = canvasFeatureSources(built.htmlPath, srcOut, app.handlers, app.scripts);
  const canvasUse = canvasFeatureUse(canvasSources.html, canvasSources.code, canvasSources.complete);
  writeCanvasFeatures(buildDir, [
    "// Generated by native: the runtime features this build compiled in.",
    `import { installCanvasFeatures } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "features.ts")))};`,
    ...(canvasUse.two
      ? [`import * as canvas from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "canvas.ts")))};`]
      : []),
    ...(canvasUse.webgl
      ? [`import * as webgl from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "webgl.ts")))};`]
      : []),
    "installCanvasFeatures(",
    canvasUse.two
      ? "  { CanvasRenderingContext2D: canvas.CanvasRenderingContext2D, ImageData: canvas.ImageData, createContext: canvas.createContext },"
      : "  null,",
    canvasUse.webgl
      ? "  { WebGL2RenderingContext: webgl.WebGL2RenderingContext, createWebGL2Context: webgl.createWebGL2Context },"
      : "  null,",
    ");",
    // The page's scripts import these optional class globals from here. A
    // re-export keeps the class as both a value and a type; a build that left
    // the feature out declares a placeholder class so a script's type
    // annotation still checks (such a script would have selected the feature).
    canvasUse.two
      ? `export { CanvasRenderingContext2D, ImageData } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "canvas.ts")))};`
      : "export class CanvasRenderingContext2D {}\nexport class ImageData {}",
    canvasUse.webgl
      ? `export { WebGL2RenderingContext } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "webgl.ts")))};`
      : "export class WebGL2RenderingContext {}",
    "",
  ].join("\n"));
  setFeatureGlobalsFile(join(buildDir, "canvas-features.ts"));
  const jsx = copied.jsx ? jsxSettings(appDir, dev) : null;
  writeBuildTsconfig(buildDir, appDir, srcOut, jsx);
  const jsxEntry = jsx === null ? null : installJsxRuntime(appDir, srcOut, copied, jsx);
  // The DOM names a vendored package's declarations use resolve to the runtime's classes and
  // types, the way a browser's lib.dom.d.ts resolves them in an ordinary web app. A JSX build
  // type-checks with .native/tsconfig.json, which carries the app's JSX settings and no lib, so
  // the app's own lib.dom.d.ts never reaches scriptc; a build without JSX leaves the app's
  // tsconfig for scriptc to read, and an app that already names DOM there has the browser's
  // declarations, which these would duplicate.
  // A declaration that asks for the browser's DOM library already declares the names
  // dom-globals.ts would; two declarations can't coexist (see declarationsLoadDomLib).
  const writeDomGlobals = !declarationsLoadDomLib(buildDir) && (copied.jsx || !appNamesDomLib(buildDir));
  if (writeDomGlobals) {
    writeBuildFile(buildDir, join(buildDir, "dom-globals.ts"), domGlobalsFor(buildDir));
  } else {
    // A build of this app may have written it before the app named DOM in its tsconfig.
    removeBuildPath(buildDir, join(buildDir, "dom-globals.ts"));
  }
  // A page's classic scripts share one scope, as they share the global object in a browser: they
  // are written into one module in document order, and the page's handler attributes are attached
  // in that same scope, so `onload="start()"` can call a function the first script declares. A
  // module script keeps its declarations to itself and is imported where it sits.
  const entryImports: string[] = [];
  if (writeDomGlobals) entryImports.push(`import "./dom-globals.ts";`);
  if (jsxEntry !== null) entryImports.push(`import ${JSON.stringify(importPath(buildDir, jsxEntry))};`);
  const classic = app.scripts.filter((s) => !s.module);
  const bundle = classic.length > 0 ? writeClassicScripts(srcOut, classic, app.handlers, appDir, built.htmlPath) : null;
  let handlerFile: string | null = null;
  if (bundle === null && app.handlers.length > 0) {
    const out = join(srcOut, ".handlers.js");
    handlerFile = out;
    const lines = [
      "// Generated by native: the page's inline event handler attributes, in document order.",
      `import { attachHandler } from ${JSON.stringify(importPath(dirname(out), join(RUNTIME, "app.ts")))};`,
    ];
    for (const h of app.handlers) {
      lines.push(`attachHandler(${h.node}, ${JSON.stringify(h.type)}, function (this: any, event: any): any {`);
      lines.push(h.code);
      lines.push("});");
    }
    writeBuildFile(buildDir, out, withDomImports(lines.join("\n") + "\n", out, undefined, undefined,
      { appDir, baseFile: built.htmlPath }));
    entryImports.push(`import ${JSON.stringify(importPath(buildDir, out))};`);
  }
  // The bundle is imported where the first of its scripts sits, and a module script where it sits:
  // the page's scripts run in the order a browser would run them.
  let inlineIndex = 0;
  let bundled = false;
  const inlineFiles: { file: string; line: number }[] = [];
  for (const s of app.scripts) {
    if (!s.module) {
      if (!bundled && bundle !== null) {
        entryImports.push(`import ${JSON.stringify(importPath(buildDir, bundle))};`);
        bundled = true;
      }
      continue;
    }
    if (s.path !== null) {
      entryImports.push(`import ${JSON.stringify(importPath(buildDir, join(srcOut, relative(appDir, s.path))))};`);
      continue;
    }
    const outFile = join(srcOut, `.inline-${inlineIndex++}.js`);
    writeBuildFile(buildDir, outFile, withDomImports(s.text, outFile, false, true,
      { appDir, baseFile: built.htmlPath }));
    inlineFiles.push({ file: outFile, line: s.line });
    entryImports.push(`import ${JSON.stringify(importPath(buildDir, outFile))};`);
  }
  if (dev) {
    // Where the modules a stack frame names came from, for the runtime that reports an
    // exception against the developer's own files (see runtime/app/source-map.ts).
    writeDevSources({
      appDir,
      htmlPath: built.htmlPath,
      app,
      sdk: ROOT,
      srcOut,
      appFiles: copied.appFiles,
      vendored: copied.bySource,
      inlineFiles,
      classicBundle: bundle,
      handlerFile,
      firstClassicLine: classic.length > 0 ? classic[0].line : 1,
      firstHandlerLine: app.handlers.length > 0 ? app.handlers[0].line : 1,
    });
  }
  // A page with an audio or video element loads its source through the runtime's fetch, so such
  // a page links the network APIs even when none of its scripts names one; without fetch there
  // would be no file reader for a bundled clip. A program that could reach the APIs in a way the
  // name scan can't see links them too, so code that works in Chrome never sees `undefined`.
  const reflectsGlobals = programReachesGlobalsDynamically(srcOut);
  const allNetwork = /<(?:audio|video)\b/i.test(readFileSync(built.htmlPath, "utf8"))
    || programCreatesMedia(srcOut)
    || reflectsGlobals;
  writeBuildFile(buildDir, join(buildDir, "entry.ts"), [
    "// Generated by native.",
    // The web Worker members the runtime adds to the worker_threads class, for the page's types.
    `import ${JSON.stringify(importPath(buildDir, join(RUNTIME, "worker-types.ts")))};`,
    // The feature decisions the runtime imports as `@native/features`.
    `import "./${FEATURES_FILE}";`,
    // The build's canvas and WebGL features, and every network API, load before the page mounts
    // and before the app's modules run. A media element needs the network stack's file reader,
    // and a program that could reach the APIs in a way the name scan can't see links them too, so
    // code that works in Chrome never sees `undefined`.
    `import "./canvas-features.ts";`,
    ...(allNetwork ? [`import ${JSON.stringify(importPath(buildDir, join(RUNTIME, "net-all.ts")))};`] : []),
    // A program that can reflect the global also finds a browser's own properties on it: the
    // operations as data properties and the attributes as accessors. Only such a program imports
    // this module; one that can't reflect links none of it.
    ...(reflectsGlobals ? [`import ${JSON.stringify(importPath(buildDir, join(RUNTIME, "window-own.ts")))};`] : []),
    `import "./boot.ts";`,
    ...entryImports,
    `import { document } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "dom.ts")))};`,
    `import { run } from ${JSON.stringify(importPath(buildDir, join(RUNTIME, "app.ts")))};`,
    "document.currentScript = null;",
    "run();",
    "",
  ].join("\n"));

  // The picker scan in compileApp sees the page's own scripts; a file input or picker can also
  // live in a module the page imports. Scan the whole module graph here, failing closed: a module
  // that can't be read as text counts as using the picker. Without this, an app whose helper
  // module opens a picker misses the host object and the FFI declarations and fails to link.
  const scanUsesPickers = (): boolean => {
    const picker = /(\bfile\b|FileList|webkitdirectory|showPicker|pickFiles|pickSave|pickDirectory|showOpenFilePicker|showSaveFilePicker|showDirectoryPicker|FileSystem(File|Directory|WritableFile)?Handle|getAsFileSystemHandle|createWritable|\bdownload\b)/;
    const reads = (file: string): boolean => {
      try {
        const text = readFileSync(file, "utf8");
        // A module with a NUL isn't source this compiler could have read: treat it as a match
        // rather than skipping it.
        if (text.indexOf("\u0000") >= 0) return true;
        return picker.test(text);
      } catch {
        return true;
      }
    };
    for (const source of copied.bySource.keys()) if (reads(source)) return true;
    for (const file of copied.appFiles) if (reads(file)) return true;
    return false;
  };
  const needsPickers = app.usesPickers || scanUsesPickers();

  // Native host: the objects cached per build directory, and the ffi manifest beside them. A
  // Windows app's icon is a resource of the executable, so it is compiled into an object first
  // and linked with the host's objects.
  progress?.phase("host");
  const iconObject = buildingWindows() && info !== null && info.icon !== null && info.icon.type === "image/png"
    ? windowsIconObject(buildDir, info.icon.source) : null;
  buildHostObjects(buildDir, iconObject, needsPickers);

  // The program is written; only the page's tables are missing from it, since a release build
  // carries them as data. A build whose program is byte for byte the one the executable at this
  // path was built from has nothing for scriptc to do: it writes the new tables and the app's
  // files beside the executable it already has.
  const files = programManifest(buildDir);
  // The feature decisions are part of the program: a page edit that turns one on or off must
  // compile a new executable even when no copied module changed.
  const featuresDigest = hashText(JSON.stringify({ fileInput: features.fileInput, dropFiles: features.dropFiles }));
  // The element interfaces this program can construct: the page's tags plus every tag its
  // sources name, complete only when no source can name one at run time (element-set.ts).
  const elementSet = recordElementSet(buildDir, app.tables.tags);
  const identity = programIdentity({ appDir, out: wanted, dev, packaged: info !== null, root: ROOT, input: built.htmlPath, features: featuresDigest }, files);
  // NATIVE_NO_CACHE turns off the whole cache: the build cache above, and the record a release
  // build keeps of the program its executable compiles. With the cache off, an unchanged program
  // still runs scriptc — a compiler swap must never be answered from a record that cannot see it.
  if (!dev && paths.resources !== "" && cacheEnabled()) {
    const record = readBuildRecord(appDir, output);
    const existing = record !== null && existsSync(output) ? statSync(output) : null;
    if (record !== null && existing !== null && record.program === identity &&
        record.size === existing.size && record.mtimeMs === existing.mtimeMs) {
      progress?.phase("packaging");
      // This path reuses the executable and never reaches the pre-compile cleanup, so it removes
      // a scratch directory an earlier build left at this output's name itself. Packaging no
      // longer sweeps, so this is the page-only path's explicit stale-scratch cleanup.
      removeStaleScratch(output, appDir);
      const assets = installBundle(paths, output, app.title, built.bundle === null ? [] : built.bundle.files, info, appDir);
      writePageData(paths.resources, app, paths.bundle ?? dirname(output));
      // A page-only build writes the fact too, so it never describes the previous compile.
      recordElementSet(buildDir, app.tables.tags);
      packageRelease(paths, info, release);
      writeManifest(appDir, files);
      // Signing a macOS build is part of publishing it and changes the executable's mtime. The
      // record names the file the next build looks for, so it is written again here: a stale one
      // sends every later page edit through a full compile. The compile time it carries stays.
      const published = statSync(output);
      writeBuildRecord(appDir, output, { program: identity, size: published.size, mtimeMs: published.mtimeMs });
      const nativeMs = built.frontEndMs + (performance.now() - t0);
      progress?.finish();
      report(paths.bundle ?? output, published.size, summaryOf(app), nativeMs, "skipped", assets);
      return { output, resources: paths.resources, assets, nativeMs, scriptcMs: 0, cached: false, app };
    }
  }

  const parent = ensureOutputDir(appDir, output);
  const t1 = performance.now();
  // Compile into this output's own scratch directory. scriptc writes its private files beside
  // whatever output it is given; keeping them under one directory per output means the published
  // directory never sees them, and a concurrent build of another output in the same directory is
  // never disturbed.
  const scratch = prepareScratchDir(output, appDir);
  const scratchDir = scratch.dir;
  // The two directories this build owns, recorded here and never shared with another invocation:
  // a cleanup or publish below compares a directory only against what this build observed.
  const ownership: ScratchOwnership = { parent, scratch: scratch.identity };
  const stagedOutput = join(scratchDir, basename(output));
  const scArgs = ["build", join(buildDir, "entry.ts"), "--ffi", join(buildDir, "ffi.json")];
  // The compiler keeps its LLVM IR beside the output by default. A build needs the executable,
  // and on macOS that output is inside the .app, so the IR would be packaged into the app.
  scArgs.push("--no-keep-llvm");
  // A bundler defines process.env.NODE_ENV for the libraries it compiles, and packages such as
  // React branch on it: the development build reports every warning in detail, the production one
  // strips them. Without the define the compiler sees `process.env.NODE_ENV === "production"` as
  // false whatever the build is, so every app ships the development build — larger, and slower to
  // start — and React's development build fails at run time on scriptc 0.4.15.
  scArgs.push("--define", nodeEnvDefine(dev));
  // Every app program carries the SDK runtime, whose API boundaries take untyped values by design
  // (a sequence<>, an attribute of any type, an event's init dictionary). scriptc's advisory that
  // likely-hot functions use untyped values therefore names the runtime in every app build, which
  // the app's author cannot act on; `scriptc coverage --explain-dynamic` still lists those
  // functions for us.
  scArgs.push("--no-dynamic-tier-warning");
  // A dev build compiles at -O0 with scriptc's cached object shards: faster to rebuild, and it
  // leaves breakpoints in the executable. A release build ships without the symbol and debug
  // tables the linker keeps by default, which no app needs at run time: they are a tenth of a
  // small app's executable, and far more of a large one.
  // A test job can ask for the faster compile without changing what the build produces: scriptc
  // compiles at -O0, but the executable is still stripped and every production decision below
  // (bundling, the production NODE_ENV, the cache keys) stays the release one.
  const posture = compilePosture(dev);
  const fastCompile = posture === "fast";
  if (posture === "dev") scArgs.push("--optimization", "dev");
  else {
    if (fastCompile) scArgs.push("--optimization", "dev");
    scArgs.push("--strip");
  }
  // A Windows app is a windowed program: without the GUI subsystem Windows opens a console
  // window behind it, which a page has no use for. Its output still goes to whatever handles it
  // was started with, which is how a headless run prints what its steps did.
  if (buildingWindows()) scArgs.push("--windows-subsystem", "gui");
  scArgs.push("-o", stagedOutput);
  progress?.beginScriptc();
  // scriptc compiles an executable's LLVM in partitions, one thread per lane, but it uses more
  // than one only when SCRIPTC_LANES asks. A dev rebuild is the case that can use every core:
  // the window is waiting on it. An explicit setting from the environment still wins.
  const baseEnv = scriptcEnv();
  const scEnv = posture !== "release" && (baseEnv.SCRIPTC_LANES === undefined || baseEnv.SCRIPTC_LANES === "")
    ? { ...baseEnv, SCRIPTC_LANES: String(availableParallelism()) }
    : baseEnv;
  // The progress reader is the only consumer of scriptc's timing lines: without one, the run is
  // exactly the one it was before, and a user's SCRIPTC_TIMING output stays in the build's log.
  // The compiler's frontend is a JavaScript program, so the build hands it a heap sized to the
  // machine (see scriptcEnv).
  let sc: ScriptcResult;
  try {
    sc = progress === undefined
      ? await runScriptc(scArgs, scEnv)
      : await runScriptc(scArgs, { ...scEnv, SCRIPTC_TIMING: "1" }, (event) => progress.scriptc(event.phase));
  } catch (error) {
    removeOwnedScratch(output, appDir, ownership);
    throw error;
  }
  // Point diagnostics in copied sources back at the originals, on their original lines.
  // A diagnostic in a copy points at the file the app installed.
  const origins = [...copied.bySource].map(([source, out]) => [out, source] as const);
  const fix = (s: string) => {
    let text = s.split(stagedOutput).join(output);
    for (const [out, source] of origins) text = text.split(out).join(source);
    // A message can quote the specifier the app wrote, as the build rewrote it to reach the copy
    // ("Module '\"./deps/@ui-sdk/react/dist/slider.js\"' has no exported member"). Name the
    // specifier the app wrote instead.
    for (const [out] of origins) {
      const spec = copied.specs.get(out);
      if (spec === undefined || spec.startsWith(".")) continue;
      const rel = relative(srcOut, out).split("\\").join("/");
      text = text.split(`"./${rel}"`).join(`"${spec}"`).split(`'./${rel}'`).join(`'${spec}'`);
    }
    return withoutSdkWarnings(text, ROOT, [process.cwd(), buildDir], (abs) => relative(process.cwd(), abs.split(srcOut + "/").join(appDir + "/"))).split(srcOut + "/").join(appDir + "/");
  };
  const printed = (sc.status !== 0 && sc.stdout ? fix(sc.stdout) : "") + (sc.stderr ? fix(sc.stderr) : "");
  if (printed !== "") {
    // The compiler's warnings and errors take lines of their own; the running phase redraws below.
    progress?.interrupt();
    process.stderr.write(printed);
  }
  if (sc.status !== 0) {
    // The gate prints only the last line of a failed build, so the first error rides in this one.
    // The compiler's own error first: a hint or a usage line can match "error" without being
    // the thing that failed.
    const lines = printed.split("\n").map((line) => line.trim()).filter((line) => line !== "");
    const first = lines.find((line) => /^\S+:\d+:\d+: error|^error\b|undefined symbol|LNK\d{4}|^fatal/i.test(line))
      ?? lines.find((line) => /error|undefined symbol|LNK\d|fatal/i.test(line) && !/^hint:/i.test(line) && !line.startsWith("native:"))
      ?? "";
    // A compiler the system ended reports no status: the usual cause is the out-of-memory
    // killer, since a build compiles the whole SDK runtime along with the app. "exit null" alone
    // reads like a compiler bug, so name the signal and the memory a build needs.
    let how: string;
    if (sc.error !== undefined) {
      how = sc.error.message;
    } else if (sc.status === null && sc.signal === "SIGKILL") {
      how = "scriptc was killed by the system, most likely the out-of-memory killer: a build compiles " +
        "the whole SDK runtime and needs more than 4 GB of memory at its peak. Add swap or free " +
        "memory, then build again";
    } else if (sc.status === null && sc.signal !== undefined && sc.signal !== null) {
      how = `scriptc was killed by ${sc.signal}`;
    } else {
      how = `exit ${sc.status}`;
    }
    // A listener that can't receive its event is reported as a variadic-function error inside a
    // dependency, far from the line the app has to change; name the rule in the last line.
    const listenerHint = /variadic function values stored as/.test(printed)
      ? " (a function passed to addEventListener must name its event parameter; see compiler-limitations.md)"
      : "";
    removeOwnedScratch(output, appDir, ownership);
    die(`scriptc build failed: ${how}` + (first === "" ? "" : " — " + first + listenerHint));
  }

  // The compiler wrote the executable (and any runtime data file) into this output's scratch
  // directory. Check the output paths again before publishing through them, and keep the data
  // files until the bundle exists, then drop the scratch; nothing of another build is touched.
  let runtimeData: string | null = null;
  try {
    revalidateOutput(paths, output, appDir, ownership.parent);
    runtimeData = installStagedBuild(stagedOutput, output, appDir, ownership);
  } finally {
    // The scratch is removed only while the output's directory and the scratch still carry the
    // identities this build recorded for them, and after checking the names above it again: a
    // link, or a real directory that replaced either one while the compiler ran, is not this
    // build's to remove.
    removeOwnedScratch(output, appDir, ownership);
  }
  const runtimeDataNames = runtimeData === null ? [] : readdirSync(runtimeData);

  // The app's own files, the page's tables, and the macOS wrapper that makes them a Finder app.
  progress?.phase("packaging");
  const assets = installBundle(paths, output, app.title, built.bundle === null ? [] : built.bundle.files, info, appDir);
  if (paths.resources !== "") writePageData(paths.resources, app, paths.bundle ?? dirname(output));
  if (runtimeData !== null) {
    try {
      installRuntimeData(runtimeData, paths);
    } finally {
      rmSync(runtimeData, { recursive: true, force: true });
    }
  }
  // A release build is signed after everything the bundle holds is in place.
  packageRelease(paths, info, release);

  const t2 = performance.now();

  const written = statSync(output);
  const size = written.size;
  const summary = summaryOf(app);
  const nativeMs = built.frontEndMs + (t1 - t0);
  const scriptcMs = t2 - t1;
  // Remember the program this executable compiles, so an edit to the page alone can keep it, and
  // how long scriptc took, so the next build's progress can estimate where it is.
  if (!dev) writeBuildRecord(appDir, output, { program: identity, size, mtimeMs: written.mtimeMs, scriptcMs, data: runtimeDataNames });
  // Store the executable, its tables and everything needed to answer the same build without
  // scriptc, keyed by every module that went into it.
  if (cache !== null) {
    cache.save({
      key: programKey(fast, files),
      fast,
      out: output,
      dev,
      bin: output,
      devData: dev ? devDataPath(appDir) : null,
      pageData: dev ? null : pageDataPath(paths.resources),
      data: runtimeDataNames.map((name) =>
        paths.bundle === null ? join(dirname(output), name) : join(paths.resources, name)),
      program: identity,
      summary,
      stderr: printed,
      diagnostics: built.diagnostics,
      files,
      assets: built.bundle === null ? [] : built.bundle.files,
      title: app.title,
      elementSet,
    });
    writeManifest(appDir, files);
  }
  progress?.finish();
  report(paths.bundle ?? output, size, summary, nativeMs, scriptcMs, assets);
  return { output, resources: paths.resources, assets, nativeMs, scriptcMs, cached: false, app };
}

/** The app's product metadata for a bundled build, and the problems reading it, printed once. */
function appInfoFor(htmlPath: string, bundled: boolean): AppInfo | null {
  if (!bundled) return null;
  const info = appInfoOf(htmlPath);
  for (const warning of info.warnings) console.error(`native: ${warning}`);
  return info;
}

/** How a build compiles. A test job's NATIVE_TEST_DEV asks for the faster optimization only; the
 *  build's production decisions (bundling, NODE_ENV, cache keys) stay the release ones. */
export function compilePosture(dev: boolean, env: NodeJS.ProcessEnv = process.env): "dev" | "fast" | "release" {
  if (dev) return "dev";
  return env["NATIVE_TEST_DEV"] === "1" ? "fast" : "release";
}

export async function build(input: string, out: string | null, dev: boolean = false, release: boolean = false): Promise<BuildResult> {
  const t0 = performance.now();
  const htmlPath = htmlPathOf(input);
  const appDir = dirname(htmlPath);
  // Checked before the cache can answer: a link planted at the build directory is refused, never
  // written through, whatever the build was about to do.
  prepareBuildDir(appDir);
  const wanted = outputPath(appDir, out);
  const paths = outputPaths(wanted, !dev);
  const info = appInfoFor(htmlPath, !dev);
  const cache = BuildCache.open();
  const fast = cache === null ? undefined : fastKey({ appDir, out: wanted, dev, packaged: info !== null, root: ROOT, input: htmlPath });
  if (cache !== null && fast !== undefined) {
    const hit = cache.lookupFast(fast);
    if (hit !== null && (dev || hit.pageTables)) {
      const result = reuseBuild(cache, hit, paths, dev, appDir, null, t0, true, hit.assets, hit.title, info, release);
      if (result.resources !== "") writeUpdateConfig(result.resources, htmlPath);
      return result;
    }
  }
  // How long this app's last compile took estimates the one that is starting. A build of the same
  // app and output only records one after a compile, so a first build shows elapsed time alone.
  const progress = new BuildProgress({ estimateMs: readBuildRecord(appDir, paths.executable)?.scriptcMs ?? 0 });
  try {
    progress.phase("resolving");
    const result = await emitApp(openApp(input, !dev), out, dev, fast, info, progress, release);
    // The update check is data in the bundle, like the page tables: writing it needs no compile,
    // and a manifest edit that adds or drops update_url lands with the next build.
    if (result.resources !== "") writeUpdateConfig(result.resources, htmlPath);
    return result;
  } catch (err) {
    progress.fail();
    throw err;
  }
}
