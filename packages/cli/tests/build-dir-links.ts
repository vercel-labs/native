// The `.native` build directory: nothing a project can plant there aims a build's write at
// another directory. A link at the directory itself is refused before anything is written, a link
// at a file or a subdirectory name is replaced rather than followed, a temporary name is never
// predictable, and an app reached through a link above it (macOS `/tmp`, `/var`) still builds.
//   node tests/build-dir-links.ts

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { clearToolOutput, copyIntoBuildDir, ensureBuildSubdir, prepareBuildDir, removeBuildPath, writeBuildFile } from "../compiler/build-dir.ts";
import { build, hostBuildKey, linkScriptcTypes, vendorSources, writeDevData, writeProjectTsconfig } from "../compiler/build.ts";
import { readBuildRecord, readLastManifest, writeBuildRecord, writeManifest } from "../compiler/cache.ts";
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

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall passed");
