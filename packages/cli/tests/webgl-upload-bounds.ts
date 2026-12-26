// The texture upload's FFI-boundary byte check: builds tests/webgl-upload-bounds.c with the
// address and undefined-behaviour sanitizers and runs it, so a short view can never become a
// read past the array the host was handed.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-webgl-upload-"));
const exe = join(dir, "webgl-upload-bounds");

const cc = spawnSync("cc", [
  "-O1", "-g", "-Wall",
  "-fsanitize=address,undefined", "-fno-sanitize-recover=all",
  "-I", "host",
  "-o", exe,
  "tests/webgl-upload-bounds.c",
  "-lm",
], { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the WebGL upload bounds test (a C compiler and its sanitizer runtime are needed)");
  process.exit(1);
}

const run = spawnSync(exe, [], {
  stdio: "inherit",
  env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1", UBSAN_OPTIONS: "halt_on_error=1" },
});
process.exit(run.status ?? 1);
