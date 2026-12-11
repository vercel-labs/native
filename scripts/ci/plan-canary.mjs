// Decides the post-merge lanes' shards. The unit suite is balanced by each test's recorded
// duration into shards that fit the job cap with room to spare, and the WPT smoke is sampled to
// the run budget and split the way the pull-request lane splits it. The nightly run reuses the
// same WPT sharding with no sample: it covers every runnable page.
//
//   node scripts/ci/plan-canary.mjs [--full] [--github-output "$GITHUB_OUTPUT"] [--json]
//
// Outputs (one block per line in --github-output, or one JSON object in --json):
//   unit_matrix  JSON array of { shard, tests } — the test files each shard runs
//   unit_shards  how many unit shards there are
//   wpt_smoke    the --smoke fraction ("" for the nightly's full run)
//   wpt_shards   how many WPT shards there are
//   wpt_matrix   JSON array of { shard }
//   wpt_pages    the pages the plan covers, after the smoke sample

import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_DIRS, EXTENDED_DIRS } from "../../packages/cli/compiler/wpt-dirs.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TESTS = join(ROOT, "packages", "cli", "tests");
const DURATIONS = join(dirname(fileURLToPath(import.meta.url)), "unit-durations.json");
const RESULTS = join(ROOT, "packages", "cli", "wpt", "results.json");

/** Tests in tests/ that are helpers, local-only checks or another host's. */
// tests/examples.ts builds and runs every example; the examples lane does that in its own
// shards, so it is not a unit test the unit matrix may schedule (its real cost is hours, not the
// 180 s an unrecorded test is assumed to take, which put it in a unit shard in run 100).
const NOT_TESTS = new Set(["suite.ts", "scratch.ts", "png.ts", "wpt-regressions.ts", "lorenz.ts", "examples.ts"]);
const OTHER_HOST = [
  /^accessibility-ax\.ts$/,
  /^compositor-metal\.ts$/,
  /^release-macos\.ts$/,
  /^ime\.ts$/,
  /^uia(-patterns)?\.ts$/,
  /^windows.*\.ts$/,
];

/** About ninety minutes of tests per unit shard: the 180-minute job cap less a cold host build,
 *  the checkout and the cache restore, with headroom for a slow runner. */
const UNIT_BUDGET_SECONDS = 5400;
/** One WPT shard's checkout, compile and fetch, then the measured cost of a page. */
const WPT_SETUP_SECONDS = 433;
const WPT_PAGE_SECONDS = 19.6;
/** The wall time a WPT shard targets, four times the pull-request lane's own page budget. */
const WPT_SHARD_SECONDS = 45 * 60;
/** The pages a smoke run covers at most; the nightly has no limit. */
const SMOKE_PAGES = 400;
/** The committed results count fewer pages than the pinned checkout runs (see select-pr.mjs). */
const RESULTS_TO_RUNNABLE = 1.5;
/** Smoke keeps at least fifteen pages of every directory, as the runner's own sampling does. */
const MIN_PER_DIR = 15;
/** GitHub starts at most 256 jobs from one matrix, so the full run's last shards take more
 *  pages rather than the run growing past the limit. */
const MAX_WPT_SHARDS = 256;

function testsInTree() {
  if (!existsSync(TESTS)) return [];
  return readdirSync(TESTS)
    .filter((file) => file.endsWith(".ts") && !NOT_TESTS.has(file))
    .filter((file) => !OTHER_HOST.some((pattern) => pattern.test(file)))
    .sort();
}

/** The unit shards: longest test first, each to the least-loaded shard, growing while any shard
 *  is over the budget. The same least-loaded shape select-pr.mjs uses. */
function unitShards() {
  const recordings = JSON.parse(readFileSync(DURATIONS, "utf8"));
  const seconds = (test) => Number(recordings.tests[test] ?? recordings._default ?? 180);
  const tests = testsInTree();
  const total = tests.reduce((sum, test) => sum + seconds(test), 0);
  const ordered = [...tests].sort((a, b) => seconds(b) - seconds(a));
  const assign = (count) => {
    const shards = Array.from({ length: count }, () => ({ tests: [], load: 0 }));
    for (const test of ordered) {
      let least = 0;
      for (let at = 1; at < shards.length; at++) if (shards[at].load < shards[least].load) least = at;
      shards[least].tests.push(test);
      shards[least].load += seconds(test);
    }
    return shards;
  };
  let count = Math.max(1, Math.ceil(total / UNIT_BUDGET_SECONDS));
  let shards = assign(count);
  while (Math.max(...shards.map((shard) => shard.load)) > UNIT_BUDGET_SECONDS) {
    count++;
    shards = assign(count);
  }
  return shards.map((shard, at) => ({ shard: at + 1, tests: shard.tests.sort().join(" "), seconds: Math.round(shard.load) }));
}

/** Every directory the post-merge smoke run covers: the runner's default set, the same list a
 *  bare `native wpt run` takes. The extended html areas are a whole-suite cost (their pages are
 *  many and slow), so the smoke leaves them to the weekly full run rather than sampling them on
 *  every merge. */
const SMOKE_DIRS = [...new Set(DEFAULT_DIRS)].sort();

/** Every directory the weekly full run covers: the default set plus the extended html areas, the
 *  same list `--set extended` runs. One source for the runner and the plan means the pages a shard
 *  is sized for are the pages it executes. */
const FULL_DIRS = [...new Set([...DEFAULT_DIRS, ...EXTENDED_DIRS])].sort();

/** Runnable pages per WPT directory, from the committed results. */
function pagesByDir(directories) {
  const counts = new Map();
  if (!existsSync(RESULTS)) return counts;
  const result = JSON.parse(readFileSync(RESULTS, "utf8"));
  for (const test of result.results ?? []) {
    if (test.status === "skip") continue;
    const path = String(test.path ?? "");
    const dir = [...directories]
      .filter((candidate) => path === candidate || path.startsWith(`${candidate}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (dir !== undefined) counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return counts;
}

/** The WPT plan: the directories the lane covers, the sample fraction, the pages it covers and the
 *  shard count. */
function wptPlan(full) {
  const dirs = full ? FULL_DIRS : SMOKE_DIRS;
  const counts = pagesByDir(dirs);
  const runnable = [...dirs].reduce((sum, dir) => sum + Math.ceil((counts.get(dir) ?? 0) * RESULTS_TO_RUNNABLE), 0);
  const smoke = full || runnable === 0
    ? ""
    : String(Math.min(0.2, Math.floor((SMOKE_PAGES / runnable) * 1000) / 1000));
  let pages = 0;
  for (const dir of dirs) {
    const run = Math.ceil((counts.get(dir) ?? 0) * RESULTS_TO_RUNNABLE);
    pages += smoke === "" ? run : Math.min(run, Math.max(MIN_PER_DIR, Math.ceil(run * Number(smoke))));
  }
  const target = Math.max(1, Math.floor((WPT_SHARD_SECONDS - WPT_SETUP_SECONDS) / WPT_PAGE_SECONDS));
  const perShard = Math.max(target, Math.ceil(pages / MAX_WPT_SHARDS));
  const shards = Math.max(1, Math.ceil(pages / perShard));
  return { dirs, smoke, pages, shards, perShard, matrix: Array.from({ length: shards }, (_, at) => ({ shard: at + 1 })) };
}

function main() {
  const argv = process.argv.slice(2);
  const value = (name) => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const full = argv.includes("--full");
  const units = unitShards();
  const wpt = wptPlan(full);
  const plan = {
    unit_matrix: JSON.stringify(units.map(({ shard, tests }) => ({ shard, tests }))),
    unit_shards: String(units.length),
    wpt_smoke: wpt.smoke,
    wpt_shards: String(wpt.shards),
    wpt_matrix: JSON.stringify(wpt.matrix),
    wpt_pages: String(wpt.pages),
    // The directories the lane runs, spelled out for the runner: the smoke takes the default set,
    // the full run the extended one, and either way the runner's compiled-in default cannot widen
    // or narrow the lane behind the plan's back.
    wpt_dirs: wpt.dirs.join(" "),
  };
  const output = value("--github-output");
  if (output !== undefined) {
    for (const [key, text] of Object.entries(plan)) {
      appendFileSync(output, `${key}<<PLAN_${key}\n${text}\nPLAN_${key}\n`);
    }
  }
  if (argv.includes("--json")) {
    console.log(JSON.stringify({ ...plan, unit: units, wpt }, null, 2));
  } else {
    for (const unit of units) {
      console.log(`unit ${unit.shard}/${units.length}: ${Math.round(unit.seconds / 60)} min, ${unit.tests.split(" ").length} files`);
    }
    console.log(`wpt: smoke ${wpt.smoke === "" ? "none" : wpt.smoke}, ${wpt.pages} pages, ${wpt.shards} shards of ${wpt.perShard} pages`);
    for (const key of Object.keys(plan)) console.log(`${key}=${key === "unit_matrix" || key === "wpt_matrix" ? plan[key].slice(0, 60) + "…" : plan[key]}`);
  }
}

main();
