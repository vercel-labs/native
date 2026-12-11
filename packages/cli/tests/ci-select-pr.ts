// What a pull request runs: docs-only leaves the code lanes off, deferred stacks run checks only,
// a layout change selects its WPT directories and compiled tests, and shared ground runs the core
// smoke set plus examples.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "select-pr.mjs");
const dir = mkdtempSync(join(tmpdir(), "native-select-pr-"));

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function plan(paths: string[], flags: string[] = [], env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const changed = join(dir, `changed-${Math.random().toString(16).slice(2)}.txt`);
  writeFileSync(changed, paths.join("\n"));
  const run = spawnSync(process.execPath, [SCRIPT, "--changed", changed, "--json", ...flags], { encoding: "utf8", env });
  if (run.status !== 0) throw new Error(`${run.stdout}${run.stderr}`);
  return JSON.parse(run.stdout) as Record<string, string>;
}

const docs = plan(["README.md", "packages/cli/docs/wpt.md"]);
check("docs-only mode", docs.mode === "docs-only", docs.mode);
check("docs-only builds docs", docs.run_docs_build === "true");
check("docs-only skips WPT", docs.wpt_matrix === "[]");
check("docs-only skips unit tests", docs.unit_matrix === "[]");
check("docs-only skips examples", docs.example_matrix === "[]" && docs.run_examples === "false");
check("docs-only skips the Windows GPU lanes", docs.run_windows_gpu === "false");

const deferred = plan(["packages/cli/runtime/layout/table.ts"], ["--deferred-stack"]);
check("deferred-stack mode", deferred.mode === "deferred-stack", deferred.mode);
check("deferred-stack skips every lane", deferred.wpt_matrix === "[]" && deferred.unit_matrix === "[]" && deferred.example_matrix === "[]");

const table = plan(["packages/cli/runtime/layout/table.ts"]);
const tableDirs = table.wpt_dirs.split(" ");
const tableUnits = JSON.parse(table.unit_matrix) as { shard: number; tests: string }[];
check("a table change selects both table suites", tableDirs.includes("css/css-tables") && tableDirs.includes("css/CSS2/tables"));
check("a table change selects table tests", tableUnits.some((shard) => shard.tests.includes("table-layout.ts")));
check("the WPT shards are sized from the pages", JSON.parse(table.wpt_matrix).length >= 1);
check("a table change does not run examples", table.run_examples === "false");
check("a table change leaves the Windows GPU lanes off", table.run_windows_gpu === "false");

const winGpu = plan(["packages/cli/host/compositor/gpu_d3d12.cpp"]);
check("a Windows GPU source runs the Windows GPU lanes", winGpu.run_windows_gpu === "true", winGpu.run_windows_gpu);
check("a Windows GPU source is not a Linux unit-test shard", winGpu.unit_matrix === "[]", winGpu.unit_matrix);
const winHost = plan(["packages/cli/host/windows.cpp"]);
check("a Windows host change runs the Windows GPU lanes", winHost.run_windows_gpu === "true", winHost.run_windows_gpu);
const winCompositor = plan(["packages/cli/host/compositor/chunks.c"]);
check("a shared compositor source runs the Windows GPU lanes", winCompositor.run_windows_gpu === "true", winCompositor.run_windows_gpu);
const winCompositorHeader = plan(["packages/cli/host/compositor/backend.h"]);
check("a shared compositor header runs the Windows GPU lanes", winCompositorHeader.run_windows_gpu === "true", winCompositorHeader.run_windows_gpu);
const winSmoke = plan(["packages/cli/tests/gpu-d3d12-smoke.ts"]);
check("the device smoke test runs on the Windows GPU lanes, not a Linux shard",
      winSmoke.run_windows_gpu === "true" && winSmoke.unit_matrix === "[]", JSON.stringify(winSmoke));

const shared = plan(["packages/cli/compiler/build.ts"]);
check("shared ground selects the core six", shared.wpt_dirs.split(" ").length === 6, shared.wpt_dirs);
check("shared ground runs examples", shared.run_examples === "true");
check("shared ground fills four example shards", JSON.parse(shared.example_matrix).length === 4);

const full = plan(["README.md"], ["--label", "ci:full"]);
check("ci:full mode", full.mode === "full", full.mode);
check("ci:full runs examples", full.run_examples === "true");
check("ci:full marks the broad WPT run", full.wpt_full === "true");
check("ci:full runs the Windows GPU lanes", full.run_windows_gpu === "true");

const ciOnly = plan([".github/workflows/ci-pr.yml", "scripts/ci/wpt-baseline.mjs"]);
check("a CI-only change uses the WPT smoke sample", ciOnly.wpt_smoke === "0.2", JSON.stringify(ciOnly));
const wptDurations = JSON.parse(readFileSync(join(ROOT, "scripts", "ci", "wpt-durations.json"), "utf8")) as {
  setupSeconds: number;
  secondsPerPage: number;
  laneSeconds: number;
  safety: number;
};
const wptPerShard = Math.max(1, Math.floor(
  ((wptDurations.laneSeconds - wptDurations.setupSeconds) / wptDurations.secondsPerPage) * wptDurations.safety));
const wptShardCount = (plan: Record<string, string>): number => JSON.parse(plan.wpt_matrix as string).length;
const purePages = (plan: Record<string, string>): number =>
  Math.ceil(Math.ceil(Number(plan.wpt_pages) * 1.5) * (plan.wpt_smoke === "" ? 1 : Number(plan.wpt_smoke)));
check(
  "a CI-only change shards its sample within the lane budget",
  wptShardCount(ciOnly) >= 1 && wptShardCount(ciOnly) <= 12 &&
  Math.ceil(purePages(ciOnly) / wptShardCount(ciOnly)) <= wptPerShard,
  `${purePages(ciOnly)} pages in ${wptShardCount(ciOnly)} shards of at most ${wptPerShard}`,
);

const many = plan(["packages/cli/runtime/layout/flex.ts", "packages/cli/runtime/layout/text.ts"]);
check("a pull request over the page cap asks for a smoke sample", Number(many.wpt_pages) > 400 && many.wpt_smoke !== "", `${many.wpt_pages} ${many.wpt_smoke}`);
check("the smoke sample is a fraction", Number(many.wpt_smoke) > 0 && Number(many.wpt_smoke) <= 0.2, many.wpt_smoke);
// The committed results undercount the pages the checkout runs (~1.5x in run 46591762790), so
// the cap is applied to the larger estimate.
const manyPages = Math.ceil(Number(many.wpt_pages) * 1.5) * Number(many.wpt_smoke);
check(
  "a large sample shards its pages within the lane budget",
  manyPages <= 402 && wptShardCount(many) >= 1 && wptShardCount(many) <= 12 &&
  Math.ceil(manyPages / wptShardCount(many)) <= wptPerShard,
  `${manyPages} pages in ${wptShardCount(many)} shards of at most ${wptPerShard}`,
);

const empty = plan([]);
check("an empty change fails closed as a full run", empty.mode === "full" && empty.wpt_dirs.split(" ").length === 6 && empty.run_examples === "true", JSON.stringify(empty));
check("an empty change runs the Windows GPU lanes", empty.run_windows_gpu === "true");

const a11y = plan(["packages/cli/runtime/a11y.ts"]);
check("a directory with no result rows still gets a WPT shard", a11y.wpt_dirs.split(" ").length === 3 && JSON.parse(a11y.wpt_matrix).length >= 1, `${a11y.wpt_dirs} ${a11y.wpt_matrix}`);

const canvas = plan(["packages/cli/runtime/canvas.ts"]);
check("a runtime file (not directory) runs examples", canvas.run_examples === "true", canvas.run_examples);

const root = plan(["package.json"]);
check("the root package.json fails closed to core and examples", root.wpt_dirs.split(" ").length === 6 && root.run_examples === "true", JSON.stringify(root));
check("the lockfile runs examples", plan(["pnpm-lock.yaml"]).run_examples === "true");
check("the CLI package runs examples", plan(["packages/cli/package.json"]).run_examples === "true");

const fullGrid = plan(["packages/cli/runtime/layout/grid.ts"], ["--label", "ci:full"]);
const fullDirs = fullGrid.wpt_dirs.split(" ");
check("ci:full keeps the PR's touched directories", fullDirs.includes("css/css-grid") && fullDirs.length > 6, fullGrid.wpt_dirs);

const brandNew = join(ROOT, "packages", "cli", "tests", "zz-brand-new.ts");
writeFileSync(brandNew, "process.exit(0);\n");
try {
  const newTest = plan(["packages/cli/tests/zz-brand-new.ts"]);
  const newUnits = JSON.parse(newTest.unit_matrix) as { shard: number; tests: string }[];
  check("a brand-new test file is selected", newUnits.some((shard) => shard.tests.includes("zz-brand-new.ts")), newTest.unit_matrix);
} finally {
  rmSync(brandNew, { force: true });
}

const names = readdirSync(join(ROOT, "packages", "cli", "tests"))
  .filter((file) => file.endsWith(".ts") && !file.startsWith("ci-") && file !== "suite.ts")
  .slice(0, 24)
  .map((file) => `packages/cli/tests/${file}`);
const manyTests = plan(names);
const manyShards = JSON.parse(manyTests.unit_matrix) as { shard: number; tests: string }[];
const durations = JSON.parse(readFileSync(join(ROOT, "scripts", "ci", "unit-durations.json"), "utf8")) as {
  _default: number;
  tests: Record<string, number>;
};
const seconds = (test: string): number => Number(durations.tests[test] ?? durations._default ?? 180);
const unitBudget = 1800;
check("24 compiled tests are sharded by their recorded duration",
  manyShards.length >= 2 && manyShards.every((shard) => {
    const tests = shard.tests.split(" ");
    const load = tests.reduce((sum, test) => sum + seconds(test), 0);
    // A test longer than the budget cannot be split; it may sit alone over budget, and the
    // selector is what keeps every other shard under it.
    return load <= unitBudget || Math.max(...tests.map(seconds)) > unitBudget;
  }),
  manyTests.unit_matrix);
const unitTests = manyShards.flatMap((shard) => shard.tests.split(" "));
check("every selected test runs in exactly one shard",
  new Set(unitTests).size === unitTests.length && unitTests.length >= 12 &&
  unitTests.every((test) => names.some((path) => path.endsWith(`/${test}`))),
  manyTests.unit_matrix);
check("no shard carries more than twelve tests", manyShards.every((shard) => shard.tests.split(" ").length <= 12), manyTests.unit_matrix);
check("a shard never pairs smoke with more than its budget in other tests", (() => {
  const smokePlan = plan(["packages/cli/tests/smoke.ts", ...names.filter((path) => !path.endsWith("/smoke.ts")).slice(0, 8)]);
  const shards = JSON.parse(smokePlan.unit_matrix) as { shard: number; tests: string }[];
  const withSmoke = shards.find((shard) => shard.tests.split(" ").includes("smoke.ts"));
  if (withSmoke === undefined) return false;
  return withSmoke.tests.split(" ").reduce((sum, test) => sum + seconds(test), 0) <= unitBudget;
})(), manyTests.unit_matrix);

// No recorded test is longer than the whole budget (classic-scripts.ts was split into three
// files, each about 660 s, for exactly that reason); a later file that grows past it would put a
// shard back over its job cap.
check("no recorded test is longer than the unit budget",
  Object.values(durations.tests).every((recorded) => Number(recorded) <= unitBudget),
  `${Math.max(...Object.values(durations.tests).map(Number))} s`);

// The over-budget rule still holds: a test whose own duration is past the whole budget fills a
// shard by itself and is left out of the packing. The real tree has no such test, so a synthetic
// durations file names one.
const overDurations = join(dir, "over-durations.json");
writeFileSync(overDurations, JSON.stringify({ _default: durations._default, tests: { ...durations.tests, "smoke.ts": 2400 } }));
const overPlan = plan(["packages/cli/tests/smoke.ts", "packages/cli/tests/var-blowup.ts"], [], { ...process.env, NATIVE_UNIT_DURATIONS: overDurations });
const overShards = JSON.parse(overPlan.unit_matrix) as { shard: number; tests: string }[];
const overShard = overShards.find((shard) => shard.tests.includes("smoke.ts"));
check("a test longer than the budget gets a shard of its own",
  overShard !== undefined && overShard.tests === "smoke.ts", overPlan.unit_matrix);
check("and the packing still holds the rest",
  overShards.length === 2 &&
  overShards.filter((shard) => shard !== overShard).map((shard) => shard.tests).join(",") === "var-blowup.ts",
  overPlan.unit_matrix);

// tests/examples.ts builds and runs every example: it is the examples lane's, not a compiled unit
// test that one 40-minute job can finish.
const examplesTest = plan(["packages/cli/tests/examples.ts"]);
const examplesUnits = JSON.parse(examplesTest.unit_matrix) as { shard: number; tests: string }[];
check("a change to tests/examples.ts runs the example shards, not itself as a unit test",
  examplesTest.run_examples === "true" &&
  !examplesUnits.some((shard) => shard.tests.split(" ").includes("examples.ts")) &&
  JSON.parse(examplesTest.example_matrix).length >= 1,
  JSON.stringify(examplesTest));

// A pull request that adds a helper under tests/ gets it named by the base branch's selector (its
// NOT_TESTS list is older than the pull request's tree); the suite must skip the helper, not fail
// the shard with "no such test".
const helperRun = spawnSync(process.execPath, [join(ROOT, "packages/cli/tests/suite.ts"), "png.ts"], { encoding: "utf8" });
check("a helper a selector names is skipped by the suite",
  helperRun.status === 0 && /skipping png\.ts: not a test/.test(`${helperRun.stdout}${helperRun.stderr}`),
  `exit ${helperRun.status}: ${(helperRun.stdout || "").slice(-200)}${(helperRun.stderr || "").slice(-200)}`);

// A helper the harnesses share must live below tests/'s top level: a selector names a changed
// tests/*.ts by its basename and only runs it when tests/<basename> exists, and the base branch's
// selector does not know this tree's helper names. mac-compiler.ts sat at the top level and the
// base selector put it in a shard, which failed with "no such test".
check("the macOS compiler helper is not a top-level tests/*.ts a selector would run",
  !existsSync(join(ROOT, "packages/cli/tests/mac-compiler.ts")) && existsSync(join(ROOT, "packages/cli/tests/mac/clang.ts")),
  "packages/cli/tests/mac/clang.ts");

const direct = plan(["packages/cli/tests/var-blowup.ts"]);
const directUnits = JSON.parse(direct.unit_matrix) as { shard: number; tests: string }[];
check("a changed test runs itself", directUnits.some((shard) => shard.tests.includes("var-blowup.ts")));

const changedFile = join(dir, "output.txt");
writeFileSync(changedFile, "");
const changedOutput = join(dir, "changed-output.txt");
writeFileSync(changedOutput, "README.md\n");
const run = spawnSync(process.execPath, [SCRIPT, "--changed", changedOutput, "--github-output", changedFile], { encoding: "utf8" });
check("github-output mode exits 0", run.status === 0, run.stderr);
const output = readFileSync(changedFile, "utf8");
check("github-output names every key", ["mode", "run_docs_build", "unit_matrix", "wpt_dirs", "wpt_matrix", "wpt_pages", "wpt_smoke", "wpt_full", "run_examples", "example_matrix", "run_windows_gpu"].every((key) => output.includes(`${key}<<`)));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
