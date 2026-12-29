// The canvas drawImage destination rect (tests/canvas-draw-rect-test.c), built with ASan and
// UBSan: every accepted rect is on the bitmap and every rect off it is refused, including the
// huge and negative edges whose int sum used to wrap. Needs only a C compiler, so it runs in the
// fast set.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-canvas-draw-rect-"));
const exe = join(dir, "canvas-draw-rect-test");
const cc = spawnSync("cc", ["-O1", "-g", "-Wall", "-Wextra", "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all", "-I", "host", "tests/canvas-draw-rect-test.c", "-lm", "-o", exe],
  { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the canvas draw rect test");
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}
const run = spawnSync(exe, [], {
  stdio: "inherit",
  env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1", UBSAN_OPTIONS: "halt_on_error=1" },
});
rmSync(dir, { recursive: true, force: true });
process.exit(run.status === 0 ? 0 : 1);
