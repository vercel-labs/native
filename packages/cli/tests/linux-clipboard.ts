// The clipboard transfer state machines against fake peers: an owner that never writes, a
// recipient that never reads, and slow ones of each, with the event loop driven a frame at a time.
// The checks assert the loop keeps turning and no call blocks, which is the property a selection
// owned by another program has to leave the app.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const cli = join(import.meta.dirname, "..");
const host = join(cli, "host");
const dir = mkdtempSync(join(tmpdir(), "native-linux-clipboard-"));
const bin = join(dir, "linux-clipboard");
try {
  const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-std=gnu11", "-I", host,
    join(import.meta.dirname, "linux-clipboard.c"), join(host, "clipboard_transfer.c"),
    "-o", bin], { encoding: "utf8" });
  ok("the clipboard transfer harness builds", build.status === 0, build.stderr.trim().slice(-1200));
  if (build.status === 0) {
    const run = spawnSync(bin, [], { encoding: "utf8", timeout: 60000 });
    if (run.stdout) process.stdout.write(run.stdout);
    if (run.stderr) process.stderr.write(run.stderr);
    ok("every transfer case passes", run.status === 0, `exit ${run.status}`);
    ok("the harness reports every check", (run.stdout ?? "").includes("all passed"), "");
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
