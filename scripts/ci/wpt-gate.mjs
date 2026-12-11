// Checks the WPT results a CI job produced before any pass/fail comparison: every page must have
// built, the error rate must stay small, and no page that passed on the Linux baseline may have
// regressed. A page Chrome itself fails is not a regression (the runtime does not ship it yet).
//
//   node scripts/ci/wpt-gate.mjs --results shard-*.json --native-baseline baseline.json [--chrome-baseline chrome.json] [--base-ref canary] [--out merged.json] [--summary summary.md]
//
// The Chrome baseline is the pinned headless Chrome verdict for every page. Live Chrome runs on
// deltas are a separate, optional pass; this gate's verdict is the two baselines plus batch
// validity. Without a native baseline, the pages the base branch's committed results do not
// record as a pass are known: a page that already failed has no passing behaviour to regress, and
// its failure mode can differ between the committed macOS run and this Linux run. Only new errors
// count toward the cap. Once a native Linux baseline exists, its statuses are authoritative and
// the strict rule applies.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const STATUSES = new Set(["pass", "fail", "skip", "error", "crash"]);
const RUNNABLE = new Set(["pass", "fail", "error", "crash"]);

/** Reads a results file: `{ wpt, results: [{ path, kind, status, reason }] }`. */
export function readResults(path) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  const results = Array.isArray(data) ? data : data.results;
  if (!Array.isArray(results)) throw new Error(`${path} has no results array`);
  for (const result of results) {
    if (typeof result.path !== "string" || !STATUSES.has(result.status))
      throw new Error(`${path}: bad result ${JSON.stringify(result).slice(0, 120)}`);
  }
  return results;
}

/** Runs git in a checkout and returns its stdout, or null when the command fails. */
function git(cwd, args) {
  // The committed results are several megabytes; the default 1 MB buffer truncates `git show`.
  const run = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return run.status === 0 && run.error === undefined ? run.stdout : null;
}

/**
 * The pages the base branch's committed results do not record as a pass: error, crash and fail.
 * A page that already failed has no passing behaviour to regress, and a cross-platform fallback
 * (the committed results are macOS, the run is Linux) must not call its different failure mode a
 * new error. The gate reads them from the base commit, never from the pull request's tree, so a
 * pull request that edits results.json cannot widen its own known list. A missing, empty or
 * unreadable base answers nothing, and the gate then treats every error as new, as it does
 * without a baseline.
 */
export function knownNonPassFromBase(baseRef, cwd = process.cwd()) {
  if (typeof baseRef !== "string" || baseRef === "" || baseRef.startsWith("-")) return [];
  if (spawnSync("git", ["check-ref-format", "--branch", baseRef]).status !== 0) return [];
  let rev = `origin/${baseRef}`;
  if (git(cwd, ["rev-parse", "--verify", "--quiet", rev]) === null) {
    if (git(cwd, ["fetch", "--no-tags", "--depth=1", "origin", baseRef]) === null) return [];
    rev = "FETCH_HEAD";
  }
  const out = git(cwd, ["show", `${rev}:packages/cli/wpt/results.json`]);
  if (out === null || out.trim() === "") return [];
  try {
    const data = JSON.parse(out);
    const results = Array.isArray(data) ? data : data.results;
    if (!Array.isArray(results)) return [];
    return results.filter((result) => result?.status === "error" || result?.status === "crash" || result?.status === "fail");
  } catch {
    return [];
  }
}

/** Merges shard results, rejecting two verdicts for the same page. */
export function mergeResults(files) {
  const merged = new Map();
  let wpt;
  for (const file of files) {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (typeof data.wpt === "string") {
      if (wpt !== undefined && wpt !== data.wpt) throw new Error(`results disagree on the WPT revision: ${wpt} vs ${data.wpt}`);
      wpt = data.wpt;
    }
    for (const result of readResults(file)) {
      const previous = merged.get(result.path);
      if (previous !== undefined && previous.status !== result.status)
        throw new Error(`${result.path} has two verdicts: ${previous.status} and ${result.status}`);
      merged.set(result.path, result);
    }
  }
  return { wpt: wpt ?? "", results: [...merged.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) };
}

/** The gate's verdict for one run against the committed baselines. */
export function evaluate(results, nativeBaseline, chromeBaseline, { maxErrorRate = 0.02, allowEmpty = false, knownErrors = [] } = {}) {
  const now = new Map(results.map((result) => [result.path, result]));
  const native = new Map((nativeBaseline ?? []).map((result) => [result.path, result]));
  const chrome = new Map((chromeBaseline ?? []).map((result) => [result.path, result]));
  const runnable = results.filter((result) => RUNNABLE.has(result.status));
  const errors = runnable.filter((result) => result.status === "error" || result.status === "crash");
  const buildFailures = results.filter((result) => /build failed|no output/i.test(result.reason ?? ""));
  const chromeFails = (path) => chrome.get(path)?.status === "fail";
  const knownBase = new Map((knownErrors ?? []).map((result) => [result.path, result.status]));
  const lost = [];
  const gained = [];
  const newErrors = [];
  for (const result of results) {
    const before = native.get(result.path);
    if (before?.status === "pass" && result.status !== "pass" && !chromeFails(result.path)) lost.push(result);
    if (before !== undefined && before.status !== "pass" && result.status === "pass" && !chromeFails(result.path)) gained.push(result);
    // A crash is a real bug: only a page that already crashed counts as known. An error on a
    // page that already failed is that same never-passing page failing differently on another
    // host (the fallback is a macOS file and the run is Linux), so it is not a new error; with a
    // native baseline the error/crash rows keep their existing meaning.
    const baseStatus = before?.status ?? knownBase.get(result.path);
    const known =
      result.status === "crash"
        ? baseStatus === "crash"
        : before !== undefined
          ? before.status === "error" || before.status === "crash"
          : baseStatus !== undefined && baseStatus !== "pass";
    if ((result.status === "error" || result.status === "crash") && !known) newErrors.push(result);
  }
  const errorRate = runnable.length === 0 ? 0 : newErrors.length / runnable.length;
  // A run with no runnable page is not green unless the selection was explicitly empty: all-skip
  // results are a fail-closed error, not a pass.
  const hasWork = runnable.length > 0 || allowEmpty;
  const pass = hasWork && buildFailures.length === 0 && newErrors.length === 0 && lost.length === 0 && errorRate <= maxErrorRate;
  return { pass, runnable: runnable.length, errors: errors.length, errorRate, buildFailures, lost, gained, newErrors };
}

/** A Markdown table for `$GITHUB_STEP_SUMMARY`. */
export function summary(verdict, { maxErrorRate = 0.02 } = {}) {
  const lines = [
    "## WPT gate",
    "",
    `- Runnable pages: ${verdict.runnable}`,
    `- Error/crash: ${verdict.errors} total, ${verdict.newErrors.length} new (rate ${(verdict.errorRate * 100).toFixed(2)}%, cap ${(maxErrorRate * 100).toFixed(0)}% on new errors)`,
    `- Build failures: ${verdict.buildFailures.length}`,
    `- Regressions: ${verdict.lost.length}`,
    `- Gains: ${verdict.gained.length}`,
    `- New errors: ${verdict.newErrors.length}`,
    "",
    `**${verdict.pass ? "PASS" : "FAIL"}**`,
  ];
  for (const result of verdict.buildFailures.slice(0, 20)) lines.push(`- build: \`${result.path}\` ${result.reason ?? ""}`);
  for (const result of verdict.lost.slice(0, 20)) lines.push(`- lost: \`${result.path}\` (${result.status})`);
  for (const result of verdict.newErrors.slice(0, 20)) lines.push(`- new error: \`${result.path}\` ${result.reason ?? ""}`);
  return `${lines.join("\n")}\n`;
}

function main() {
  const argv = process.argv.slice(2);
  const value = (name) => {
    const at = argv.indexOf(name);
    return at < 0 ? undefined : argv[at + 1];
  };
  const resultsAt = argv.indexOf("--results");
  if (resultsAt < 0) {
    console.error("usage: node scripts/ci/wpt-gate.mjs --results <file...> [--native-baseline file] [--chrome-baseline file] [--out file] [--summary file]");
    process.exit(2);
  }
  const files = [];
  for (let at = resultsAt + 1; at < argv.length && !argv[at].startsWith("--"); at++) files.push(argv[at]);
  if (files.length === 0) {
    console.error("--results needs at least one file");
    process.exit(2);
  }
  const nativeFile = value("--native-baseline");
  const chromeFile = value("--chrome-baseline");
  const maxErrorRate = Number(value("--max-error-rate") ?? "0.02");
  const allowEmpty = argv.includes("--allow-empty");
  const baseRef = value("--base-ref") ?? process.env.GITHUB_BASE_REF ?? "";
  for (const [name, path] of [["--native-baseline", nativeFile], ["--chrome-baseline", chromeFile]]) {
    if (path !== undefined && !existsSync(path)) {
      console.error(`wpt-gate: ${name} names a file that does not exist: ${path}`);
      process.exit(2);
    }
  }
  const merged = mergeResults(files);
  const native = nativeFile === undefined ? null : readResults(nativeFile);
  const chrome = chromeFile === undefined ? null : readResults(chromeFile);
  const knownErrors = nativeFile === undefined && baseRef !== "" ? knownNonPassFromBase(baseRef) : [];
  const verdict = evaluate(merged.results, native, chrome, { maxErrorRate, allowEmpty, knownErrors });
  const out = value("--out");
  if (out !== undefined) writeFileSync(out, `${JSON.stringify(merged, null, 2)}\n`);
  const text = summary(verdict, { maxErrorRate });
  const summaryFile = value("--summary");
  if (summaryFile !== undefined) writeFileSync(summaryFile, text);
  process.stdout.write(text);
  process.exit(verdict.pass ? 0 : 1);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
