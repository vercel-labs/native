// The build cache: a build whose inputs all match one an earlier build stored reuses that
// build's executable, an edit changes the key, and a stored entry restores the executable,
// the dev tables and the manifest of every module.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { BuildCache, changedModules, fastKey, forgetCacheIdentities, moduleName, programIdentity, programKey, programManifest, readBuildRecord, runtimeDataFileNames, sdkDigest, summarizeModules, writeBuildRecord } from "../compiler/cache.ts";
import { build, outputPaths, pageDataPath, writePageData } from "../compiler/build.ts";
import { clearBundleDir, copyBundle, installRuntimeDataFile, removeStaleRuntimeLinks } from "../compiler/bundle.ts";
import { writeUpdateConfig } from "../compiler/updates.ts";
import { ELEMENT_SET_FILE } from "../compiler/element-set.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

const work = mkdtempSync(join(tmpdir(), "native-cache-"));
process.env["NATIVE_CACHE_DIR"] = join(work, "cache");
delete process.env["NATIVE_NO_CACHE"];

const appDir = join(work, "app");
mkdirSync(appDir, { recursive: true });
const markup = `<!doctype html>
<html><head><meta name="native-window" content="width=120, height=80"></head>
<body><p id="p">text</p><script type="module" src="app.ts"></script></body></html>
`;
writeFileSync(join(appDir, "index.html"), markup);
writeFileSync(join(appDir, "app.ts"), `document.getElementById("p")!.textContent = "one";\n`);
const output = join(work, "out", "app");
// A bundled build carries the app metadata, so its key is the packaged one.
const options = { appDir, out: output, dev: false, packaged: true, root: ROOT, input: join(appDir, "index.html") };

// The same inputs name the same build, and any input the build reads names another one.
const first = fastKey(options);
ok("the same inputs share a key", first === fastKey(options));
writeFileSync(join(appDir, "app.ts"), `document.getElementById("p")!.textContent = "two";\n`);
const edited = fastKey(options);
ok("an edited module changes the key", edited !== first);

mkdirSync(join(appDir, "node_modules", "tiny"), { recursive: true });
writeFileSync(join(appDir, "node_modules", "tiny", "index.js"), "export const n = 1;\n");
const withDep = fastKey(options);
writeFileSync(join(appDir, "node_modules", "tiny", "index.js"), "export const n = 22;\n");
ok("a changed installed dependency changes the key", fastKey(options) !== withDep);

ok("dev and release builds don't share a key", fastKey({ ...options, dev: true }) !== fastKey(options));

// The SDK's own sources are part of the key: editing the runtime or the host invalidates it.
const sdkCopy = join(work, "sdk");
for (const dir of ["runtime", "shared", "host"]) mkdirSync(join(sdkCopy, dir), { recursive: true });
writeFileSync(join(sdkCopy, "runtime", "dom.ts"), "export const n = 1;\n");
writeFileSync(join(sdkCopy, "shared", "props.ts"), "export const p = 1;\n");
writeFileSync(join(sdkCopy, "host", "linux.c"), "int main(void) { return 0; }\n");
const sdkBefore = sdkDigest(sdkCopy);
writeFileSync(join(sdkCopy, "runtime", "dom.ts"), "export const n = 2;\n");
ok("editing the runtime changes the SDK digest", sdkDigest(sdkCopy) !== sdkBefore);

// A build's own output, inside the app directory, is not one of its inputs.
const defaultOut = join(appDir, "app");
const beforeOutput = fastKey({ ...options, out: defaultOut });
writeFileSync(defaultOut, "a previous build");
ok("a build's own output is not an input", fastKey({ ...options, out: defaultOut }) === beforeOutput);

// A stored entry restores its executable, and the dev tables beside it.
const cache = BuildCache.open();
ok("the cache opens where NATIVE_CACHE_DIR points", cache !== null && cache.root === join(work, "cache"));
const fakeBin = join(work, "fake-bin");
writeFileSync(fakeBin, "#!/bin/sh\necho restored\n");
chmodSync(fakeBin, 0o755);
const devData = join(work, "dev.json");
writeFileSync(devData, '{"page":1}');
const current = fastKey(options);
const key = programKey(current, new Map([["src/app.ts", "a"]]));
cache!.save({
  key,
  fast: current,
  out: output,
  dev: true,
  bin: fakeBin,
  devData,
  summary: "1 node, 0 rules (0 conditional, 0 dead removed)",
  stderr: "",
  diagnostics: "",
  files: new Map([["src/app.ts", "a"], ["gen.ts", "b"]]),
});
const hit = cache!.lookupFast(current);
ok("a fast key finds the stored build", hit !== null && hit.key === key);
ok("the entry remembers its module manifest", hit !== null && hit.files.get("gen.ts") === "b");

const restored = join(work, "out", "restored");
cache!.restore(hit!, restored, join(appDir, ".native", "dev.json"));
ok("the executable is restored", existsSync(restored));
ok("the dev tables are restored beside the app", readFileSync(join(appDir, ".native", "dev.json"), "utf8") === '{"page":1}');
ok("the restored executable runs", readFileSync(restored, "utf8").includes("restored"));

// A temporary name a plant could predict is not used: the cached executable is copied in a fresh
// directory, so a link planted at the old pid-based name overwrites nothing.
if (process.platform !== "win32") {
  const target = join(work, "out", "restored-planted");
  const externalRestore = join(work, "external-restore.txt");
  writeFileSync(externalRestore, "external");
  symlinkSync(externalRestore, `${target}.native-${process.pid}`, "file");
  cache!.restore(hit!, target, null);
  ok("a planted cache restore temp link is not followed",
    readFileSync(externalRestore, "utf8") === "external" && readFileSync(target, "utf8").includes("restored"));
}

// Replacing a bundle's files keeps the runtime's data files: a symbolic link beside the
// executable names each one, and a page-only build runs no compiler to put it back.
const bundleDir = join(work, "bundle");
mkdirSync(bundleDir, { recursive: true });
writeFileSync(join(bundleDir, "icudt78l.dat"), "icu data");
writeFileSync(join(bundleDir, "stale.txt"), "old");
mkdirSync(join(bundleDir, "nested", "deeper"), { recursive: true });
writeFileSync(join(bundleDir, "nested", "deeper", "old.txt"), "old");
const asset = join(work, "asset.txt");
writeFileSync(asset, "new");
copyBundle([{ source: asset, dest: "asset.txt" }], bundleDir, ["icudt78l.dat"]);
ok("a bundle rebuild keeps the runtime data file", readFileSync(join(bundleDir, "icudt78l.dat"), "utf8") === "icu data");
ok("a bundle rebuild removes the file it replaced", !existsSync(join(bundleDir, "stale.txt")));
ok("a bundle rebuild removes a nested directory", !existsSync(join(bundleDir, "nested")));
ok("a bundle rebuild copies the app's files", readFileSync(join(bundleDir, "asset.txt"), "utf8") === "new");
// The runtime's data files (ICU's icudt78l.dat) travel with the entry: an Intl program answered
// from the cache has to put them where its runtime reads them, without a compiler run.
const dataFile = join(work, "icudt78l.dat");
writeFileSync(dataFile, "icu data");
const dataFast = `${current}-data`;
cache!.save({ key: programKey(current, new Map([["src/app.ts", "d"]])), fast: dataFast, out: output, dev: false,
  bin: fakeBin, data: [dataFile], summary: "", stderr: "", diagnostics: "", files: new Map() });
const dataHit = cache!.lookupFast(dataFast);
const restoredData = dataHit === null ? null : cache!.restoreData(dataHit);
ok("a runtime data file round-trips through the cache",
  restoredData !== null && readFileSync(join(restoredData!, "icudt78l.dat"), "utf8") === "icu data");
if (restoredData !== null) rmSync(restoredData, { recursive: true, force: true });

// The cleanup never follows a symbolic link: a linked resources path is removed itself and
// replaced, a linked entry inside it is unlinked rather than recursed through, and a directory
// that resolves outside the build's output is refused. An untrusted project can plant these.
if (process.platform !== "win32") {
  const linkedAsset = join(work, "linked-asset.txt");
  writeFileSync(linkedAsset, "asset");

  const target = join(work, "bundle-target");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "keep.txt"), "outside");
  const link = join(work, "bundle-link");
  symlinkSync(target, link, "dir");
  copyBundle([{ source: linkedAsset, dest: "asset.txt" }], link);
  ok("a linked bundle directory is replaced, not followed",
    existsSync(join(target, "keep.txt")) && !lstatSync(link).isSymbolicLink() &&
    readFileSync(join(link, "asset.txt"), "utf8") === "asset");

  const outer = join(work, "bundle-outer");
  mkdirSync(outer, { recursive: true });
  const outside = join(work, "bundle-outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "keep.txt"), "outside");
  symlinkSync(outside, join(outer, "sub"), "dir");
  copyBundle([{ source: linkedAsset, dest: "asset.txt" }], outer);
  ok("a linked directory inside the bundle is unlinked, not emptied",
    existsSync(join(outside, "keep.txt")) && !existsSync(join(outer, "sub")) &&
    readFileSync(join(outer, "asset.txt"), "utf8") === "asset");

  const root = join(work, "bundle-root");
  mkdirSync(root, { recursive: true });
  const elsewhere = join(work, "bundle-elsewhere", "resources");
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, "keep.txt"), "outside");
  let refused = false;
  try {
    copyBundle([{ source: linkedAsset, dest: "asset.txt" }], elsewhere, [], root);
  } catch {
    refused = true;
  }
  ok("a directory outside the output root is refused",
    refused && existsSync(join(elsewhere, "keep.txt")) && !existsSync(join(elsewhere, "asset.txt")));

  // A dangling link beside the executable is removed only when it pointed into the bundle's
  // resources; an unrelated link there is left alone.
  const beside2 = join(work, "stale-beside");
  const resources2 = join(work, "stale-resources");
  mkdirSync(beside2, { recursive: true });
  mkdirSync(resources2, { recursive: true });
  writeFileSync(join(resources2, "keep.dat"), "kept");
  symlinkSync(join("..", "stale-resources", "gone.dat"), join(beside2, "gone.dat"), "file");
  symlinkSync(join("..", "stale-resources", "keep.dat"), join(beside2, "keep.dat"), "file");
  symlinkSync("/nonexistent-elsewhere", join(beside2, "unrelated"), "file");
  removeStaleRuntimeLinks(beside2, resources2);
  const linkAt = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  ok("a stale link into the resources is removed", !linkAt(join(beside2, "gone.dat")));
  ok("a live link into the resources is kept", linkAt(join(beside2, "keep.dat")));
  ok("an unrelated link beside the executable is kept", linkAt(join(beside2, "unrelated")));

  // A runtime data copy uses a fresh directory beside the destination: a planted pid-based
  // temporary link is not followed, and a destination that is a link is refused.
  const dataRoot = join(work, "data-root");
  mkdirSync(dataRoot, { recursive: true });
  const dataFrom = join(work, "data-from");
  writeFileSync(dataFrom, "payload");
  const dataTo = join(dataRoot, "icudt78l.dat");
  const externalData = join(work, "external-data.txt");
  writeFileSync(externalData, "external");
  symlinkSync(externalData, `${dataTo}.native-${process.pid}`, "file");
  installRuntimeDataFile(dataFrom, dataTo, dataRoot);
  ok("a planted runtime data temp link is not followed",
    readFileSync(externalData, "utf8") === "external" && readFileSync(dataTo, "utf8") === "payload");
  ok("the runtime data source is consumed", !existsSync(dataFrom));
  const dataFrom2 = join(work, "data-from-2");
  writeFileSync(dataFrom2, "payload");
  let refusedData = false;
  try {
    installRuntimeDataFile(dataFrom2, externalData, dataRoot);
  } catch {
    refusedData = true;
  }
  ok("a linked runtime data destination is refused",
    refusedData && readFileSync(externalData, "utf8") === "external");

  // Page-table writes: a planted temporary link is not followed, and a linked tables directory
  // is refused instead of written through.
  const pageRes = join(work, "page-res");
  mkdirSync(join(pageRes, ".native"), { recursive: true });
  const externalPage = join(work, "external-page.txt");
  writeFileSync(externalPage, "external");
  symlinkSync(externalPage, join(pageRes, ".native", "page.json.tmp"), "file");
  writePageData(pageRes, { tables: { planted: 1 } } as unknown as Parameters<typeof writePageData>[1], pageRes);
  ok("a planted page-table temp link is not followed", readFileSync(externalPage, "utf8") === "external");
  ok("the page tables are written", JSON.parse(readFileSync(pageDataPath(pageRes), "utf8")).planted === 1);

  const badPageRes = join(work, "page-bad");
  mkdirSync(badPageRes, { recursive: true });
  const outsideTables = join(work, "outside-tables");
  mkdirSync(outsideTables, { recursive: true });
  symlinkSync(outsideTables, join(badPageRes, ".native"), "dir");
  const buildUrl = pathToFileURL(join(ROOT, "compiler", "build.ts")).href;
  const childRun = spawnSync(process.execPath, ["-e",
    `import { writePageData } from ${JSON.stringify(buildUrl)}; writePageData(${JSON.stringify(badPageRes)}, { tables: {} });`],
    { encoding: "utf8" });
  ok("a linked page-tables directory is refused", childRun.status !== 0 && readdirSync(outsideTables).length === 0);

  // A cleanup keeps only the regular files it is told to keep: a directory or a link planted at
  // a kept name goes with everything else, so a kept name cannot carry a link into a later write.
  const keepDir = join(work, "keep-dir");
  mkdirSync(join(keepDir, ".native"), { recursive: true });
  const keepExternal = join(work, "keep-external.txt");
  writeFileSync(keepExternal, "external");
  symlinkSync(keepExternal, join(keepDir, ".native", "update.json.tmp"), "file");
  writeFileSync(join(keepDir, "icudt78l.dat"), "data");
  symlinkSync(keepExternal, join(keepDir, "linked.dat"), "file");
  clearBundleDir(keepDir, [".native", "icudt78l.dat", "linked.dat"], keepDir);
  ok("a kept name that is a directory is removed",
    !existsSync(join(keepDir, ".native")) && readFileSync(keepExternal, "utf8") === "external");
  ok("a kept name that is a link is unlinked",
    !existsSync(join(keepDir, "linked.dat")) && readFileSync(keepExternal, "utf8") === "external");
  ok("a kept regular file survives the clean", readFileSync(join(keepDir, "icudt78l.dat"), "utf8") === "data");

  // The update config is written through a fresh exclusive name in a real directory: a planted
  // update.json.tmp link cannot redirect it, and a linked tables directory is refused.
  const updateRes = join(work, "update-res");
  const updateManifest = join(work, "update-app.webmanifest");
  const updateHtml = join(work, "update-app.html");
  writeFileSync(updateManifest, JSON.stringify({ name: "Up", version: "2.0.0", update_url: "https://example.com/u.json" }));
  writeFileSync(updateHtml, `<!doctype html><html><head><link rel="manifest" href="update-app.webmanifest"></head><body></body></html>`);
  mkdirSync(join(updateRes, ".native"), { recursive: true });
  const updateOutside = join(work, "update-external.txt");
  writeFileSync(updateOutside, "external");
  symlinkSync(updateOutside, join(updateRes, ".native", "update.json.tmp"), "file");
  const updateConfig = writeUpdateConfig(updateRes, updateHtml);
  ok("a planted update temp link is not followed", readFileSync(updateOutside, "utf8") === "external");
  ok("the update config is written",
    updateConfig !== null && JSON.parse(readFileSync(join(updateRes, ".native", "update.json"), "utf8")).version === "2.0.0");

  const linkedUpdateRes = join(work, "update-linked");
  mkdirSync(linkedUpdateRes, { recursive: true });
  const updateOutsideDir = join(work, "update-outside-dir");
  mkdirSync(updateOutsideDir, { recursive: true });
  symlinkSync(updateOutsideDir, join(linkedUpdateRes, ".native"), "dir");
  let updateRefused = false;
  try {
    writeUpdateConfig(linkedUpdateRes, updateHtml);
  } catch {
    updateRefused = true;
  }
  ok("a linked update directory is refused",
    updateRefused && readdirSync(updateOutsideDir).length === 0);

  // The names a cleanup may keep come from the runtime pack, never a project's build record: the
  // pack's data list is read for its file names, and a path that climbs out names nothing.
  const fakePack = join(work, "fake-pack");
  mkdirSync(fakePack, { recursive: true });
  writeFileSync(join(fakePack, "runtime-pack.json"), JSON.stringify({ data: [
    { path: "artifacts/icu/icudt78l.dat" },
    { path: "../escape.dat" },
    { path: "nested/other.dat" },
    { path: "plain.dat" },
  ] }));
  const savedPack = process.env["SCRIPTC_RUNTIME_PACK"];
  process.env["SCRIPTC_RUNTIME_PACK"] = fakePack;
  forgetCacheIdentities();
  const packNames = runtimeDataFileNames();
  if (savedPack === undefined) delete process.env["SCRIPTC_RUNTIME_PACK"];
  else process.env["SCRIPTC_RUNTIME_PACK"] = savedPack;
  forgetCacheIdentities();
  ok("runtime data names are the pack's own files", packNames.join(",") === "icudt78l.dat,other.dat,plain.dat");
}

// A record rewrite without data names keeps the ones the compile recorded: a later page-only
// build may keep exactly those, never what a planted link claims.
const recordOut = join(work, "record-out");
writeBuildRecord(work, recordOut, { program: "p", size: 1, mtimeMs: 1, data: ["icudt78l.dat"] });
writeBuildRecord(work, recordOut, { program: "p", size: 2, mtimeMs: 2 });
ok("a record rewrite keeps the runtime data names", readBuildRecord(work, recordOut)?.data?.join(",") === "icudt78l.dat");


// Restoring lands a new executable while a dev session still runs the old one: the write
// goes to a temporary name and is renamed, so a running executable is never written into.
const running = join(work, "running");
writeFileSync(running, "#!/bin/sh\nsleep 5\n");
chmodSync(running, 0o755);
const child = spawn(running, [], { stdio: "ignore" });
let replaced = true;
try {
  cache!.restore(hit!, running, null);
} catch {
  replaced = false;
}
child.kill();
ok("a running executable is replaced, not written into", replaced && readFileSync(running, "utf8").includes("restored"));

// The compiler and the runtime pack behind a wrapper are part of the key. These rows come before
// the build() assertions below, so a host whose bundle layout fails those (macOS, the page-table
// path) still reports them.
const savedWrapperCompiler = process.env["NATIVE_SCRIPTC"];
const savedWrapperPack = process.env["SCRIPTC_RUNTIME_PACK"];
try {
  // A wrapper around a compiler built from source: the wrapper names the JavaScript front end,
  // and the toolchain it runs — the native compiler and its runtime pack — sits under it in the
  // same tree. Swapping either in place rebuilds nothing visible in the wrapper or its dist, so
  // the cache must key on the resolved compiler and pack, not stop at the wrapper.
  const tree = join(work, "tree");
  mkdirSync(join(tree, "bin"), { recursive: true });
  mkdirSync(join(tree, "packages", "cli", "dist"), { recursive: true });
  mkdirSync(join(tree, "runtime"), { recursive: true });
  writeFileSync(join(tree, "bin", "scriptc.exe"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(tree, "bin", "scriptc.exe.json"),
    JSON.stringify({ tsc_ts: "../packages/cli/dist/main.js", runtime_pack: "../runtime" }));
  writeFileSync(join(tree, "packages", "cli", "dist", "main.js"), "frontend one\n");
  writeFileSync(join(tree, "runtime", "runtime-pack.json"), '{"runtime_abi":54,"units":"one"}');
  const treeWrapper = join(work, "wrappers-tree", "scriptc");
  mkdirSync(dirname(treeWrapper), { recursive: true });
  writeFileSync(treeWrapper, `#!/bin/sh\nexec node ${join(tree, "packages", "cli", "dist", "main.js")} "$@"\n`);
  process.env["NATIVE_SCRIPTC"] = treeWrapper;
  delete process.env["SCRIPTC_RUNTIME_PACK"];
  forgetCacheIdentities();
  const wrappedTree = fastKey(options);
  cache!.save({ key: programKey(wrappedTree, new Map()), fast: wrappedTree, out: output, dev: false,
    bin: fakeBin, summary: "", stderr: "", diagnostics: "", files: new Map() });

  const treeBin = join(tree, "bin", "scriptc.exe");
  const treeBinStat = statSync(treeBin);
  writeFileSync(treeBin, "#!/bin/sh\nexit 1\n");
  utimesSync(treeBin, treeBinStat.atime, treeBinStat.mtime);
  forgetCacheIdentities();
  const wrappedTreeRebuilt = fastKey(options);
  ok("the compiler under a wrapper rebuilt in place changes the key", wrappedTreeRebuilt !== wrappedTree);
  ok("a rebuild under a wrapper misses the entry the old toolchain stored", cache!.lookupFast(wrappedTreeRebuilt) === null);

  const treePack = join(tree, "runtime", "runtime-pack.json");
  const treePackStat = statSync(treePack);
  writeFileSync(treePack, '{"runtime_abi":54,"units":"two"}');
  utimesSync(treePack, treePackStat.atime, treePackStat.mtime);
  forgetCacheIdentities();
  ok("the runtime pack under a wrapper rebuilt in place changes the key", fastKey(options) !== wrappedTreeRebuilt);

  // An install whose postinstall never ran: node_modules/scriptc/bin/scriptc.exe is still the
  // placeholder, and the compiler that runs is the platform package's binary. The key follows
  // that binary, the dist its manifest names, and the pack for the target it states.
  const install = join(work, "placeholder-install");
  const installedScriptc = join(install, "node_modules", "scriptc");
  mkdirSync(join(installedScriptc, "bin"), { recursive: true });
  writeFileSync(join(installedScriptc, "package.json"), '{"name":"scriptc"}');
  writeFileSync(join(installedScriptc, "bin", "scriptc.exe"), "#!/usr/bin/env node\n// placeholder\n");
  const platform = join(install, "node_modules", "@scriptc", "cli-test-arch");
  mkdirSync(join(platform, "dist", "bin"), { recursive: true });
  mkdirSync(join(platform, "dist", "lib"), { recursive: true });
  writeFileSync(join(platform, "dist", "bin", "scriptc.exe"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(platform, "dist", "bin", "scriptc.json"),
    JSON.stringify({ compiler_version: "0.4.17", target: "test-arch", tsc_ts: "../lib/frontend.js" }));
  writeFileSync(join(platform, "dist", "lib", "frontend.js"), "platform one\n");
  const packDir = join(install, "node_modules", "@scriptc", "runtime-test-arch");
  mkdirSync(packDir, { recursive: true });
  writeFileSync(join(packDir, "package.json"), '{"name":"@scriptc/runtime-test-arch"}');
  writeFileSync(join(packDir, "runtime-pack.json"), '{"runtime_abi":54,"units":"one"}');
  writeFileSync(join(install, "main.js"), "frontend\n");
  const installWrapper = join(work, "wrappers-placeholder", "scriptc");
  mkdirSync(dirname(installWrapper), { recursive: true });
  writeFileSync(installWrapper, `#!/bin/sh\nexec node ${join(install, "main.js")} "$@"\n`);
  process.env["NATIVE_SCRIPTC"] = installWrapper;
  delete process.env["SCRIPTC_RUNTIME_PACK"];
  forgetCacheIdentities();
  const placeholderKey = fastKey(options);

  const platformBin = join(platform, "dist", "bin", "scriptc.exe");
  const platformBinStat = statSync(platformBin);
  writeFileSync(platformBin, "#!/bin/sh\nexit 1\n");
  utimesSync(platformBin, platformBinStat.atime, platformBinStat.mtime);
  forgetCacheIdentities();
  const platformRebuilt = fastKey(options);
  ok("the platform compiler a placeholder install runs is part of the key", platformRebuilt !== placeholderKey);

  const platformDist = join(platform, "dist", "lib", "frontend.js");
  const platformDistStat = statSync(platformDist);
  writeFileSync(platformDist, "platform two\n");
  utimesSync(platformDist, platformDistStat.atime, platformDistStat.mtime);
  forgetCacheIdentities();
  const platformDistChanged = fastKey(options);
  ok("the dist a platform compiler names is part of the key", platformDistChanged !== platformRebuilt);

  const platformPack = join(packDir, "runtime-pack.json");
  const platformPackStat = statSync(platformPack);
  writeFileSync(platformPack, '{"runtime_abi":54,"units":"two"}');
  utimesSync(platformPack, platformPackStat.atime, platformPackStat.mtime);
  forgetCacheIdentities();
  ok("the runtime pack for a platform compiler's target is part of the key", fastKey(options) !== platformDistChanged);
} finally {
  // A wrapper leaves its own compiler and pack named: put back whatever the run had.
  if (savedWrapperCompiler === undefined) delete process.env["NATIVE_SCRIPTC"];
  else process.env["NATIVE_SCRIPTC"] = savedWrapperCompiler;
  if (savedWrapperPack === undefined) delete process.env["SCRIPTC_RUNTIME_PACK"];
  else process.env["SCRIPTC_RUNTIME_PACK"] = savedWrapperPack;
  forgetCacheIdentities();
}

// A release entry carries the page tables its bundle needs, and the identity of the program its
// executable compiles. An edit to the page alone leaves that identity as it is; the app's scripts
// are part of it.
const releaseFiles = new Map([["src/app.ts", "a"]]);
const program = programIdentity(options, releaseFiles);
writeFileSync(join(appDir, "index.html"), markup.replace(">text<", ">text and more text<"));
ok("a markup edit leaves the program's identity alone", programIdentity(options, releaseFiles) === program);
ok("a script edit changes it", programIdentity(options, new Map([["src/app.ts", "b"]])) !== program);
// The edit restored, so the build below is the one the entries above describe.
writeFileSync(join(appDir, "index.html"), markup);

const releasePage = join(work, "release-page.json");
writeFileSync(releasePage, '{"title":"tables"}');
cache!.save({
  key: programKey(current, releaseFiles),
  fast: current,
  out: output,
  dev: false,
  bin: fakeBin,
  pageData: releasePage,
  program,
  elementSet: { tags: ["p"], complete: true },
  summary: "1 node, 0 rules (0 conditional, 0 dead removed)",
  stderr: "",
  diagnostics: "",
  files: releaseFiles,
});

// macOS runs a bundled build's executable inside its .app, with the app's files in
// Contents/Resources; elsewhere both sit beside the requested output.
const written = outputPaths(output, true).executable;
const resDir = outputPaths(output, true).resources;

// A project's build record cannot name what a bundle keeps: the record's data names are never
// consulted, and a planted .native directory (holding a link a later update write could follow)
// does not survive a Linux bundle's clean.
let plantedResources: string | null = null;
let plantedOutside = "";
if (process.platform !== "win32") {
  plantedResources = resDir;
  mkdirSync(join(plantedResources, ".native"), { recursive: true });
  plantedOutside = join(work, "planted-outside.txt");
  writeFileSync(plantedOutside, "outside");
  symlinkSync(plantedOutside, join(plantedResources, ".native", "update.json.tmp"), "file");
  writeBuildRecord(appDir, written, { program, size: 1, mtimeMs: 1, data: [".native", "icudt78l.dat"] });
}

// A build answered from the cache doesn't run the compiler: the entry's executable is the
// build's output, the bundle gets the entry's page tables, and the build reports itself cached.
process.env["NATIVE_CACHE_DIR"] = join(work, "cache");
const result = await build(appDir, output);
ok("build() answers from the cache", result.cached);
ok("build() writes the stored executable", readFileSync(written, "utf8").includes("restored"));
ok("build() writes the entry's page tables into the bundle", readFileSync(pageDataPath(resDir), "utf8") === '{"title":"tables"}');
ok("build() returns the executable it wrote", result.output === written);
ok("build() records the program its executable compiles", readBuildRecord(appDir, written)?.program === program);
ok("a build record is kept per output", readBuildRecord(appDir, join(work, "elsewhere")) === null);
const factPath = join(appDir, ".native", ELEMENT_SET_FILE);
ok("a cached build writes the element-set fact",
  existsSync(factPath) && JSON.parse(readFileSync(factPath, "utf8")).tags.join(",") === "p");

// A dev session answered from the cache writes the fact too: the write is not inside the
// release-only bundle branch, and the entry carries the fact a dev compile computed.
const devFast = fastKey({ ...options, dev: true });
cache!.save({
  key: programKey(devFast, new Map()),
  fast: devFast,
  out: output,
  dev: true,
  bin: fakeBin,
  devData,
  elementSet: { tags: ["dialog"], complete: true },
  summary: "",
  stderr: "",
  diagnostics: "",
  files: new Map(),
});
const devResult = await build(appDir, output, true);
ok("a cached dev build is answered from the cache", devResult.cached);
ok("a cached dev build writes the element-set fact",
  JSON.parse(readFileSync(factPath, "utf8")).tags.join(",") === "dialog");
// A project cannot aim the cached build's fact write outside the build directory: a linked
// fact refuses the build, and the outside file it points at is untouched.
if (process.platform !== "win32") {
  const outsideFact = join(work, "outside-element-set.txt");
  writeFileSync(outsideFact, "outside");
  rmSync(factPath, { force: true });
  symlinkSync(outsideFact, factPath, "file");
  let refusedFact = false;
  try {
    await build(appDir, output, true);
  } catch {
    refusedFact = true;
  }
  ok("a linked element-set fact refuses the build",
    refusedFact && readFileSync(outsideFact, "utf8") === "outside");
  rmSync(factPath, { force: true });
}
if (plantedResources !== null) {
  ok("a record's data names cannot keep a planted link",
    lstatSync(join(plantedResources, ".native", "update.json.tmp"), { throwIfNoEntry: false }) === undefined &&
    readFileSync(plantedOutside, "utf8") === "outside");
  const cachedHtml = join(work, "cached-update.html");
  const cachedManifest = join(work, "cached-update.webmanifest");
  writeFileSync(cachedManifest, JSON.stringify({ name: "Up", update_url: "https://example.com/u.json" }));
  writeFileSync(cachedHtml,
    `<!doctype html><html><head><link rel="manifest" href="cached-update.webmanifest"></head><body></body></html>`);
  writeUpdateConfig(plantedResources, cachedHtml);
  ok("an update write after a cached build follows no planted link",
    readFileSync(plantedOutside, "utf8") === "outside");
}

// The manifest tells a dev session which modules an edit changed.
const before = new Map([["src/app.ts", "a"], ["src/gen.ts", "b"], ["src/gone.ts", "c"]]);
const after = new Map([["src/app.ts", "A"], ["src/gen.ts", "b"], ["src/added.ts", "d"]]);
const changed = changedModules(before, after);
ok("the change report names edited, removed and added modules", JSON.stringify(changed) === JSON.stringify(["src/added.ts", "src/app.ts", "src/gone.ts"]));
ok("vendored copies keep their package path", moduleName("src/deps/preact/dist/preact.cjs") === "preact/dist/preact.cjs" && moduleName("src/app.ts") === "app.ts");
ok("a long change list is shortened", summarizeModules(["a", "b", "c", "d", "e"], 3) === "a, b, c and 2 more");

// The compiler and the runtime pack a build uses are part of the key. Agents patch a compiler's
// dist in place — same path, same size, sometimes the same mtime — so a dist file's content is
// what decides the compiler's identity, and a pack's stamp decides the pack's.
const compilers = join(work, "compilers");
const compilerA = join(compilers, "a");
const compilerB = join(compilers, "b");
for (const root of [compilerA, compilerB]) {
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "bin", "scriptc.exe"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(root, "dist", "frontend.js"), "lowerer one\n");
  writeFileSync(join(root, "bin", "scriptc.exe.json"), JSON.stringify({ tsc_ts: "../dist/frontend.js" }));
}
const packs = join(work, "packs");
for (const [name, stamp] of [["a", '{"runtime_abi":54,"units":"one"}'], ["b", '{"runtime_abi":54,"units":"two"}']] as const) {
  mkdirSync(join(packs, name), { recursive: true });
  writeFileSync(join(packs, name, "runtime-pack.json"), stamp);
}
const savedCompiler = process.env["NATIVE_SCRIPTC"];
const savedPack = process.env["SCRIPTC_RUNTIME_PACK"];
try {
  process.env["NATIVE_SCRIPTC"] = join(compilerA, "bin", "scriptc.exe");
  process.env["SCRIPTC_RUNTIME_PACK"] = join(packs, "a");
  forgetCacheIdentities();
  const compilerAKey = fastKey(options);
  const compilerAIdentity = programIdentity(options, new Map());
  ok("the same compiler and runtime pack share a key", fastKey(options) === compilerAKey);

  process.env["NATIVE_SCRIPTC"] = join(compilerB, "bin", "scriptc.exe");
  forgetCacheIdentities();
  ok("a compiler swapped at another path changes the key", fastKey(options) !== compilerAKey);

  process.env["NATIVE_SCRIPTC"] = join(compilerA, "bin", "scriptc.exe");
  const frontend = join(compilerA, "dist", "frontend.js");
  const was = statSync(frontend);
  writeFileSync(frontend, "lowerer two\n");
  utimesSync(frontend, was.atime, was.mtime);
  forgetCacheIdentities();
  const patched = fastKey(options);
  ok("a dist file patched in place (same size and mtime) changes the key", patched !== compilerAKey);
  ok("the program identity changes with the compiler too", programIdentity(options, new Map()) !== compilerAIdentity);
  const storedKey = programKey(compilerAKey, new Map());
  cache!.save({ key: storedKey, fast: compilerAKey, out: output, dev: false, bin: fakeBin,
    summary: "", stderr: "", diagnostics: "", files: new Map() });
  ok("the patched compiler misses the entry the old one stored", cache!.lookupFast(patched) === null);
  ok("the compiler that stored the entry still finds it", cache!.lookupFast(compilerAKey)?.key === storedKey);

  // A different binary at the same path, with the same dist and its size and mtime kept, is still
  // a different compiler.
  const exeFile = join(compilerA, "bin", "scriptc.exe");
  const exeStat = statSync(exeFile);
  writeFileSync(exeFile, "#!/bin/sh\nexit 1\n");
  utimesSync(exeFile, exeStat.atime, exeStat.mtime);
  forgetCacheIdentities();
  ok("a binary swapped in place with the same dist changes the key", fastKey(options) !== patched);

  // A compiler binary in the released size class is not read: its inode and ctime name it, and a
  // rewrite that keeps the size and restores the mtime cannot keep the ctime.
  const largeCompiler = join(work, "large");
  mkdirSync(join(largeCompiler, "bin"), { recursive: true });
  mkdirSync(join(largeCompiler, "dist"), { recursive: true });
  const largeExe = join(largeCompiler, "bin", "scriptc.exe");
  writeFileSync(largeExe, Buffer.alloc(9 * 1024 * 1024, 7));
  writeFileSync(join(largeCompiler, "dist", "frontend.js"), "large one\n");
  writeFileSync(join(largeCompiler, "bin", "scriptc.exe.json"), JSON.stringify({ tsc_ts: "../dist/frontend.js" }));
  process.env["NATIVE_SCRIPTC"] = largeExe;
  delete process.env["SCRIPTC_RUNTIME_PACK"];
  forgetCacheIdentities();
  const largeKey = fastKey(options);
  const largeStat = statSync(largeExe);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const replaced = Buffer.alloc(largeStat.size, 7);
  replaced[0] = 8;
  writeFileSync(largeExe, replaced);
  utimesSync(largeExe, largeStat.atime, largeStat.mtime);
  forgetCacheIdentities();
  ok("a large binary rewritten with the same size and mtime changes the key", fastKey(options) !== largeKey);
  const replacedPath = join(largeCompiler, "bin", "next.exe");
  writeFileSync(replacedPath, replaced);
  utimesSync(replacedPath, largeStat.atime, largeStat.mtime);
  renameSync(replacedPath, largeExe);
  forgetCacheIdentities();
  ok("a large binary replaced by rename (new inode) changes the key", fastKey(options) !== largeKey);

  process.env["SCRIPTC_RUNTIME_PACK"] = join(packs, "b");
  forgetCacheIdentities();
  ok("a different runtime pack changes the key", fastKey(options) !== patched);

  // pnpm links the compiler's package into node_modules, and the compiler's manifest names its
  // dist entries by climbing out of the package with ../../../../: those entries resolve only
  // from the real directory, not from the path a project sees. The identity must read them
  // through the real directory, and a patch there must still change the key.
  const store = join(work, "toolchain", "node_modules", ".pnpm");
  const realPackage = join(store, "scriptc@0.4.17", "node_modules", "scriptc");
  mkdirSync(join(realPackage, "bin"), { recursive: true });
  mkdirSync(join(realPackage, "dist", "lib"), { recursive: true });
  writeFileSync(join(realPackage, "bin", "scriptc.exe"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(realPackage, "dist", "lib", "frontend.js"), "linked one\n");
  const manifestEntry = "../../../../scriptc@0.4.17/node_modules/scriptc/dist/lib/frontend.js";
  writeFileSync(join(realPackage, "bin", "scriptc.exe.json"), JSON.stringify({ tsc_ts: manifestEntry }));
  // Outside the app directory, so the app's dependency digest cannot explain a key change.
  const projectModules = join(work, "project", "node_modules");
  mkdirSync(projectModules, { recursive: true });
  const linkedCompiler = join(projectModules, "scriptc");
  symlinkSync(realPackage, linkedCompiler, "dir");
  const logicalEntry = resolve(dirname(join(linkedCompiler, "bin", "scriptc.exe.json")), manifestEntry);
  ok("the manifest's entries do not resolve from the path a project sees", !existsSync(logicalEntry));
  process.env["NATIVE_SCRIPTC"] = join(linkedCompiler, "bin", "scriptc.exe");
  delete process.env["SCRIPTC_RUNTIME_PACK"];
  forgetCacheIdentities();
  const linkedKey = fastKey(options);
  const linkedEntry = join(realPackage, "dist", "lib", "frontend.js");
  const linkedStat = statSync(linkedEntry);
  writeFileSync(linkedEntry, "linked two\n");
  utimesSync(linkedEntry, linkedStat.atime, linkedStat.mtime);
  forgetCacheIdentities();
  ok("a dist file patched through a symlinked compiler changes the key", fastKey(options) !== linkedKey);

  // A compiler that is a wrapper script (a canary or a source build): its text names the
  // JavaScript it runs, so that entry's directory is hashed too.
  const wrapper = join(work, "wrappers", "w");
  mkdirSync(join(wrapper, "bin"), { recursive: true });
  mkdirSync(join(wrapper, "dist"), { recursive: true });
  writeFileSync(join(wrapper, "bin", "scriptc"), "#!/bin/sh\nexec node ../dist/main.js \"$@\"\n");
  writeFileSync(join(wrapper, "dist", "main.js"), "compiler one\n");
  process.env["NATIVE_SCRIPTC"] = join(wrapper, "bin", "scriptc");
  delete process.env["SCRIPTC_RUNTIME_PACK"];
  forgetCacheIdentities();
  const wrapped = fastKey(options);
  const entryFile = join(wrapper, "dist", "main.js");
  const entryStat = statSync(entryFile);
  writeFileSync(entryFile, "compiler two\n");
  utimesSync(entryFile, entryStat.atime, entryStat.mtime);
  forgetCacheIdentities();
  ok("an entry patched in place behind a wrapper compiler changes the key", fastKey(options) !== wrapped);

  // A compiler whose executable is itself a symlink: the manifest and the pack sit beside the
  // real file, so they are found (and hashed) only when the executable is resolved first.
  const realCompiler = join(work, "sym-exe", "real");
  mkdirSync(join(realCompiler, "bin"), { recursive: true });
  mkdirSync(join(realCompiler, "dist"), { recursive: true });
  mkdirSync(join(realCompiler, "pack"), { recursive: true });
  writeFileSync(join(realCompiler, "bin", "compiler.bin"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(realCompiler, "dist", "frontend.js"), "sym one\n");
  writeFileSync(join(realCompiler, "pack", "runtime-pack.json"), '{"runtime_abi":54,"units":"sym"}');
  writeFileSync(join(realCompiler, "bin", "scriptc.exe.json"),
    JSON.stringify({ tsc_ts: "../dist/frontend.js", runtime_pack: "../pack" }));
  const linkDir = join(work, "sym-exe", "bin");
  mkdirSync(linkDir, { recursive: true });
  const linkExe = join(linkDir, "scriptc.exe");
  symlinkSync(join(realCompiler, "bin", "compiler.bin"), linkExe);
  process.env["NATIVE_SCRIPTC"] = linkExe;
  delete process.env["SCRIPTC_RUNTIME_PACK"];
  forgetCacheIdentities();
  const viaLink = fastKey(options);
  const symPack = join(realCompiler, "pack", "runtime-pack.json");
  const symPackStat = statSync(symPack);
  writeFileSync(symPack, '{"runtime_abi":54,"units":"SYM"}');
  utimesSync(symPack, symPackStat.atime, symPackStat.mtime);
  forgetCacheIdentities();
  ok("a compiler reached through a symlinked executable finds its manifest and pack", fastKey(options) !== viaLink);
  const symDist = join(realCompiler, "dist", "frontend.js");
  const symDistStat = statSync(symDist);
  writeFileSync(symDist, "sym two\n");
  utimesSync(symDist, symDistStat.atime, symDistStat.mtime);
  forgetCacheIdentities();
  ok("its dist entries are hashed through the link too", fastKey(options) !== viaLink);
} finally {
  if (savedCompiler === undefined) delete process.env["NATIVE_SCRIPTC"];
  else process.env["NATIVE_SCRIPTC"] = savedCompiler;
  if (savedPack === undefined) delete process.env["SCRIPTC_RUNTIME_PACK"];
  else process.env["SCRIPTC_RUNTIME_PACK"] = savedPack;
  forgetCacheIdentities();
}

// The cache stays inside its cap.
process.env["NATIVE_CACHE_MAX_MB"] = "0.001";
cache!.save({
  key: programKey(edited, new Map([["src/app.ts", "x"]])),
  fast: edited,
  out: output,
  dev: false,
  bin: fakeBin,
  summary: "",
  stderr: "",
  diagnostics: "",
  files: new Map(),
});
ok("an over-cap save evicts the oldest entry", cache!.lookupFast(current) === null);
delete process.env["NATIVE_CACHE_MAX_MB"];

// The dev command's state, control and ready files are runtime data, not inputs of the program:
// a state file that changes when the app exits must not make the next build a new program.
const buildDir = join(work, "build");
mkdirSync(join(buildDir, "src"), { recursive: true });
for (const name of ["entry.ts", "boot.ts", "gen.ts", "dev.json", "dev-state.json", "dev.ctl", "dev-ready"]) {
  writeFileSync(join(buildDir, name), name);
}
const manifest = programManifest(buildDir);
ok("the program manifest holds its modules", manifest.has("entry.ts") && manifest.has("boot.ts") && manifest.has("gen.ts"));
ok("the dev command's files are not program inputs",
  !manifest.has("dev.json") && !manifest.has("dev-state.json") && !manifest.has("dev.ctl") && !manifest.has("dev-ready"));

process.env["NATIVE_NO_CACHE"] = "1";
ok("NATIVE_NO_CACHE turns the cache off", BuildCache.open() === null);
delete process.env["NATIVE_NO_CACHE"];

// A release build keeps a record of the program its executable compiles (.native/builds.json).
// NATIVE_NO_CACHE=1 must ignore that record as well: a compiler swap must never be answered from
// an executable no compiler ran for this build.
const example = join(ROOT, "..", "..", "examples", "counter");
const releaseOut = join(work, "release", "counter");
delete process.env["NATIVE_NO_CACHE"];
const firstRelease = await build(example, releaseOut, false, true);
ok("a release build compiles", firstRelease.scriptcMs > 0);
const reusedRelease = await build(example, releaseOut, false, true);
ok("an unchanged release build reuses its record", reusedRelease.scriptcMs === 0);
process.env["NATIVE_NO_CACHE"] = "1";
const forcedRelease = await build(example, releaseOut, false, true);
ok("NATIVE_NO_CACHE=1 runs scriptc again", forcedRelease.scriptcMs > 0);
delete process.env["NATIVE_NO_CACHE"];

// Cached runtime data counts against the cache's size cap: an entry whose data alone is larger
// than the cap is evicted rather than left to push the cache past it.
const bigData = join(work, "icudt-big.dat");
writeFileSync(bigData, Buffer.alloc(2 * 1024 * 1024, 1));
const bigFast = `${current}-big-data`;
const savedCap = process.env["NATIVE_CACHE_MAX_MB"];
process.env["NATIVE_CACHE_MAX_MB"] = "1";
try {
  cache!.save({ key: programKey(current, new Map([["src/app.ts", "e"]])), fast: bigFast, out: output, dev: false,
    bin: fakeBin, data: [bigData], summary: "", stderr: "", diagnostics: "", files: new Map() });
  ok("cached runtime data counts against the cache cap", cache!.lookupFast(bigFast) === null);
} finally {
  if (savedCap === undefined) delete process.env["NATIVE_CACHE_MAX_MB"];
  else process.env["NATIVE_CACHE_MAX_MB"] = savedCap;
}

process.exitCode = failed > 0 ? 1 : 0;
if (failed > 0) console.error(`${failed} check(s) failed`);
