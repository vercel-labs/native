// The Linux host's Gaussian blur (tests/gauss-blur-test.c), built with ASan and UBSan: it writes
// the same bytes as the plain three-box blur for every shape and deviation tried, and touches no
// byte outside the rows it was given. Needs only a C compiler.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-gauss-blur-"));
const exe = join(dir, "gauss-blur-test");
const cc = spawnSync("cc", ["-O1", "-g", "-Wall", "-Wextra", "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all", "-I", "host", "tests/gauss-blur-test.c", "-lm", "-o", exe],
  { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the gauss blur test");
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}
const run = spawnSync(exe, [], {
  stdio: "inherit",
  env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1", UBSAN_OPTIONS: "halt_on_error=1" },
});
rmSync(dir, { recursive: true, force: true });
process.exit(run.status === 0 ? 0 : 1);
