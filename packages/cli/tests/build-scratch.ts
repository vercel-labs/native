// What a build publishes beside its executable, and what it never does. scriptc writes its LLVM
// input and IR as `.scriptc-<label>-<pid>-<random>` next to its output; on macOS a bundled build's
// output is inside the .app, so a file an interrupted build left would ship in the bundle (a large
// app's IR is over a gigabyte). Each build now compiles in its own directory under the output, so
// it can remove exactly its own scratch and concurrent builds of different outputs in one
// directory never delete each other's files.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emitApp, openApp, outputPaths, scriptcScratchDir } from "../compiler/build.ts";

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

function makeApp(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), `<html><body><p id="o">-</p><script type="module" src="app.ts"></script></body></html>`);
  writeFileSync(join(dir, "app.ts"), `document.getElementById("o")!.textContent = "${text}";\n`);
}

function buildTo(app: string, target: string) {
  return spawnSync("node", ["compiler/cli.ts", "build", app, "-o", target], {
    encoding: "utf8",
    env: { ...process.env, SCRIPTC_LANES: "1" },
  });
}

const scratchNames = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((name) => name.startsWith(".scriptc"));
  } catch {
    return [];
  }
};

const root = mkdtempSync(join(tmpdir(), "native-build-scratch-"));
const out = join(root, "out");
const appDir = join(root, "app");
makeApp(appDir, "hi");
const exe = join(out, "app");

const build = spawnSync("node", ["compiler/cli.ts", "build", appDir, "-o", exe], { encoding: "utf8", env: { ...process.env, SCRIPTC_LANES: "1" } });
ok("the build succeeds", build.status === 0);

// The published executable is inside the .app on macOS and at the requested path elsewhere.
const exePath = outputPaths(exe, true).executable;
const exeDir = dirname(exePath);
const scratch = scriptcScratchDir(exePath);
ok("the build leaves no scratch of its own behind", !existsSync(scratch));
ok("the build leaves no scriptc file beside the executable", scratchNames(exeDir).length === 0);
ok("the build leaves no scriptc file in the output directory", scratchNames(out).length === 0);

// A build that reuses the executable (a page-only edit never runs scriptc) must still remove the
// scratch of an earlier build that was killed inside this output's own directory.
mkdirSync(scratch, { recursive: true });
writeFileSync(join(scratch, ".scriptc-llvm-stale.ll"), "; stale IR\n");
writeFileSync(join(appDir, "index.html"), `<html><body><p id="o">-</p><p id="e">edited</p><script type="module" src="app.ts"></script></body></html>`);
const edit = spawnSync("node", ["compiler/cli.ts", "build", appDir, "-o", exe], { encoding: "utf8", env: { ...process.env, SCRIPTC_LANES: "1" } });
ok("a page edit reuses the executable", edit.stderr.includes("scriptc skipped"));
ok("a page edit removes this output's stale scratch", !existsSync(scratch));

// Two builds of different apps, targeting different outputs in one directory, at the same time.
// Each compiles in its own scratch directory; neither may remove the other's files.
const concurrent = join(root, "concurrent");
mkdirSync(concurrent, { recursive: true });
// A file another build in this directory is writing. Neither build may remove it.
const foreign = join(concurrent, ".scriptc-llvm-00000-other.ll");
writeFileSync(foreign, "; another build's active scratch\n");
const apps = ["b", "c"].map((name) => {
  const dir = join(root, `app-${name}`);
  makeApp(dir, name);
  return { dir, out: join(concurrent, name) };
});
const originalLanes = process.env.SCRIPTC_LANES;
process.env.SCRIPTC_LANES = "1";
let results: Awaited<ReturnType<typeof emitApp>>[] = [];
try {
  results = await Promise.all(apps.map((app) => emitApp(openApp(join(app.dir, "index.html"), false), app.out, true)));
} catch (error) {
  console.error(error);
} finally {
  if (originalLanes === undefined) delete process.env.SCRIPTC_LANES;
  else process.env.SCRIPTC_LANES = originalLanes;
}
ok("both concurrent builds finish", results.length === 2 && results.every((result) => result !== undefined));
ok("both concurrent builds write their executable", apps.every((app) => existsSync(app.out)));
ok("a build leaves another build's scratch alone", existsSync(foreign));
rmSync(foreign, { force: true });
ok("concurrent outputs get different scratch directories",
  scriptcScratchDir(apps[0].out) !== scriptcScratchDir(apps[1].out));
ok("concurrent builds leave no scratch", apps.every((app) => !existsSync(scriptcScratchDir(app.out))) && scratchNames(concurrent).length === 0);

// An untrusted project can place a link where the build writes. On macOS the executable lives in
// the .app's Contents/MacOS; a link there must be refused before anything is written through it,
// and its target must survive. On other platforms the bare output directory is the same escape.
const victim = join(root, "victim");
mkdirSync(join(victim, "app"), { recursive: true });
writeFileSync(join(victim, "keep.txt"), "keep\n");
const linkedApp = join(root, "linked-app");
makeApp(linkedApp, "linked");
const linkedOut = join(root, "linked-out");
if (process.platform === "darwin") {
  mkdirSync(join(linkedOut, "app.app", "Contents"), { recursive: true });
  symlinkSync(victim, join(linkedOut, "app.app", "Contents", "MacOS"));
} else {
  mkdirSync(linkedOut, { recursive: true });
  symlinkSync(victim, join(linkedOut, "app"));
}
const linked = buildTo(linkedApp, join(linkedOut, "app"));
ok("a symbolic link on the output path is refused", linked.status !== 0 && /symbolic link/.test(linked.stderr));
ok("the symlink target is untouched", existsSync(join(victim, "keep.txt")) && existsSync(join(victim, "app")));

// A directory where the executable goes is somebody else's data; the build must refuse it, not
// replace it recursively.
const dirApp = join(root, "dir-app");
makeApp(dirApp, "directory");
const dirOut = join(root, "dir-out");
const dirExe = process.platform === "darwin" ? join(dirOut, "app.app", "Contents", "MacOS", "app") : join(dirOut, "app");
mkdirSync(dirExe, { recursive: true });
writeFileSync(join(dirExe, "keep.txt"), "keep\n");
const directory = buildTo(dirApp, join(dirOut, "app"));
ok("a directory at the executable path is refused", directory.status !== 0 && /is a directory/.test(directory.stderr));
ok("the directory at the executable path survives", existsSync(join(dirExe, "keep.txt")));

rmSync(root, { recursive: true, force: true });
if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
