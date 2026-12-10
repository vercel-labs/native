// Decides what a pull request runs. The workflow calls this from the base branch with the
// pull request's changed-file list, so a pull request cannot widen its own exemptions.
//
// Outputs (one per line in --github-output, or one JSON object in --json):
//   mode             docs-only | deferred-stack | pr | full
//   run_docs_build   true when docs changed (or a full run)
//   unit_matrix      JSON array of { shard, tests } for the compiled unit tests
//   wpt_dirs         space-separated WPT directories
//   wpt_matrix       JSON array of { shard } for the WPT page shards
//   wpt_pages        runnable pages those directories hold
//   wpt_full         true when the label asks for the broad smoke set
//   run_examples     true when the change can reach an example
//   example_matrix   JSON array of { shard, examples }
//   run_windows_gpu  true when the change reaches the Windows D3D12 backend or its build
//
//   node scripts/ci/select-pr.mjs --changed changed.txt --github-output "$GITHUB_OUTPUT"
//   node scripts/ci/select-pr.mjs --changed changed.txt --label ci:full --json
//   node scripts/ci/select-pr.mjs --changed changed.txt --deferred-stack

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_DIRS, KNOWN_WPT_DIRS, selectWptDirs } from "./select-wpt-dirs.mjs";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TESTS = join(ROOT, "packages", "cli", "tests");
const RESULTS = join(ROOT, "packages", "cli", "wpt", "results.json");

/** Tests in tests/ that are helpers, local-only checks or another host's. */
const NOT_TESTS = new Set(["suite.ts", "scratch.ts", "png.ts", "wpt-regressions.ts", "lorenz.ts", "examples.ts", "classic-scripts-harness.ts"]);

/** The recorded unit durations. A test points NATIVE_UNIT_DURATIONS at a synthetic file to pin a
 *  rule the real tree no longer exercises: every recorded test now fits the unit budget. */
const UNIT_DURATIONS = process.env.NATIVE_UNIT_DURATIONS ||
  join(dirname(fileURLToPath(import.meta.url)), "unit-durations.json");
const OTHER_HOST = [
  /^accessibility-ax\.ts$/,
  /^compositor-metal\.ts$/,
  /^release-macos\.ts$/,
  /^ime\.ts$/,
  /^uia(-patterns)?\.ts$/,
  /^windows.*\.ts$/,
  // The D3D12 device smoke test compiles for Windows and runs there; the Windows GPU lane owns it.
  /^gpu-d3d12-smoke\.ts$/,
];

/** Stems a changed file's tests can also be named after. */
const ALIASES = {
  "packages/cli/shared/css/vars.ts": ["var", "cssom-var"],
  "packages/cli/runtime/layout/table.ts": ["table", "collapsed-borders"],
  "packages/cli/shared/css/properties/table.ts": ["table", "collapsed-borders"],
  "packages/cli/runtime/layout/flex.ts": ["flex"],
  "packages/cli/runtime/layout/grid.ts": ["grid"],
  "packages/cli/runtime/layout/box.ts": ["box"],
  "packages/cli/runtime/layout/block.ts": ["block"],
  "packages/cli/runtime/layout/inline.ts": ["inline"],
  "packages/cli/runtime/layout/multicol.ts": ["multicol"],
  "packages/cli/runtime/layout/floats.ts": ["float"],
};

const DOCS = [/\.md$/, /^apps\/docs\//, /^packages\/cli\/docs\//, /^LICENSE$/, /^\.github\/ISSUE_TEMPLATE\//];
/** Changes that only touch CI itself: they run the small WPT smoke sample, not the core set. */
const CI_ONLY = [
  /^\.github\/workflows\//,
  /^scripts\/ci\//,
  /^packages\/cli\/tests\/(ci-|suite\.ts$|flaky-quarantine\.json$)/,
];
/** The Windows GPU backend and the build wiring it compiles through. A change to any of these
 *  runs the Windows host's cross-compile and the D3D12 WARP smoke lanes; nothing else does. */
const WINDOWS_GPU = [
  /^packages\/cli\/host\/windows\.cpp$/,
  // Every compositor source and header: the shared core (compositor.c, layers.c, tiles.c,
  // chunks.c and their headers), the D3D11 and D3D12 backends, the layouts and manifests. A
  // change to any of them is compiled into the Windows host, so it needs both lanes even when
  // the file is shared with macOS or Linux.
  /^packages\/cli\/host\/compositor\/[^/]+\.(c|cpp|h)$/,
  // The other headers windows.cpp includes, and the SVG filter the Windows host compiles.
  /^packages\/cli\/host\/(windows_gl|premultiply|clipboard-html)\.h$/,
  /^packages\/cli\/host\/svg-filter\.(c|h)$/,
  /^packages\/cli\/compiler\/native-host\.ts$/,
  /^packages\/cli\/tests\/gpu-d3d12-smoke\.(cpp|ts)$/,
  /^\.github\/workflows\/ci-pr\.yml$/,
  /^scripts\/ci\/select-pr\.mjs$/,
];
/** A four-core hosted runner completes about seven batches (70 pages) in the 30-minute WPT lane. */
const PR_PAGE_CAP = 400;
/**
 * The committed results count fewer pages than the pinned checkout runs: in run 46591762790 the
 * six core directories held 981 result rows but 1,484 runnable pages (371 per shard). Size the
 * shards from the larger number so a shard holds about a hundred pages on a four-core runner.
 */
const RESULTS_TO_RUNNABLE = 1.5;
const EXAMPLES = [
  /^examples\//,
  /^packages\/cli\/tests\/examples\.ts$/,
  /^packages\/cli\/compiler\//,
  /^packages\/cli\/host\//,
  /^packages\/cli\/runtime\/(canvas|webgl|paint|compositor|animation|app)(\/|\.ts$)/,
  /^packages\/cli\/shared\/css\/(anim|transforms|filters|gradients|shadows)\.ts$/,
  /^package\.json$/,
  /^turbo\.json$/,
  /^tsconfig\.base\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^packages\/cli\/package\.json$/,
];

function isDocs(path) {
  return DOCS.some((pattern) => pattern.test(path));
}

function testsInTree() {
  if (!existsSync(TESTS)) return [];
  return readdirSync(TESTS)
    .filter((file) => file.endsWith(".ts") && !NOT_TESTS.has(file))
    .filter((file) => !OTHER_HOST.some((pattern) => pattern.test(file)));
}

/** The compiled tests a changed source file is likely to exercise. */
function subsystemTests(path, tests) {
  const base = path.split("/").at(-1).replace(/\.[^.]+$/, "");
  const stems = [base, ...(ALIASES[path] ?? [])];
  return tests.filter((file) => {
    const name = file.replace(/\.ts$/, "");
    return stems.some((stem) => name === stem || name.startsWith(`${stem}-`) || name.endsWith(`-${stem}`));
  });
}

/** Runnable pages per WPT directory, from the committed results; skip does not run. */
function pagesByDir() {
  const counts = new Map();
  if (!existsSync(RESULTS)) return counts;
  const result = JSON.parse(readFileSync(RESULTS, "utf8"));
  for (const test of result.results ?? []) {
    if (test.status === "skip") continue;
    const path = String(test.path ?? "");
    const dir = [...KNOWN_WPT_DIRS]
      .filter((candidate) => path === candidate || path.startsWith(`${candidate}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (dir !== undefined) counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return counts;
}

/** The example shards from example-selection.ts, at one example per shard. */
function exampleShards(changedFile, full) {
  const output = join(dirname(changedFile), "example-shards.txt");
  rmSync(output, { force: true });
  const args = [
    join(ROOT, "packages", "cli", "scripts", "example-selection.ts"),
    "--changed", changedFile,
    "--shards", "4",
    "--per-shard", "1",
    "--github-output", output,
  ];
  if (full) args.push("--all");
  const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`example-selection failed: ${run.stdout}${run.stderr}`);
  const block = /^shards<<EXAMPLE_SHARDS\n([\s\S]*?)\nEXAMPLE_SHARDS$/m.exec(readFileSync(output, "utf8"));
  if (block === null) throw new Error("example-selection wrote no shards");
  return block[1].split("\n").map((line) => line.split(/\s+/).filter((name) => name !== ""));
}

function append(output, key, value) {
  const delimiter = `EOF_${key}`;
  output.push(`${key}<<${delimiter}`, String(value), delimiter);
}

function main() {
  const argv = process.argv.slice(2);
  const value = (name) => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const changedFile = value("--changed");
  if (changedFile === undefined) {
    console.error("usage: node scripts/ci/select-pr.mjs --changed <file> [--label labels] [--deferred-stack] [--json]");
    process.exit(2);
  }
  const labels = (value("--label") ?? "").split(",").map((label) => label.trim());
  const changed = readFileSync(changedFile, "utf8")
    .split("\n")
    .map((line) => line.trim().replace(/^\.\//, ""))
    .filter((line) => line !== "");

  const full = labels.includes("ci:full");
  const deferred = argv.includes("--deferred-stack");
  const empty = changed.length === 0;
  const broad = full || empty;
  const docsOnly = !empty && changed.every(isDocs);
  const ciOnly = !empty && changed.every((path) => CI_ONLY.some((pattern) => pattern.test(path)));
  const mode = deferred ? "deferred-stack" : full || empty ? "full" : docsOnly ? "docs-only" : "pr";

  let unitMatrix = [];
  let wptDirs = [];
  let wptMatrix = [];
  let wptPages = 0;
  let wptSmoke = "";
  let exampleMatrix = [];
  let runExamples = false;
  let runWindowsGpu = false;
  if (mode === "pr" || mode === "full") {
    const tests = testsInTree();
    const direct = changed
      .filter((path) => path.startsWith("packages/cli/tests/") && path.endsWith(".ts"))
      .map((path) => path.split("/").at(-1))
      .filter((file) => !NOT_TESTS.has(file) && !OTHER_HOST.some((pattern) => pattern.test(file)))
      .filter((file, at, all) => all.indexOf(file) === at)
      .filter((file) => existsSync(join(TESTS, file)));
    const matched = [];
    for (const path of changed) {
      if (!/^packages\/cli\/(runtime|shared|compiler)\//.test(path)) continue;
      for (const test of subsystemTests(path, tests)) if (!matched.includes(test)) matched.push(test);
    }
    // Direct changes come first, so a new test is never dropped by the cap in favour of a
    // subsystem match. At most twelve tests run in a shard.
    const selected = [...new Set([...direct, ...matched])].slice(0, 24).sort();
    if (selected.length > 0) {
      // Shards are sized by how long their tests take, not by how many there are: a shard has a
      // job timeout, and smoke alone runs for over twenty minutes. A test's recorded duration
      // (unit-durations.json) sets its cost; the least-loaded shard takes each next test, the
      // longest first, and the shard count grows until every shard fits the test-time budget
      // (the 35-minute job less its setup). A large pull request therefore gets an extra shard
      // instead of a shard that runs out of time.
      const durations = JSON.parse(readFileSync(UNIT_DURATIONS, "utf8"));
      const seconds = (test) => Number(durations.tests[test] ?? durations._default ?? 180);
      const budget = 1800;
      const maxShards = 6;
      const ordered = [...selected].sort((a, b) => seconds(b) - seconds(a));
      // A test longer than the whole budget fills a shard alone whatever the count: give it one
      // of its own and pack only the rest, so it neither stretches a shard nor makes the planner
      // add shards that cannot help.
      const alone = ordered.filter((test) => seconds(test) > budget);
      const within = ordered.filter((test) => seconds(test) <= budget);
      // Twelve files a shard at most, whatever their durations: a shard's journal and summary stay
      // readable, and the count starts high enough to promise it.
      const perShardCap = 12;
      const assign = (count) => {
        const shards = Array.from({ length: count }, () => ({ tests: [], load: 0 }));
        for (const test of within) {
          let least = -1;
          for (let at = 0; at < shards.length; at++) {
            if (shards[at].tests.length >= perShardCap) continue;
            if (least < 0 || shards[at].load < shards[least].load) least = at;
          }
          if (least < 0) least = 0;
          shards[least].tests.push(test);
          shards[least].load += seconds(test);
        }
        return shards;
      };
      let count = Math.max(1, Math.min(maxShards, Math.ceil(within.length / perShardCap)));
      let shards = assign(count);
      while (count < maxShards && count < within.length && Math.max(...shards.map((s) => s.load)) > budget) {
        count++;
        shards = assign(count);
      }
      const groups = [
        ...alone.map((test) => [test]),
        ...shards.filter((forShard) => forShard.tests.length > 0).map((forShard) => forShard.tests),
      ];
      unitMatrix = groups.map((tests, at) => ({ shard: at + 1, tests: [...tests].sort().join(" ") }));
    }

    wptDirs = broad ? [...new Set([...CORE_DIRS, ...selectWptDirs(changed)])].sort() : selectWptDirs(changed);
    const counts = pagesByDir();
    wptPages = wptDirs.reduce((sum, dir) => sum + (counts.get(dir) ?? 0), 0);
    // A CI-only change cannot reach a page's rendering, so the core set would spend the whole
    // budget compiling pages the change cannot affect. Run its deterministic 20% sample instead.
    if (ciOnly && wptDirs.length > 0) wptSmoke = "0.2";
    // A four-core hosted runner completes about seven batches (70 pages) in the 30-minute WPT
    // lane, so a pull request runs at most 400 runnable pages, sampled at up to 20%, in up to
    // six shards of about 70.
    const runnablePages = Math.ceil(wptPages * RESULTS_TO_RUNNABLE);
    if (wptDirs.length > 0 && runnablePages > PR_PAGE_CAP) {
      // Round the fraction down so the sampled pages stay under the cap; 0.2 is the most taken.
      const capSmoke = Math.min(0.2, Math.floor((PR_PAGE_CAP / runnablePages) * 1000) / 1000);
      wptSmoke = wptSmoke === "" ? String(capSmoke) : String(Math.min(Number(wptSmoke), capSmoke));
    }
    // The pages the runner will actually take: --smoke keeps at least fifteen pages of every
    // selected directory (a suite is never sampled away), and it samples before it shards, so
    // this is the total the shards divide.
    const dirPages = pagesByDir();
    const sampledPages = wptDirs.reduce((sum, dir) => {
      const run = Math.ceil((dirPages.get(dir) ?? 0) * RESULTS_TO_RUNNABLE);
      if (wptSmoke === "") return sum + run;
      return sum + Math.min(run, Math.max(15, Math.ceil(run * Number(wptSmoke))));
    }, 0);
    // A selected directory with no rows in the committed results (the accessibility suites are
    // one) still needs a job: the shard count is a budget, not a reason to run nothing. The lane
    // has a 45-minute budget, and after the measured setup a page takes about 19.6 s, so a shard
    // gets the pages that fit with a margin; a large directory set grows the shard count (up to
    // twelve) rather than overrunning the cap.
    if (wptDirs.length > 0) {
      const durations = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "wpt-durations.json"), "utf8"));
      const perShard = Math.max(1, Math.floor(((Number(durations.laneSeconds) - Number(durations.setupSeconds)) /
        Number(durations.secondsPerPage)) * Number(durations.safety)));
      const count = Math.min(12, Math.max(1, Math.ceil(Math.max(1, sampledPages) / perShard)));
      wptMatrix = Array.from({ length: count }, (_, at) => ({ shard: at + 1 }));
    }

    runExamples = broad || changed.some((path) => EXAMPLES.some((pattern) => pattern.test(path)));
    // A Windows GPU change compiles the Win32 host for x86_64-windows-gnu on Linux and runs the
    // D3D12 device/smoke lane on Windows. The full run takes every lane; nothing else does.
    runWindowsGpu = broad || changed.some((path) => WINDOWS_GPU.some((pattern) => pattern.test(path)));
    if (runExamples) {
      exampleMatrix = exampleShards(changedFile, broad)
        .map((examples, at) => ({ shard: at + 1, examples: examples.join(" ") }))
        .filter((shard) => shard.examples !== "");
    }
  }

  const result = {
    mode,
    run_docs_build: String(mode === "full" || changed.some(isDocs)),
    unit_matrix: JSON.stringify(unitMatrix),
    wpt_dirs: wptDirs.join(" "),
    wpt_matrix: JSON.stringify(wptMatrix),
    wpt_pages: String(wptPages),
    // A pull request runs at most 400 runnable pages, up to six shards of about 70 on a four-core
    // runner. Above that the deterministic sample keeps it under the cap; the workflow passes
    // it as --smoke.
    wpt_smoke: wptSmoke,
    wpt_full: String(broad),
    run_examples: String(runExamples),
    example_matrix: JSON.stringify(exampleMatrix),
    run_windows_gpu: String(runWindowsGpu),
  };

  const outputFile = value("--github-output");
  if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  if (outputFile !== undefined) {
    const lines = [];
    for (const [key, resultValue] of Object.entries(result)) append(lines, key, resultValue);
    appendFileSync(outputFile, `${lines.join("\n")}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
