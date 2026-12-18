// The post-merge lanes' shard plan: the unit suite is balanced by each test's recorded duration
// into shards that fit the job cap, and the WPT smoke is sampled to the run budget and split at
// about forty-five minutes a shard; the nightly run takes the full set with the same sharding.
//   npm test

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DEFAULT_DIRS, EXTENDED_DIRS } from "../compiler/wpt-dirs.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "plan-canary.mjs");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

interface UnitShard {
  shard: number;
  tests: string;
  seconds: number;
}
interface WptPlan {
  smoke: string;
  pages: number;
  shards: number;
  perShard: number;
  matrix: { shard: number }[];
}
interface Plan {
  unit_matrix: string;
  unit_shards: string;
  wpt_smoke: string;
  wpt_shards: string;
  wpt_matrix: string;
  wpt_pages: string;
  wpt_dirs: string;
  unit: UnitShard[];
  wpt: WptPlan;
}

function plan(flags: string[] = []): Plan {
  const run = spawnSync(process.execPath, [SCRIPT, "--json", ...flags], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`${run.stdout}${run.stderr}`);
  return JSON.parse(run.stdout) as Plan;
}

const smoke = plan();
const unit = smoke.unit;
const allTests = unit.flatMap((shard) => shard.tests.split(" "));
// tests/examples.ts belongs to the examples lane; the unit matrix must never schedule it (its
// builds take hours, and the planner would budget it as an unrecorded 180 s test).
check("the unit matrix leaves examples.ts to the examples lane",
  smoke.unit.every((shard) => !shard.tests.split(" ").includes("examples.ts")),
  smoke.unit.find((shard) => shard.tests.includes("examples.ts"))?.tests ?? "named");

check("every test runs in exactly one shard", new Set(allTests).size === allTests.length && allTests.length > 100,
  `${allTests.length} files`);
check("no unit shard runs past its ninety-minute budget",
  Math.max(...unit.map((shard) => shard.seconds)) <= 5400,
  `${Math.round(Math.max(...unit.map((shard) => shard.seconds)) / 60)} min`);
check("the unit shards are balanced",
  Math.max(...unit.map((shard) => shard.seconds)) - Math.min(...unit.map((shard) => shard.seconds)) <= 600,
  unit.map((shard) => Math.round(shard.seconds / 60)).join(","));
check("the unit matrix has one entry a shard", JSON.parse(smoke.unit_matrix).length === Number(smoke.unit_shards));
check("the unit matrix names the shard's tests",
  (JSON.parse(smoke.unit_matrix) as UnitShard[]).every((shard) => shard.tests.split(" ").length > 0));

check("the smoke samples at most the pull-request fraction",
  Number(smoke.wpt.smoke) > 0 && Number(smoke.wpt.smoke) <= 0.2, smoke.wpt.smoke);
check("the smoke covers fifteen pages of every directory", smoke.wpt.pages >= 63 * 15, String(smoke.wpt.pages));
check("the smoke shards are sized from its pages",
  smoke.wpt.shards === Math.ceil(smoke.wpt.pages / smoke.wpt.perShard),
  `${smoke.wpt.pages} pages, ${smoke.wpt.shards} shards of ${smoke.wpt.perShard}`);
check("the smoke matrix has one entry a shard", JSON.parse(smoke.wpt_matrix).length === Number(smoke.wpt_shards));
// The smoke lane runs the default set; the weekly run adds the extended html areas. Both lists
// have to be the runner's, so a directory the runner knows is never dropped by mistake.
const dirs = smoke.wpt_dirs.split(" ");
const defaultDirs = [...new Set(DEFAULT_DIRS)].sort();
check("the smoke names every directory of the default set", dirs.join(" ") === defaultDirs.join(" "),
  `${dirs.length} directories`);
check("the smoke leaves the extended html areas to the full run",
  ["html/semantics", "html/syntax", "html/rendering"].every((dir) => !dirs.includes(dir)));

const full = plan(["--full"]);
const fullDirs = full.wpt_dirs.split(" ");
const runnerDirs = [...new Set([...DEFAULT_DIRS, ...EXTENDED_DIRS])].sort();
check("the full run names every directory the runner covers", fullDirs.join(" ") === runnerDirs.join(" "),
  `${fullDirs.length} directories`);
check("the html suites are in the full run",
  ["html/semantics", "html/syntax", "html/rendering", "html/webappapis"].every((dir) => fullDirs.includes(dir)));
check("the nightly takes the whole set", full.wpt.smoke === "" && full.wpt.pages > smoke.wpt.pages,
  `${full.wpt.pages} pages against ${smoke.wpt.pages}`);
// The full run's last shards take more pages rather than the matrix growing past its limit.
check("the full run's shards cover its pages",
  full.wpt.perShard >= smoke.wpt.perShard && full.wpt.perShard * full.wpt.shards >= full.wpt.pages,
  `${full.wpt.pages} pages in ${full.wpt.shards} shards of ${full.wpt.perShard}`);
check("the full matrix has one entry a shard", JSON.parse(full.wpt_matrix).length === Number(full.wpt_shards));
// GitHub starts at most 256 jobs from one matrix; the last shards take more pages instead.
check("the full run stays inside the matrix limit", Number(full.wpt_shards) <= 256, full.wpt_shards);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
