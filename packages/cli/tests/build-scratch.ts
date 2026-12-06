// What a build leaves beside its executable: the executable, and none of the compiler's private
// scratch. scriptc writes `.scriptc-<label>-<pid>-<random>` (its LLVM input and IR) next to its
// output, and on macOS that output is inside the .app's Contents/MacOS, so a file an interrupted
// build left there would be packaged into the app (a large app's IR is over a gigabyte). A
// page-only edit never runs scriptc, so the sweep has to happen on every build path.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { outputPaths } from "../compiler/build.ts";

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-build-scratch-"));
writeFileSync(join(dir, "index.html"), '<html><body><p id="o">-</p><script type="module" src="app.ts"></script></body></html>');
writeFileSync(join(dir, "app.ts"), 'document.getElementById("o")!.textContent = "hi";\n');
const out = join(dir, "out");
const exe = join(out, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the build succeeds", build.status === 0);

// The executable a build publishes: inside the .app on macOS, the requested path elsewhere.
const exeDir = dirname(outputPaths(exe, true).executable);
const scratch = (): string[] => readdirSync(exeDir).filter((name) => name.startsWith(".scriptc-"));
ok("the build leaves no scriptc scratch beside the executable", scratch().length === 0);

// An interrupted build can leave its scratch behind; the next build of the same app, even one
// that reuses the executable and never runs scriptc, must not publish it.
writeFileSync(join(exeDir, ".scriptc-llvm-99999-stale.ll"), "; stale IR\n");
writeFileSync(join(exeDir, ".scriptc-native-input-99999-stale"), "; stale input\n");
writeFileSync(join(dir, "index.html"), '<html><body><p id="o">-</p><p id="e">edited</p><script type="module" src="app.ts"></script></body></html>');
const edit = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("a page edit reuses the executable", edit.stderr.includes("scriptc skipped"));
ok("a page edit removes the scriptc scratch an earlier build left", scratch().length === 0);

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
