// GitHub Actions prefixes job log lines with a timestamp; the flake audit must still find the
// suite's "# file FAILED" lines with and without it.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const script = pathToFileURL(join(ROOT, "scripts", "ci", "ci-flakes.mjs")).href;
const log = "2026-11-30T16:00:00.1234567Z # table-layout.ts FAILED (exit 1, 2.0s)\n# var-blowup.ts FAILED (exit 1, 0.1s)\n";
const run = spawnSync(process.execPath, ["--input-type=module", "-e", `import(${JSON.stringify(script)}).then((m) => console.log(m.failedFiles(${JSON.stringify(log)}).sort().join(",")))`], { encoding: "utf8" });
const ok = run.status === 0 && run.stdout.trim() === "table-layout.ts,var-blowup.ts";
console.log(`${ok ? "ok  " : "FAIL"} timestamped and plain failure lines are read`);
process.exit(ok ? 0 : 1);
