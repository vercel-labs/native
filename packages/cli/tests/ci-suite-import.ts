// Importing the suite must only expose its lists; it must not start running tests.
//   npm test

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SUITE = pathToFileURL(join(ROOT, "packages", "cli", "tests", "suite.ts")).href;
const run = spawnSync(
  process.execPath,
  ["--input-type=module", "-e", `import(${JSON.stringify(SUITE)}).then((m) => console.log("FAST", m.FAST_TESTS.size))`],
  { encoding: "utf8", timeout: 30_000 },
);
const output = `${run.stdout}${run.stderr}`;
const ok = run.status === 0 && /FAST \d+/.test(output) && !output.includes("# app-info.ts");
console.log(`${ok ? "ok  " : "FAIL"} importing the suite exposes FAST_TESTS without running tests`);
if (!ok) console.log(output.slice(0, 500));
process.exit(ok ? 0 : 1);
