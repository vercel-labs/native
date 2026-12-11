// The WPT command line fails closed: a trailing flag, an unknown option or an out-of-range shard
// stops before any run, and `--shard=1/4` is the same option as `--shard 1/4`.
//   npm test

import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI = join(ROOT, "packages", "cli", "compiler", "cli.ts");
const env = { ...process.env, NATIVE_WPT: join(ROOT, "no-such-wpt-checkout") };

let failed = 0;
function check(name: string, args: string[], code: number, text: string): void {
  const run = spawnSync(process.execPath, [CLI, "wpt", "run", ...args], { encoding: "utf8", env });
  const output = `${run.stdout}${run.stderr}`;
  const ok = run.status === code && output.includes(text);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — exit ${run.status}: ${output.trim().slice(0, 200)}`}`);
}

check("a trailing --shard fails", ["--shard"], 2, "--shard needs a value");
check("a trailing --smoke fails", ["--smoke"], 2, "--smoke needs a value");
check("an unknown option fails", ["--bogus"], 2, "unknown option --bogus");
check("an out-of-range shard fails", ["--shard", "0/4"], 2, "outside 1..4");
check("--shard= is parsed", ["--shard=1/4"], 1, "no WPT checkout");
check("--smoke= is parsed", ["--smoke=0.2"], 1, "no WPT checkout");
check("--batch is parsed after the unknown-option check", ["--batch", "10"], 1, "no WPT checkout");
check("--jobs is parsed after the unknown-option check", ["--jobs", "2"], 1, "no WPT checkout");
check("--out is parsed after the unknown-option check", ["css/css-grid", "--out", "/tmp/out.json"], 1, "no WPT checkout");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
