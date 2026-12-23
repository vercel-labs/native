// Runs every test file in tests/, one after another, and fails if any of them fails:
//   npm test                      (typechecks first, in a scratch TMPDIR)
//   node tests/suite.ts dom calc  (just those files)
//   node tests/suite.ts --fast    (the tests that need no compiler or built CLI)
//   node tests/suite.ts --shard 1/4
// A new test only has to be a tests/*.ts file that exits non-zero when it fails; there is no list
// to add it to. Files that aren't tests of their own are named in NOT_TESTS.
//
// --fast is the set a pull request can afford on every push: pure-Node tests and the C harnesses
// that run here, without a scriptc compile or a built CLI. A test that builds an app through the
// compiler stays in the full suite. --shard takes the sorted selection round-robin, so the files
// one job runs are the same whichever machine runs it.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseShard } from "../compiler/wpt-select.ts";

const DIR = dirname(fileURLToPath(import.meta.url));

/** Helpers, tools and local-only checks that live in tests/ but aren't part of the suite. */
const NOT_TESTS = new Set([
  "suite.ts",
  "scratch.ts", // the TMPDIR wrapper npm test runs this file in
  "png.ts", // the PNG reader the pixel tests import
  "wpt-regressions.ts", // compares WPT results with a git revision; run by hand or by a gate
  "lorenz.ts", // needs a fixture outside the repository
]);

/**
 * Tests that need no compiler, built CLI or native host of their own. They are the first thing a
 * pull request runs: the parsers, cache keys, selectors, packaging and the C harnesses, which fail
 * in seconds when the change broke one of them. Keeping the list explicit means adding a compiled
 * test to it is a decision, not an accident.
 */
export const FAST_TESTS: ReadonlySet<string> = new Set([
  "app-info.ts",
  "audio-decode-limits.ts",
  "board-server.ts",
  "build-cache.ts",
  "build-dir-links.ts",
  "canvas-premultiply.ts",
  "ci-fast-tier.ts",
  "ci-flake-log.ts",
  "ci-green-next.ts",
  "ci-quarantine.ts",
  "ci-plan-canary.ts",
  "ci-select-pr.ts",
  "ci-select-wpt-dirs.ts",
  "ci-suite-import.ts",
  "ci-test-dev.ts",
  "ci-wpt-baseline.ts",
  "ci-wpt-cli.ts",
  "ci-wpt-gate.ts",
  "cjs-vendoring.ts",
  "clipboard-html.ts",
  "compositor-core.ts",
  "data-image-limits.ts",
  "device-scale.ts",
  "dev-host-warm.ts",
  "dev-trace.ts",
  "diagnostics.ts",
  "directive-prologue.ts",
  "element-set.ts",
  "example-coverage.ts",
  "feature-examples.ts",
  "features.ts",
  "example-selection.ts",
  "host-compiler.ts",
  "html-parse.ts",
  "individual-transform-calc.ts",
  "jsx-dev-runtime-types.ts",
  "linux-host-open.ts",
  "linux-image-limits.ts",
  "linux-window-live.ts",
  "linux-window-x11-live.ts",
  "linux-window.ts",
  "metallib-target.ts",
  "package-imports.ts",
  "package-linux.ts",
  "picker-sources.ts",
  "png-decode.ts",
  "props.ts",
  "refresh-schedule.ts",
  "release-target.ts",
  "rendered-rules.ts",
  "rollout-server.ts",
  "scripts-names.ts",
  "selector-parse-depth.ts",
  "selector-scan-depth.ts",
  "selectors-has-meta.ts",
  "shaders-slang.ts",
  "shipped-source-imports.ts",
  "svg-filter-core.ts",
  "testharness-helpers.ts",
  "transform-math.ts",
  "unicode-bidi.ts",
  "vendored-declaration-pairing.ts",
  "vk-backend-smoke.ts",
  "vk-raster-host.ts",
  "vk-raster-seam.ts",
  "vk-present-live.ts",
  "websocket-receiver.ts",
  "wpt-pin.ts",
  "wpt-select.ts",
]);

export function main(): void {
  const argv = process.argv.slice(2);
  let fast = false;
  let shardSpec: string | undefined;
  const wanted: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === "--fast") fast = true;
    else if (arg === "--shard") {
      shardSpec = argv[++at];
      if (shardSpec === undefined) {
        console.error("native: --shard takes <index>/<count>, as 1/4");
        process.exit(2);
      }
    } else if (arg.startsWith("--")) {
      console.error(`native: unknown argument ${arg}`);
      process.exit(2);
    } else wanted.push(arg.endsWith(".ts") ? arg : `${arg}.ts`);
  }
  let shard;
  try {
    shard = parseShard(shardSpec);
  } catch (error) {
    console.error(`native: ${(error as Error).message}`);
    process.exit(2);
  }

  const present = readdirSync(DIR).filter((f) => f.endsWith(".ts") && !NOT_TESTS.has(f));
  const unknownFast = [...FAST_TESTS].filter((name) => !present.includes(name));
  if (unknownFast.length > 0) {
    console.error(`native: --fast names tests that are not in tests/: ${unknownFast.join(", ")}`);
    process.exit(2);
  }
  let files = present
    .filter((f) => !fast || FAST_TESTS.has(f))
    .filter((f) => wanted.length === 0 || wanted.includes(f))
    .sort();
  // A name that exists in tests/ but is not a test of its own — a helper the suite's NOT_TESTS
  // names, which a selector running the base branch's older list can still put in a shard — is
  // skipped with a note, not called a typo: a pull request that adds a helper must not fail its
  // own unit shard. A name that is nothing at all stays an error.
  const helpers = wanted.filter((w) => !files.includes(w) && existsSync(join(DIR, w)) && !present.includes(w));
  const missing = wanted.filter((w) => !files.includes(w) && !helpers.includes(w));
  if (helpers.length > 0) console.log(`skipping ${helpers.join(", ")}: not a test`);
  if (missing.length > 0) {
    console.error(`no such test${fast ? " in --fast" : ""}: ${missing.join(", ")}`);
    process.exit(2);
  }
  files = files.filter((_, at) => at % shard.count === shard.index);

  const failed: string[] = [];
  const started = performance.now();
  for (const file of files) {
    console.log(`\n# ${file}`);
    const t = performance.now();
    const r = spawnSync(process.execPath, [join(DIR, file)], { stdio: "inherit" });
    const secs = ((performance.now() - t) / 1000).toFixed(1);
    if (r.status !== 0) {
      failed.push(file);
      console.log(`# ${file} FAILED (exit ${r.status ?? r.signal}, ${secs}s)`);
    } else {
      console.log(`# ${file} ok (${secs}s)`);
    }
  }

  const total = ((performance.now() - started) / 1000).toFixed(0);
  if (files.length === 0) {
    console.log("no test files selected");
    process.exit(0);
  }
  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${files.length} test files failed (${total}s): ${failed.join(", ")}`);
    process.exit(1);
  }
  console.log(`\nall ${files.length} test files passed (${total}s)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
