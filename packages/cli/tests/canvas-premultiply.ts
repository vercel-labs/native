// The canvas pixel path's C core (tests/canvas-premultiply-test.c): the SSE2/NEON premultiply
// rows against the scalar reference, and the rounding Chrome's canvas uses. Needs only a C
// compiler, so it runs in the fast set.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-canvas-premultiply-"));
const exe = join(dir, "canvas-premultiply-test");
const cc = spawnSync("cc", ["-O2", "-Wall", "-I", "host", "tests/canvas-premultiply-test.c", "-o", exe],
  { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the canvas premultiply test");
  process.exit(1);
}
const run = spawnSync(exe, [], { stdio: "inherit" });
process.exit(run.status === 0 ? 0 : 1);
