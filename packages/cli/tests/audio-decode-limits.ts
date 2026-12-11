// The audio decoder's planning layer (tests/audio-decode-limits-test.c): the sample-rate policy,
// the frame cap, the checked growth and the RIFF/WAVE header walk it sizes a decode from. Built
// with ASan and UBSan so a read past a chunk or an overflow in a size fails the run. Needs only a
// C compiler, so it runs in the fast set.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-audio-decode-limits-"));
const exe = join(dir, "audio-decode-limits-test");
const cc = spawnSync("cc", ["-O1", "-g", "-Wall", "-Wextra", "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all", "-I", "host", "tests/audio-decode-limits-test.c", "-lm", "-o", exe], { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the audio decode limits test");
  process.exit(1);
}
const run = spawnSync(exe, [], { stdio: "inherit" });
process.exit(run.status === 0 ? 0 : 1);
