// The post-merge lanes' shard plan: the unit suite is balanced by each test's recorded duration
// into shards that fit the job cap, and the WPT smoke is sampled to the run budget and split at
// about forty-five minutes a shard; the nightly run takes the full set with the same sharding.
//   npm test

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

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

const full = plan(["--full"]);
check("the nightly takes the whole set", full.wpt.smoke === "" && full.wpt.pages > smoke.wpt.pages,
  `${full.wpt.pages} pages against ${smoke.wpt.pages}`);
check("the nightly shards hold the same pages a shard", full.wpt.perShard === smoke.wpt.perShard,
  `${full.wpt.perShard}`);
check("the nightly matrix has one entry a shard", JSON.parse(full.wpt_matrix).length === Number(full.wpt_shards));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
