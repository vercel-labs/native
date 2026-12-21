// The `.native` build directory: nothing a project can plant there aims a build's write at
// another directory. A link at the directory itself is refused before anything is written, a link
// at a file or a subdirectory name is replaced rather than followed, a temporary name is never
// predictable, and an app reached through a link above it (macOS `/tmp`, `/var`) still builds.
//   node tests/build-dir-links.ts

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { clearToolOutput, copyIntoBuildDir, ensureBuildSubdir, prepareBuildDir, removeBuildPath, writeBuildFile } from "../compiler/build-dir.ts";
import { hostSources } from "../compiler/native-host.ts";
import { build, ensureOutputDir, hostBuildKey, installBundle, linkScriptcTypes, outputPaths, revalidateOutput, scriptcScratchDir, vendorSources, writeDevData, writeProjectTsconfig } from "../compiler/build.ts";
import { BuildCache, fastKey, programKey, readBuildRecord, readLastManifest, writeBuildRecord, writeManifest, type CacheEntry } from "../compiler/cache.ts";
import { dirChain, linkedComponent, makeChain } from "../compiler/bundle.ts";
import { installedPackage } from "../compiler/installed.ts";
import { writeDevSources } from "../compiler/source-map.ts";
import { writeCoverageProject } from "../compiler/dev-coverage.ts";
import type { AppBuild } from "../compiler/build.ts";
import type { CompiledApp } from "../compiler/compile.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "native-build-dir-"));

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

/** Whether the directory entry at `path` exists, a dangling link included. */
function isPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Whether the entry at `path` is a link, a dangling one included. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The error `fn` throws, or null when it doesn't. */
function refuses(fn: () => void): Error | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error as Error;
  }
}

/** A file outside every app directory this test makes, named so a failure names it. */
const outsideDir = join(work, "outside");
mkdirSync(outsideDir, { recursive: true });
function outside(name: string, text: string): string {
  const path = join(outsideDir, name);
  writeFileSync(path, text);
  return path;
}

const MARKUP = `<!doctype html>
<html><head><meta charset="utf-8"><title>Build dir</title></head>
<body><p id="p">text</p><script type="module" src="app.ts"></script></body></html>
`;

/** An app directory with a page and one module script. */
function appDir(name: string): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), MARKUP);
  writeFileSync(join(dir, "app.ts"), `document.getElementById("p")!.textContent = "app";\n`);
  return dir;
}

// A missing build directory is made, a real one, and an existing one is kept as it is.
const missing = appDir("missing");
const made = prepareBuildDir(missing);
ok("a missing build directory is created", statSync(made).isDirectory() && !isLink(made));
ok("it is the app's own .native", made === join(resolve(missing), ".native"));
ok("preparing it twice changes nothing", prepareBuildDir(missing) === made);

const existing = appDir("existing");
mkdirSync(join(existing, ".native"));
writeFileSync(join(existing, ".native", "keep.txt"), "kept");
prepareBuildDir(existing);
ok("an existing build directory is kept", readFileSync(join(existing, ".native", "keep.txt"), "utf8") === "kept");

// What a build makes is owner-only: the build directory and every directory below it it makes are
// 0700, and every file it writes there is 0600. A directory that is already there keeps the mode
// it has, which is the mode the project's own directory was made with.
const POSIX = process.platform !== "win32";
/** The permission bits of `path`, as `chmod` spells them. */
function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}
if (POSIX) {
  const owned = appDir("modes");
  const ownedRoot = prepareBuildDir(owned);
  ok("a new build directory is owner-only", modeOf(ownedRoot) === 0o700, modeOf(ownedRoot).toString(8));
  const inspected = ensureBuildSubdir(ownedRoot, ".inspect");
  ok("the .inspect directory is owner-only", modeOf(inspected) === 0o700, modeOf(inspected).toString(8));
  const nested = ensureBuildSubdir(ownedRoot, "src/deps");
  ok("a directory made below it is owner-only", modeOf(nested) === 0o700, modeOf(nested).toString(8));
  writeBuildFile(ownedRoot, join(ownedRoot, "dev.json"), "{}");
  ok("a file it writes is owner-only", modeOf(join(ownedRoot, "dev.json")) === 0o600, modeOf(join(ownedRoot, "dev.json")).toString(8));
  writeBuildFile(ownedRoot, join(inspected, "req-1.json"), "{}");
  ok("a file in .inspect is owner-only", modeOf(join(inspected, "req-1.json")) === 0o600,
    modeOf(join(inspected, "req-1.json")).toString(8));
  const copiedFrom = join(work, "mode-source.ts");
  writeFileSync(copiedFrom, "export const a = 1;\n");
  copyIntoBuildDir(ownedRoot, copiedFrom, join(nested, "copy.ts"));
  ok("a copied file is owner-only", modeOf(join(nested, "copy.ts")) === 0o600, modeOf(join(nested, "copy.ts")).toString(8));

  const keptMode = appDir("modes-kept");
  mkdirSync(join(keptMode, ".native"), { recursive: true });
  chmodSync(join(keptMode, ".native"), 0o755);
  prepareBuildDir(keptMode);
  ok("an existing build directory keeps its mode", modeOf(join(keptMode, ".native")) === 0o755,
    modeOf(join(keptMode, ".native")).toString(8));
}

// A link at `.native` is refused before any write, whether it points outside the app, at another
// directory inside it, or nowhere at all; so is a regular file at that name.
const linkedOutsideTarget = join(work, "linked-outside-target");
mkdirSync(linkedOutsideTarget);
writeFileSync(join(linkedOutsideTarget, "sentinel.txt"), "untouched");

const outsideApp = appDir("linked-outside");
symlinkSync(linkedOutsideTarget, join(outsideApp, ".native"), "dir");
const outsideError = refuses(() => prepareBuildDir(outsideApp));
ok("a build directory that is a link outside is refused",
  outsideError !== null && /^native: refusing to use build directory .*symbolic link or non-directory/.test(outsideError.message),
  outsideError?.message);
ok("the refusal writes nothing through it",
  readFileSync(join(linkedOutsideTarget, "sentinel.txt"), "utf8") === "untouched" && readdirSync(linkedOutsideTarget).length === 1);
let buildRefusal: Error | null = null;
try {
  await build(outsideApp, null, true);
} catch (error) {
  buildRefusal = error as Error;
}
ok("the build refuses the link before the cache or the compiler",
  buildRefusal !== null && /^native: refusing to use build directory/.test(buildRefusal.message));
ok("the build wrote nothing through it",
  readFileSync(join(linkedOutsideTarget, "sentinel.txt"), "utf8") === "untouched" && readdirSync(linkedOutsideTarget).length === 1);
const insideApp = appDir("linked-inside");
mkdirSync(join(insideApp, "native-target"));
writeFileSync(join(insideApp, "native-target", "sentinel.txt"), "untouched");
symlinkSync(join(insideApp, "native-target"), join(insideApp, ".native"), "dir");
const insideError = refuses(() => prepareBuildDir(insideApp));
ok("a build directory that is a link inside is refused too", insideError !== null && /symbolic link or non-directory/.test(insideError.message));
ok("the directory it names keeps its files",
  readFileSync(join(insideApp, "native-target", "sentinel.txt"), "utf8") === "untouched" && readdirSync(join(insideApp, "native-target")).length === 1);

const dangling = appDir("linked-dangling");
symlinkSync(join(work, "no-such-directory"), join(dangling, ".native"), "dir");
ok("a dangling link at the build directory is refused", refuses(() => prepareBuildDir(dangling)) !== null);
ok("the dangling link is still there, untouched", isLink(join(dangling, ".native")));

const fileAtName = appDir("file-at-name");
writeFileSync(join(fileAtName, ".native"), "not a directory");
ok("a file at the build directory's name is refused", refuses(() => prepareBuildDir(fileAtName)) !== null);
ok("the file is untouched", readFileSync(join(fileAtName, ".native"), "utf8") === "not a directory");

// A link at `.native/src` is unlinked itself, so the vendored sources land in a real directory
// and what the link pointed at keeps its files.
const linkedSrc = appDir("linked-src");
const linkedSrcRoot = prepareBuildDir(linkedSrc);
const externalSrc = join(work, "external-src");
mkdirSync(externalSrc);
writeFileSync(join(externalSrc, "keep.ts"), "keep");
symlinkSync(externalSrc, join(linkedSrcRoot, "src"), "dir");
removeBuildPath(linkedSrcRoot, join(linkedSrcRoot, "src"));
ensureBuildSubdir(linkedSrcRoot, "src");
ok("a link at src is replaced by a real directory", !isLink(join(linkedSrcRoot, "src")) && statSync(join(linkedSrcRoot, "src")).isDirectory());
writeBuildFile(linkedSrcRoot, join(linkedSrcRoot, "src", "app.ts"), "export const a = 1;\n");
ok("a write lands in the real src", existsSync(join(linkedSrcRoot, "src", "app.ts")));
ok("what the link pointed at is untouched", readFileSync(join(externalSrc, "keep.ts"), "utf8") === "keep" && readdirSync(externalSrc).length === 1);

// Every file a build generates under `.native` is written through writeBuildFile: a link planted
// at its name is replaced and the link's target keeps its bytes.
for (const name of ["package.json", "gen.ts", "boot.ts", "tsconfig.json", "dom-globals.ts", "entry.ts", "ffi.json", "dev.ctl"]) {
  const app = appDir(`generated-${name.replace(/\W/g, "-")}`);
  const root = prepareBuildDir(app);
  const target = outside(`generated-${name}.txt`, `sentinel ${name}`);
  symlinkSync(target, join(root, name));
  writeBuildFile(root, join(root, name), `written ${name}`);
  ok(`${name}: the link is replaced`, !isLink(join(root, name)) && readFileSync(join(root, name), "utf8") === `written ${name}`);
  ok(`${name}: the link's target is untouched`, readFileSync(target, "utf8") === `sentinel ${name}`);
}

// The same, through the writers a build and a dev session actually call.
const tsconfigApp = appDir("tsconfig-writer");
const tsconfigRoot = prepareBuildDir(tsconfigApp);
const tsconfigTarget = outside("tsconfig.json.target", "sentinel tsconfig");
symlinkSync(tsconfigTarget, join(tsconfigRoot, "tsconfig.json"));
writeProjectTsconfig(tsconfigRoot);
const writtenTsconfig = JSON.parse(readFileSync(join(tsconfigRoot, "tsconfig.json"), "utf8")) as { files: string[] };
ok("tsconfig.json is written through a link at its name", writtenTsconfig.files[0] === "./entry.ts" && !isLink(join(tsconfigRoot, "tsconfig.json")));
ok("the tsconfig link's target is untouched", readFileSync(tsconfigTarget, "utf8") === "sentinel tsconfig");

const devDataApp = appDir("dev-data-writer");
const devDataRoot = prepareBuildDir(devDataApp);
const devDataTarget = outside("dev.json.target", "sentinel dev data");
symlinkSync(devDataTarget, join(devDataRoot, "dev.json"));
writeDevData(devDataApp, { tables: { title: "tables" } } as unknown as CompiledApp);
ok("dev.json round-trips through a link at its name",
  (JSON.parse(readFileSync(join(devDataRoot, "dev.json"), "utf8")) as { title: string }).title === "tables");
ok("the dev.json link's target is untouched", readFileSync(devDataTarget, "utf8") === "sentinel dev data");

const manifestApp = appDir("manifest-writer");
const manifestRoot = prepareBuildDir(manifestApp);
const manifestTarget = outside("modules.json.target", "sentinel modules");
symlinkSync(manifestTarget, join(manifestRoot, "modules.json"));
writeManifest(manifestApp, new Map([["src/app.ts", "abc123"]]));
ok("the manifest round-trips through a link at its name", readLastManifest(manifestApp)?.get("src/app.ts") === "abc123");
ok("the manifest link's target is untouched", readFileSync(manifestTarget, "utf8") === "sentinel modules");
ok("the manifest is a regular file now", !isLink(join(manifestRoot, "modules.json")));

const recordApp = appDir("record-writer");
const recordRoot = prepareBuildDir(recordApp);
const recordTarget = outside("builds.json.target", "sentinel builds");
symlinkSync(recordTarget, join(recordRoot, "builds.json"));
writeBuildRecord(recordApp, "/tmp/one", { program: "p1", size: 10, mtimeMs: 20 });
writeBuildRecord(recordApp, "/tmp/two", { program: "p2", size: 30, mtimeMs: 40 });
const firstRecord = readBuildRecord(recordApp, "/tmp/one");
const secondRecord = readBuildRecord(recordApp, "/tmp/two");
ok("the build record round-trips through a link at its name",
  firstRecord?.program === "p1" && firstRecord.size === 10 && firstRecord.mtimeMs === 20);
ok("a second output is added to the same record", secondRecord?.program === "p2" && secondRecord.size === 30);
ok("the builds.json link's target is untouched", readFileSync(recordTarget, "utf8") === "sentinel builds");

const sourcesApp = appDir("sources-writer");
const sourcesRoot = prepareBuildDir(sourcesApp);
const sourcesTarget = outside("sources.json.target", "sentinel sources");
const plantedTemp = outside("sources.json.tmp.target", "sentinel temp");
symlinkSync(sourcesTarget, join(sourcesRoot, "sources.json"));
symlinkSync(plantedTemp, join(sourcesRoot, "sources.json.tmp"));
writeDevSources({
  appDir: sourcesApp,
  htmlPath: join(sourcesApp, "index.html"),
  app: { scripts: [], handlers: [] } as unknown as CompiledApp,
  sdk: ROOT,
  srcOut: join(sourcesRoot, "src"),
  appFiles: [],
  vendored: new Map(),
  inlineFiles: [],
  classicBundle: null,
  handlerFile: null,
  firstClassicLine: 1,
  firstHandlerLine: 1,
});
const writtenSources = JSON.parse(readFileSync(join(sourcesRoot, "sources.json"), "utf8")) as { entry: string };
ok("sources.json is written through a link at its name", writtenSources.entry === join(sourcesApp, "index.html"));
ok("the sources.json link's target is untouched", readFileSync(sourcesTarget, "utf8") === "sentinel sources");
ok("a planted sources.json.tmp link is never written through", readFileSync(plantedTemp, "utf8") === "sentinel temp");
ok("the temporary name the write used is gone", readdirSync(sourcesRoot).every((name) => !name.endsWith(".tmp") || name === "sources.json.tmp"));

// The coverage project replaces a link at its directory and reads a real one.
const coverageApp = appDir("coverage");
const coverageRoot = prepareBuildDir(coverageApp);
const externalCoverage = join(work, "external-coverage");
mkdirSync(externalCoverage);
writeFileSync(join(externalCoverage, "keep.txt"), "keep");
symlinkSync(externalCoverage, join(coverageRoot, "coverage"), "dir");
const coverageEntry = writeCoverageProject({
  appDir: coverageApp,
  app: { scripts: [{ module: true, path: join(coverageApp, "app.ts") }] },
} as unknown as AppBuild);
ok("the coverage project is written under a real coverage directory",
  coverageEntry !== null && !isLink(join(coverageRoot, "coverage")) && existsSync(join(coverageRoot, "coverage", "entry.ts")));
ok("the coverage directory the link named keeps its files",
  readFileSync(join(externalCoverage, "keep.txt"), "utf8") === "keep" && readdirSync(externalCoverage).length === 1);

// scriptc's types link: a link at node_modules is replaced, so the types link lands inside the
// build directory rather than in the directory the planted link named.
const typesApp = appDir("scriptc-types");
const typesRoot = prepareBuildDir(typesApp);
const externalModules = join(work, "external-node-modules");
mkdirSync(join(externalModules, "@scriptc"), { recursive: true });
writeFileSync(join(externalModules, "keep.txt"), "keep");
symlinkSync(externalModules, join(typesRoot, "node_modules"), "dir");
linkScriptcTypes(typesRoot);
ok("the node_modules link is replaced", !isLink(join(typesRoot, "node_modules")) && statSync(join(typesRoot, "node_modules")).isDirectory());
ok("the types link is made inside it", isLink(join(typesRoot, "node_modules", "@scriptc", "types")));
ok("the linked node_modules keeps its files",
  readFileSync(join(externalModules, "keep.txt"), "utf8") === "keep" && readdirSync(join(externalModules, "@scriptc")).length === 0);

// The same link, with the types link it holds already naming the SDK's own install: node_modules
// is replaced anyway, so nothing under the build directory keeps pointing outside it.
const typesTarget = installedPackage(ROOT, join("@scriptc", "types")) ?? join(ROOT, "node_modules", "@scriptc", "types");
const sameTypesApp = appDir("scriptc-types-same");
const sameTypesRoot = prepareBuildDir(sameTypesApp);
const plantedModules = join(work, "planted-modules");
mkdirSync(join(plantedModules, "@scriptc"), { recursive: true });
symlinkSync(typesTarget, join(plantedModules, "@scriptc", "types"), "dir");
symlinkSync(plantedModules, join(sameTypesRoot, "node_modules"), "dir");
linkScriptcTypes(sameTypesRoot);
ok("a node_modules link is replaced even when its types link already names the install",
  !isLink(join(sameTypesRoot, "node_modules")) && isLink(join(sameTypesRoot, "node_modules", "@scriptc", "types")));
ok("the planted modules directory keeps only what it had", readdirSync(join(plantedModules, "@scriptc")).length === 1);

// A fresh cache has no objects directory under it: preparing the host objects there makes it,
// rather than failing on the missing directory (a first `native dev` with a new cache).
const freshObjects = join(work, "fresh-cache", "dev-host", "objects");
ok("a fresh cache's host key is computed", hostBuildKey(freshObjects).length > 0);
if (process.platform === "darwin") {
  ok("the objects directory is made for it", statSync(freshObjects).isDirectory() && !isLink(freshObjects));
  const linkedObjectsTarget = join(work, "linked-objects-target");
  mkdirSync(linkedObjectsTarget);
  const linkedObjects = join(work, "linked-objects");
  symlinkSync(linkedObjectsTarget, linkedObjects, "dir");
  ok("a link at the objects directory is refused",
    /refusing to use/.test(refuses(() => hostBuildKey(linkedObjects))?.message ?? "") && readdirSync(linkedObjectsTarget).length === 0);
}

// An app reached through a link above it is accepted: macOS reaches /tmp and /var that way.
const realParent = join(work, "real-parent");
mkdirSync(join(realParent, "app"), { recursive: true });
writeFileSync(join(realParent, "app", "index.html"), MARKUP);
symlinkSync(realParent, join(work, "linked-parent"), "dir");
const throughLink = join(work, "linked-parent", "app");
const throughLinkRoot = prepareBuildDir(throughLink);
ok("an app under a linked parent is accepted",
  statSync(throughLinkRoot).isDirectory() && throughLinkRoot === join(throughLink, ".native"));
ok("its build directory resolves to the app's own", realpathSync(throughLinkRoot) === join(realpathSync(throughLink), ".native"));

// Removing a path: a dangling link goes, and a link on the way is unlinked itself, with the
// removal stopping there rather than recursing through it.
const removeApp = appDir("remove");
const removeRoot = prepareBuildDir(removeApp);
symlinkSync(join(work, "no-such-file"), join(removeRoot, "stale.json"));
removeBuildPath(removeRoot, join(removeRoot, "stale.json"));
ok("a dangling link is removed", !isPresent(join(removeRoot, "stale.json")));
const outsideDirForRemoval = join(work, "removal-target");
mkdirSync(outsideDirForRemoval);
writeFileSync(join(outsideDirForRemoval, "keep.txt"), "keep");
symlinkSync(outsideDirForRemoval, join(removeRoot, "linked-dir"), "dir");
removeBuildPath(removeRoot, join(removeRoot, "linked-dir", "inside.json"));
ok("a link on the way is unlinked itself", !isPresent(join(removeRoot, "linked-dir")));
ok("what it named keeps its files", readFileSync(join(outsideDirForRemoval, "keep.txt"), "utf8") === "keep");

// A tool's output: a link at the name is cleared before the tool writes, a real file is left for
// the tool to replace, and a directory goes.
const toolApp = appDir("tool-output");
const toolRoot = prepareBuildDir(toolApp);
const objectTarget = outside("host.o.target", "sentinel object");
symlinkSync(objectTarget, join(toolRoot, "host.o"));
clearToolOutput(toolRoot, join(toolRoot, "host.o"));
ok("a link at a tool's output is cleared", !isPresent(join(toolRoot, "host.o")));
ok("the link's target is untouched", readFileSync(objectTarget, "utf8") === "sentinel object");
writeFileSync(join(toolRoot, "kept.o"), "old bytes");
clearToolOutput(toolRoot, join(toolRoot, "kept.o"));
ok("a regular file is left for the tool", readFileSync(join(toolRoot, "kept.o"), "utf8") === "old bytes");
mkdirSync(join(toolRoot, "dir.o"));
writeFileSync(join(toolRoot, "dir.o", "x"), "x");
clearToolOutput(toolRoot, join(toolRoot, "dir.o"));
ok("a directory at the tool's output is cleared", !isPresent(join(toolRoot, "dir.o")));

// A workspace-linked dependency still vendors into src/deps, and the package it links to is read,
// never written.
const workspaceApp = appDir("workspace");
writeFileSync(join(workspaceApp, "app.ts"), `import { n } from "linked-pkg";\nexport const m = n + 1;\n`);
const linkedPackage = join(work, "packages", "linked-pkg");
mkdirSync(linkedPackage, { recursive: true });
writeFileSync(join(linkedPackage, "package.json"), JSON.stringify({ name: "linked-pkg", version: "1.0.0", type: "module", main: "index.js" }));
writeFileSync(join(linkedPackage, "index.js"), "export const n = 41;\n");
mkdirSync(join(workspaceApp, "node_modules"), { recursive: true });
symlinkSync(linkedPackage, join(workspaceApp, "node_modules", "linked-pkg"), "dir");
const workspaceRoot = prepareBuildDir(workspaceApp);
ensureBuildSubdir(workspaceRoot, "src");
const vendored = vendorSources(workspaceApp, join(workspaceRoot, "src"));
const vendoredCopy = vendored.get(realpathSync(join(linkedPackage, "index.js")));
ok("a linked dependency is vendored into src/deps",
  vendoredCopy !== undefined && vendoredCopy.startsWith(join(workspaceRoot, "src", "deps") + sep), vendoredCopy);
ok("the copy holds the package's source", vendoredCopy !== undefined && readFileSync(vendoredCopy, "utf8").includes("41"));
ok("the linked package itself is unchanged", readFileSync(join(linkedPackage, "index.js"), "utf8") === "export const n = 41;\n");

// The paths a build is handed are checked from their text alone: nothing outside the build
// directory is written, removed or traversed into.
const guardRoot = prepareBuildDir(appDir("guards"));
const outsideFile = join(work, "outside-write.json");
ok("a write outside the build directory is refused",
  /outside the build directory/.test(refuses(() => writeBuildFile(guardRoot, outsideFile, "x"))?.message ?? ""));
ok("a copy outside the build directory is refused",
  /outside the build directory/.test(refuses(() => copyIntoBuildDir(guardRoot, join(outsideFile), outsideFile))?.message ?? ""));
ok("a removal outside the build directory is refused",
  /outside the build directory/.test(refuses(() => removeBuildPath(guardRoot, outsideFile))?.message ?? ""));
ok("a traversal in a subdirectory path is refused",
  /not a path inside the build directory/.test(refuses(() => ensureBuildSubdir(guardRoot, "../escape"))?.message ?? ""));
ok("a rooted subdirectory path is refused",
  /not a path inside the build directory/.test(refuses(() => ensureBuildSubdir(guardRoot, join(work, "escape")))?.message ?? ""));
ok("nothing outside was written", !existsSync(outsideFile));

// ---------------------------------------------------------------------------
// An output path's ancestors: the directories between the app's own and the output belong to the
// project too. A link planted at one of them — `dist` when the build is told to write
// `dist/bin/hello` — must be refused before the build makes a directory, compiles, or publishes
// anything through it.

const linkTarget = join(work, "ancestor-outside");
mkdirSync(linkTarget, { recursive: true });
writeFileSync(join(linkTarget, "keep.txt"), "keep");

/** The error building `app` to `out` raised, or null when it built. */
async function buildError(app: string, out: string, dev: boolean): Promise<Error | null> {
  try {
    await build(app, out, dev);
    return null;
  } catch (error) {
    return error as Error;
  }
}

const chainApp = appDir("chain");
symlinkSync(linkTarget, join(chainApp, "dist"), "dir");
const chain = dirChain(join(chainApp, "dist", "bin"), chainApp);
const canonicalApp = realpathSync(chainApp);
ok("an output chain starts at the app's canonical directory", chain.root === canonicalApp);
ok("the link above the output is the component reported",
  linkedComponent(chain)?.path === join(canonicalApp, "dist") && linkedComponent(chain)?.link === true);
ok("making the chain refuses the link", makeChain(chain)?.path === join(canonicalApp, "dist"));
ok("nothing is created through the link", readdirSync(linkTarget).length === 1);

// Outside the app directory the walk starts at the volume's root and follows nothing but a system
// alias: a link at any component of the output's own path is reported, wherever it sits, so an
// existing directory above it cannot hide a link.
const outsideParent = join(work, "ancestor-parent");
mkdirSync(outsideParent, { recursive: true });
const outsideLink = join(work, "ancestor-link");
symlinkSync(outsideParent, outsideLink, "dir");
const outsideChain = dirChain(join(outsideLink, "nested"), null);
const outsideRoot = realpathSync(work);
ok("an external chain stops at the first link",
  outsideChain.root === outsideRoot && outsideChain.segments.join("/") === "ancestor-link/nested");
ok("the link on an external chain is the component reported",
  linkedComponent(outsideChain)?.path === join(outsideRoot, "ancestor-link") && linkedComponent(outsideChain)?.link === true);
ok("making the external chain refuses the link", makeChain(outsideChain)?.path === join(outsideRoot, "ancestor-link"));
ok("nothing is created through the external link", readdirSync(outsideParent).length === 0);

// A link whose target is a trusted directory is still an ordinary link: the walk follows a link
// only when its own spelling is a recognized alias, so a target that merely sits under the app,
// the working directory, home, or the temporary directory cannot authorize one.
const trustedTargetLink = join(work, "trusted-target-link");
symlinkSync(tmpdir(), trustedTargetLink, "dir");
const trustedTargetChain = dirChain(join(trustedTargetLink, "nested"), null);
ok("a link to a trusted directory is reported as a link",
  linkedComponent(trustedTargetChain)?.path === join(outsideRoot, "trusted-target-link") &&
  linkedComponent(trustedTargetChain)?.link === true,
  JSON.stringify(trustedTargetChain));

// A link that resolves nowhere, or to itself, is a link the walk reports: reading the path never
// throws the link error a followed `stat` would.
const danglingLink = join(work, "dangling-link");
symlinkSync(join(work, "missing-target"), danglingLink, "dir");
const danglingChain = dirChain(join(danglingLink, "out"), null);
ok("a dangling external link is reported as a link",
  linkedComponent(danglingChain)?.path === join(outsideRoot, "dangling-link") && linkedComponent(danglingChain)?.link === true);
const loopA = join(work, "loop-a");
const loopB = join(work, "loop-b");
symlinkSync(loopB, loopA, "dir");
symlinkSync(loopA, loopB, "dir");
const loopingChain = dirChain(join(loopA, "out"), null);
ok("a looping external link is reported as a link",
  linkedComponent(loopingChain)?.path === join(outsideRoot, "loop-a") && linkedComponent(loopingChain)?.link === true);

// A fresh dev build refuses the link, whether the directory below it exists or the build would
// create it.
const freshApp = appDir("fresh-linked-ancestor");
mkdirSync(join(linkTarget, "bin"), { recursive: true });
writeFileSync(join(linkTarget, "bin", "keep.txt"), "keep");
symlinkSync(linkTarget, join(freshApp, "dist"), "dir");
const freshError = await buildError(freshApp, join(freshApp, "dist", "bin", "hello"), true);
ok("a dev build refuses a linked ancestor directory",
  freshError !== null && /symbolic link, not a directory/.test(freshError.message), freshError?.message);
ok("it writes nothing through the link",
  !existsSync(join(linkTarget, "bin", "hello")) && readFileSync(join(linkTarget, "bin", "keep.txt"), "utf8") === "keep");

const missingApp = appDir("linked-ancestor-missing");
symlinkSync(linkTarget, join(missingApp, "dist"), "dir");
const missingError = await buildError(missingApp, join(missingApp, "dist", "created", "hello"), true);
ok("creating the output's directories refuses a linked ancestor",
  missingError !== null && /symbolic link, not a directory/.test(missingError.message), missingError?.message);
ok("no directory was created through the link", !existsSync(join(linkTarget, "created")));

// A link at the output's own directory, with a real directory above it, is refused the same way.
const parentApp = appDir("linked-output-parent");
mkdirSync(join(parentApp, "dist"));
symlinkSync(linkTarget, join(parentApp, "dist", "bin"), "dir");
const parentError = await buildError(parentApp, join(parentApp, "dist", "bin", "hello"), true);
ok("a link at the output's own directory is refused",
  parentError !== null && /symbolic link, not a directory/.test(parentError.message), parentError?.message);
ok("its target keeps its files",
  readFileSync(join(linkTarget, "keep.txt"), "utf8") === "keep" && !existsSync(join(linkTarget, "hello")));

// An `-o` path outside the app directory goes through the same walk: a link on that path is
// refused before the compiler runs, and nothing is written through it.
const externalApp = appDir("external-linked-output");
const externalVictim = join(work, "external-victim");
mkdirSync(externalVictim, { recursive: true });
writeFileSync(join(externalVictim, "keep.txt"), "keep");
const externalOut = join(work, "external-out-link");
symlinkSync(externalVictim, externalOut, "dir");
const externalError = await buildError(externalApp, join(externalOut, "bin", "hello"), true);
ok("a dev build to an external linked ancestor is refused",
  externalError !== null && /symbolic link, not a directory/.test(externalError.message), externalError?.message);
ok("the external build writes nothing through the link",
  readdirSync(externalVictim).sort().join(",") === "keep.txt");
const externalReleaseError = await buildError(externalApp, join(externalOut, "bin", "hello"), false);
ok("a release build to an external linked ancestor is refused",
  externalReleaseError !== null && /symbolic link, not a directory/.test(externalReleaseError.message), externalReleaseError?.message);
ok("the external release build writes nothing through the link",
  readdirSync(externalVictim).sort().join(",") === "keep.txt");

// An `-o` path that spells a link to the app's own directory: the target is a trusted directory,
// but the link's spelling is not a recognized alias, so the walk refuses it before anything is
// written through it.
const aliasApp = appDir("alias-target-output");
const aliasLink = join(work, "alias-to-app");
symlinkSync(aliasApp, aliasLink, "dir");
const aliasError = await buildError(aliasApp, join(aliasLink, "bin", "hello"), true);
ok("a dev build to a link naming a trusted directory is refused",
  aliasError !== null && /symbolic link, not a directory/.test(aliasError.message), aliasError?.message);
ok("it writes nothing into the app through the link", !existsSync(join(aliasApp, "bin")));

// A release build checks the same chain — the executable's directory, and the resources directory
// beside it — before anything is compiled or packaged.
const releaseApp = appDir("release-linked-ancestor");
symlinkSync(linkTarget, join(releaseApp, "dist"), "dir");
const releaseError = await buildError(releaseApp, join(releaseApp, "dist", "bin", "hello"), false);
ok("a release build refuses a linked ancestor before it compiles",
  releaseError !== null && /symbolic link, not a directory/.test(releaseError.message), releaseError?.message);
ok("the release build wrote nothing through it",
  !existsSync(join(linkTarget, "hello")) && !existsSync(join(linkTarget, "bin", "hello")) &&
  readdirSync(linkTarget).sort().join(",") === "bin,keep.txt" &&
  readFileSync(join(linkTarget, "keep.txt"), "utf8") === "keep");

// A build answered from the cache checks the chain too: the reuse path installs the stored
// executable and its bundle, so it must refuse the link before writing either.
const savedCacheDir = process.env["NATIVE_CACHE_DIR"];
const savedNoCache = process.env["NATIVE_NO_CACHE"];
process.env["NATIVE_CACHE_DIR"] = mkdtempSync(join(work, "cache-"));
delete process.env["NATIVE_NO_CACHE"];
try {
  const cachedApp = appDir("cached-linked-ancestor");
  const cachedOut = join(cachedApp, "dist", "bin", "hello");
  const cachedKey = fastKey({ appDir: cachedApp, out: cachedOut, dev: true, packaged: false, root: ROOT, input: join(cachedApp, "index.html") });
  const cachedBin = join(work, "cached-bin");
  writeFileSync(cachedBin, "#!/bin/sh\ntrue\n");
  chmodSync(cachedBin, 0o755);
  const cache = BuildCache.open();
  cache!.save({ key: programKey(cachedKey, new Map()), fast: cachedKey, out: cachedOut, dev: true,
    bin: cachedBin, summary: "", stderr: "", diagnostics: "", files: new Map() });
  ok("the cached build has an entry to answer from", cache!.lookupFast(cachedKey) !== null);
  symlinkSync(linkTarget, join(cachedApp, "dist"), "dir");
  const cachedError = await buildError(cachedApp, cachedOut, true);
  ok("a cached build refuses a linked ancestor",
    cachedError !== null && /symbolic link, not a directory/.test(cachedError.message), cachedError?.message);
  ok("the cached build restores nothing through it",
    !existsSync(join(linkTarget, "bin", "hello")) && readFileSync(join(linkTarget, "keep.txt"), "utf8") === "keep");
} finally {
  if (savedCacheDir === undefined) delete process.env["NATIVE_CACHE_DIR"];
  else process.env["NATIVE_CACHE_DIR"] = savedCacheDir;
  if (savedNoCache !== undefined) process.env["NATIVE_NO_CACHE"] = savedNoCache;
}

// A cached release build writes its page tables through the same checked writer a fresh build
// uses: the tables directory is made one name at a time, and a link planted at it is refused
// rather than followed into the directory it names.
const pageWork = join(work, "page-tables");
const pageEntry = join(pageWork, "entry");
mkdirSync(pageEntry, { recursive: true });
writeFileSync(join(pageEntry, "page.json"), '{"page":1}\n');
const pageBundle = join(pageWork, "page.app");
const pageTables = join(pageBundle, "Contents", "Resources", ".native");
mkdirSync(pageTables, { recursive: true });
const pageCache = new BuildCache(join(pageWork, "cache"));
const pageSource = { dir: pageEntry } as CacheEntry;
ok("cached page tables are written into the bundle",
  pageCache.restorePage(pageSource, join(pageTables, "page.json"), pageBundle) &&
  readFileSync(join(pageTables, "page.json"), "utf8") === '{"page":1}\n');
const pageOutside = join(pageWork, "page-outside");
mkdirSync(pageOutside);
rmSync(pageTables, { recursive: true, force: true });
symlinkSync(pageOutside, pageTables, "dir");
const pageError = refuses(() => pageCache.restorePage(pageSource, join(pageTables, "page.json"), pageBundle));
ok("cached page tables refuse a linked tables directory",
  pageError !== null && /symbolic link, not a directory/.test(pageError.message), pageError?.message);
ok("cached page tables write nothing through the link", readdirSync(pageOutside).length === 0);

// A real dev build through the build directory: the page's build writes its generated modules
// through the same paths, with a link planted at each of their names and at src.
const buildApp = appDir("build");
const buildRoot = prepareBuildDir(buildApp);
const buildExternalSrc = join(work, "build-external-src");
mkdirSync(buildExternalSrc);
writeFileSync(join(buildExternalSrc, "keep.ts"), "keep");
symlinkSync(buildExternalSrc, join(buildRoot, "src"), "dir");
const buildTargets = new Map<string, string>();
for (const name of ["package.json", "gen.ts", "boot.ts", "tsconfig.json", "entry.ts", "dom-globals.ts"]) {
  const target = outside(`build-${name}.txt`, `sentinel ${name}`);
  symlinkSync(target, join(buildRoot, name));
  buildTargets.set(name, target);
}
const stub = join(work, "stub-scriptc");
writeFileSync(stub, "#!/bin/sh\nexit 1\n");
chmodSync(stub, 0o755);
const previousScriptc = process.env["NATIVE_SCRIPTC"];
const previousNoCache = process.env["NATIVE_NO_CACHE"];
process.env["NATIVE_SCRIPTC"] = stub;
process.env["NATIVE_NO_CACHE"] = "1";
try {
  await build(buildApp, null, true);
} catch {
  // The stub compiler refuses; what the build wrote before it is what this reads.
}
try {
  // A nested output with no link on the way is built as any other: the build makes its
  // directories, one real component at a time, and refuses none of them.
  await build(buildApp, join(buildApp, "dist", "bin", "hello"), true);
} catch {
  // The stub compiler refuses this build too.
} finally {
  if (previousScriptc === undefined) delete process.env["NATIVE_SCRIPTC"];
  else process.env["NATIVE_SCRIPTC"] = previousScriptc;
  if (previousNoCache === undefined) delete process.env["NATIVE_NO_CACHE"];
  else process.env["NATIVE_NO_CACHE"] = previousNoCache;
}
ok("the build replaced the link at src", !isLink(join(buildRoot, "src")) && existsSync(join(buildRoot, "src", "app.ts")));
ok("the build's own sources are not the linked directory's", !existsSync(join(buildExternalSrc, "app.ts")) && readFileSync(join(buildExternalSrc, "keep.ts"), "utf8") === "keep");
for (const [name, target] of buildTargets) {
  ok(`the build wrote a real ${name}`, !isLink(join(buildRoot, name)));
  ok(`the build left the link's target for ${name} untouched`, readFileSync(target, "utf8") === `sentinel ${name}`);
}
ok("entry.ts names boot.ts", readFileSync(join(buildRoot, "entry.ts"), "utf8").includes(`"./boot.ts"`));
ok("package.json is the ES module marker", readFileSync(join(buildRoot, "package.json"), "utf8") === '{ "type": "module" }\n');

// The nested output's directories were made by the build before the compiler was asked to run.
ok("a nested output's directories are created",
  statSync(join(buildApp, "dist", "bin")).isDirectory() && !isLink(join(buildApp, "dist")) && !isLink(join(buildApp, "dist", "bin")));

// A staging directory is this build's own only while the output's directory and the scratch both
// still carry the identities recorded before the compiler ran. A directory that replaced either
// one, or a link to the recorded scratch, is neither published from nor removed by a cleanup.
const stagingApp = appDir("staging-identity");
// The host objects are seeded from the build's own plan, keyed as the build keys them: these
// builds must reach the compiler stub, and compiling a host is not what they test.
const stagingBuildDir = prepareBuildDir(stagingApp);
const stagingHostObjects = hostSources(join(ROOT, "host"))
  .map((source) => join(stagingBuildDir, basename(source).replace(/\.(m|c|cpp)$/, ".o")));
for (const object of stagingHostObjects) writeFileSync(object, "");
writeFileSync(stagingHostObjects[0] + ".key", hostBuildKey(stagingBuildDir));

const stagingOut = (name: string): { out: string; exe: string; scratch: string } => {
  const out = join(stagingApp, "staging", name, "hello");
  const exe = outputPaths(out, false).executable;
  return { out, exe, scratch: scriptcScratchDir(exe) };
};

/** A stub compiler: a shell script that runs `body` where the real scriptc would run, with the
 *  output path it was asked for in `out`, and then exits with `status`. */
function stubCompiler(name: string, body: string, status = 0): string {
  const file = join(work, name);
  writeFileSync(file, [
    "#!/bin/sh",
    'out=""',
    'while [ $# -gt 0 ]; do',
    '  if [ "$1" = "-o" ]; then out="$2"; fi',
    "  shift",
    "done",
    "# Only ever act on the absolute output path a build hands the compiler.",
    'case "$out" in /*) ;; *) exit 1;; esac',
    body,
    `exit ${status}`,
    "",
  ].join("\n"));
  chmodSync(file, 0o755);
  return file;
}

/** The error a build with `compiler` raises, or null when it builds; the cache is off, so the
 *  build always reaches the compiler. */
async function buildWith(compiler: string, app: string, out: string): Promise<Error | null> {
  const previousScriptc = process.env["NATIVE_SCRIPTC"];
  const previousNoCache = process.env["NATIVE_NO_CACHE"];
  process.env["NATIVE_SCRIPTC"] = compiler;
  process.env["NATIVE_NO_CACHE"] = "1";
  try {
    return await buildError(app, out, true);
  } finally {
    if (previousScriptc === undefined) delete process.env["NATIVE_SCRIPTC"];
    else process.env["NATIVE_SCRIPTC"] = previousScriptc;
    if (previousNoCache === undefined) delete process.env["NATIVE_NO_CACHE"];
    else process.env["NATIVE_NO_CACHE"] = previousNoCache;
  }
}

// A compiler that replaces its staging directory before it exits: publishing from the replacement
// is refused, and the replacement survives the cleanup that runs after the refusal.
const replaced = stagingOut("replaced");
const replacedStub = stubCompiler("stub-replaced-staging", [
  'dir=$(dirname "$out")',
  'mv "$dir" "$dir-moved"',
  'mkdir -p "$dir"',
  'printf "sentinel" > "$dir/keep.txt"',
].join("\n"));
const replacedError = await buildWith(replacedStub, stagingApp, replaced.out);
ok("a build refuses a staging directory replaced while the compiler ran",
  replacedError !== null && /staging directory changed while the build ran/.test(replacedError.message), replacedError?.message);
ok("the replaced staging directory survives the build", existsSync(join(replaced.scratch, "keep.txt")));
ok("nothing is published from the replacement", !existsSync(replaced.exe));

// The same replacement when the compiler itself fails: the failure cleanup must not remove it.
const failedStaging = stagingOut("failed");
const failedStub = stubCompiler("stub-failed-staging", [
  'dir=$(dirname "$out")',
  'mv "$dir" "$dir-moved"',
  'mkdir -p "$dir"',
  'printf "sentinel" > "$dir/keep.txt"',
].join("\n"), 1);
const failedStagingError = await buildWith(failedStub, stagingApp, failedStaging.out);
ok("a failed compile leaves a staging directory that replaced its own alone",
  failedStagingError !== null && /scriptc build failed/.test(failedStagingError.message) &&
  existsSync(join(failedStaging.scratch, "keep.txt")),
  failedStagingError?.message);

// A link at the staging name that resolves to the directory the build recorded: `lstat` refuses
// the link before the identity comparison, so the compiler's output is not published through it.
const linkedStaging = stagingOut("linked");
const linkedStub = stubCompiler("stub-linked-staging", [
  'dir=$(dirname "$out")',
  'name=$(basename "$out")',
  'mv "$dir" "$dir-moved"',
  'ln -s "$dir-moved" "$dir"',
  'printf "sentinel" > "$dir-moved/keep.txt"',
  'printf "#!/bin/sh\\ntrue\\n" > "$dir-moved/$name"',
  'chmod +x "$dir-moved/$name"',
].join("\n"));
const linkedStagingError = await buildWith(linkedStub, stagingApp, linkedStaging.out);
ok("a link at the staging directory is refused",
  linkedStagingError !== null && /staging directory changed while the build ran/.test(linkedStagingError.message), linkedStagingError?.message);
ok("the directory the link names keeps its files", existsSync(join(`${linkedStaging.scratch}-moved`, "keep.txt")));
ok("the executable behind the link is not published", !existsSync(linkedStaging.exe));

// A directory that replaced the output's own directory, holding a directory at the scratch name:
// the output-parent identity is required too, so the cleanup leaves it alone.
const replacedParent = stagingOut("parent");
const replacedParentStub = stubCompiler("stub-replaced-parent", [
  'dir=$(dirname "$out")',
  'name=$(basename "$dir")',
  'up=$(dirname "$dir")',
  'mv "$up" "$up-build"',
  'mkdir -p "$up/$name"',
  'printf "sentinel" > "$up/$name/keep.txt"',
].join("\n"), 1);
const replacedParentError = await buildWith(replacedParentStub, stagingApp, replacedParent.out);
ok("a failed compile leaves a directory that replaced the output's directory alone",
  replacedParentError !== null && /scriptc build failed/.test(replacedParentError.message) &&
  existsSync(join(dirname(replacedParent.scratch), basename(replacedParent.scratch), "keep.txt")),
  replacedParentError?.message);

// Packaging never sweeps a scratch directory. The pre-compile, cache and page-only paths remove a
// stale scratch explicitly before publishing; a fresh build's cleanup is identity-gated, so a
// directory that check deliberately left alone (an unowned replacement) must survive installBundle.
const packageApp = appDir("packaging-no-sweep");
const packageOut = join(packageApp, "bin", "hello");
mkdirSync(dirname(packageOut), { recursive: true });
const packagePaths = outputPaths(packageOut, false);
const packageScratch = scriptcScratchDir(packagePaths.executable);
mkdirSync(packageScratch, { recursive: true });
writeFileSync(join(packageScratch, "keep.txt"), "keep");
installBundle(packagePaths, packagePaths.executable, "hello", [], null, packageApp);
ok("packaging leaves a scratch directory it did not make",
  existsSync(join(packageScratch, "keep.txt")), readdirSync(dirname(packageOut)).join(","));

// The identity pair a build checks is the one it recorded, not a value a later observation of the
// same path overwrites: an overlapping emit for one output cannot lend a check the directory it
// saw, which may be a replacement the first build never checked.
const ownershipApp = appDir("ownership-per-invocation");
const ownershipOut = join(ownershipApp, "bin", "hello");
const ownershipPaths = outputPaths(ownershipOut, false);
const firstOwnership = ensureOutputDir(ownershipApp, ownershipOut);
ok("the output's directory is recorded", firstOwnership !== null);
const ownershipParent = dirname(ownershipOut);
renameSync(ownershipParent, `${ownershipParent}-moved`);
mkdirSync(ownershipParent, { recursive: true });
const secondOwnership = ensureOutputDir(ownershipApp, ownershipOut);
ok("a second observation sees the replacement directory",
  firstOwnership !== null && secondOwnership !== null &&
  (firstOwnership.dev !== secondOwnership.dev || firstOwnership.ino !== secondOwnership.ino),
  JSON.stringify({ firstOwnership, secondOwnership }));
ok("a check uses its own observation, not a later one for the same path",
  /directory changed/.test(refuses(() => revalidateOutput(ownershipPaths, ownershipOut, ownershipApp, firstOwnership))?.message ?? ""));
ok("a check against the directory it just observed passes",
  refuses(() => revalidateOutput(ownershipPaths, ownershipOut, ownershipApp, secondOwnership)) === null);

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall passed");
