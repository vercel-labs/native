// The File System Access folder handles' C core (tests/fsa-dir-test.c): entries swapped for links,
// a folder replaced by one, and an ancestor replaced by a link after the folder was opened. Needs
// only a C compiler, so it runs in the fast set.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-fsa-dir-"));
const exe = join(dir, "fsa-dir-test");
const cc = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-I", "host", "tests/fsa-dir-test.c", "-o", exe],
  { stdio: "inherit" });
if (cc.status !== 0) {
  console.error("native: could not build the folder handle test");
  process.exit(1);
}
const run = spawnSync(exe, [], { stdio: "inherit" });
process.exit(run.status === 0 ? 0 : 1);
