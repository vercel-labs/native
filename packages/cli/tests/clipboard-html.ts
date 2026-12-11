// The CF_HTML payload Windows puts on the clipboard: builds tests/clipboard-html-test.c with the
// address and undefined-behaviour sanitizers and runs it, so a header whose offsets miss the
// markup, a long document that gets cut down, or a write past the buffer fails here.
//   npm test --fast

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-clipboard-html-"));
const exe = join(dir, "clipboard-html-test");

const cc = spawnSync("cc", [
  "-O1", "-g", "-Wall",
  "-fsanitize=address,undefined", "-fno-sanitize-recover=all",
  "-I", "host",
  "-o", exe,
  "tests/clipboard-html-test.c",
], { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the clipboard HTML test (a C compiler and its sanitizer runtime are needed)");
  process.exit(1);
}

const run = spawnSync(exe, [], {
  stdio: "inherit",
  env: { ...process.env, ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1", UBSAN_OPTIONS: "halt_on_error=1" },
});
process.exit(run.status ?? 1);
