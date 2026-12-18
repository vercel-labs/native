// The WPT gate: a passing run stays green, a lost pass or a build failure turns it red, and a page
// Chrome itself fails is not a regression.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "ci", "wpt-gate.mjs");
const dir = mkdtempSync(join(tmpdir(), "native-wpt-gate-"));
const { knownNonPassFromBase } = await import(SCRIPT) as {
  knownNonPassFromBase: (baseRef: string, cwd?: string) => { path: string; status: string }[];
};

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function write(name: string, results: object[]): string {
  const path = join(dir, `${name}.json`);
  writeFileSync(path, JSON.stringify({ wpt: "pin", results }));
  return path;
}

function gate(files: string[], baseline?: string, chrome?: string, extra: string[] = [], options: { cwd?: string; baseRef?: string } = {}): { status: number; text: string } {
  const args = [SCRIPT, "--results", ...files, ...extra];
  if (baseline !== undefined) args.push("--native-baseline", baseline);
  if (chrome !== undefined) args.push("--chrome-baseline", chrome);
  if (options.baseRef !== undefined) args.push("--base-ref", options.baseRef);
  const env = { ...process.env, GITHUB_BASE_REF: options.baseRef ?? "" };
  const run = spawnSync(process.execPath, args, { encoding: "utf8", cwd: options.cwd, env });
  return { status: run.status ?? 1, text: `${run.stdout}${run.stderr}` };
}

/** A repository whose canary commit holds the given results, or no results file for null. */
function baseRepo(results: object[] | null): string {
  const repo = mkdtempSync(join(tmpdir(), "native-wpt-base-"));
  const git = (args: string[]) => {
    const run = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    if (run.status !== 0) throw new Error(`${args.join(" ")}: ${run.stderr}`);
    return run.stdout;
  };
  git(["init", "-q", "-b", "canary"]);
  git(["config", "user.name", "test"]);
  git(["config", "user.email", "test@example.com"]);
  if (results === null) {
    writeFileSync(join(repo, "README.md"), "base\n");
  } else {
    mkdirSync(join(repo, "packages", "cli", "wpt"), { recursive: true });
    writeFileSync(join(repo, "packages", "cli", "wpt", "results.json"), JSON.stringify({ wpt: "pin", results }));
  }
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  const head = git(["rev-parse", "HEAD"]).trim();
  // The gate reads origin/<base>; point that ref at the commit without a network remote.
  git(["update-ref", "refs/remotes/origin/canary", head]);
  return repo;
}

const pass = (path: string) => ({ path, kind: "reftest", status: "pass" });
const fail = (path: string) => ({ path, kind: "reftest", status: "fail", reason: "pixels differ" });
const error = (path: string, reason: string) => ({ path, kind: "reftest", status: "error", reason });
const crash = (path: string, reason: string) => ({ path, kind: "reftest", status: "crash", reason });

const baseline = write("baseline", [pass("a.html"), pass("b.html"), pass("c.html")]);
check("an unchanged run passes", gate([write("same", [pass("a.html"), pass("b.html")])], baseline).status === 0);

const lost = gate([write("lost", [pass("a.html"), fail("b.html")])], baseline);
check("a lost pass fails", lost.status === 1);
check("the summary names the lost page", lost.text.includes("b.html"));

const allSkip = gate([write("all-skip", [{ path: "a.html", kind: "reftest", status: "skip", reason: "unsupported" }])]);
check("a run with only skips fails closed", allSkip.status === 1, allSkip.text);
check("an explicitly empty selection may pass", gate([write("empty-ok", [])], undefined, undefined, ["--allow-empty"]).status === 0);

const missing = gate([write("missing-baseline", [pass("a.html")])], join(dir, "no-such-baseline.json"));
check("a named but missing baseline fails loudly", missing.status === 2 && missing.text.includes("does not exist"), `${missing.status} ${missing.text}`);

const skipped = gate([write("skipped", [pass("a.html"), { path: "b.html", kind: "reftest", status: "skip", reason: "unsupported" }])], baseline);
check("a pass that became a skip fails", skipped.status === 1);

const blank = gate([write("blank", [])], baseline);
check("an empty result fails closed", blank.status === 1);

const absent = gate([write("absent", [pass("a.html"), error("new.html", "script threw")])], baseline);
check("an error on a page absent from the baseline fails", absent.status === 1);

const chrome = write("chrome", [fail("b.html")]);
check("a page Chrome fails is ignored", gate([write("chrome-now", [pass("a.html"), fail("b.html")])], baseline, chrome).status === 0);

const built = gate([write("built", [pass("a.html"), error("b.html", "ERROR scriptc build failed")])], baseline);
check("a build failure fails", built.status === 1);
check("the summary names the build failure", built.text.toLowerCase().includes("build"));

const many = Array.from({ length: 100 }, (_, at) => pass(`p${at}.html`));
many[0] = error("p0.html", "script threw");
check("an error rate over the cap fails", gate([write("rate", many)], write("rate-baseline", many.map((r) => pass(String(r.path))))).status === 1);

// Without a native baseline, the pages the base branch's committed results do not pass are known:
// an error or crash on a page that already failed is not a new error. The gate reads the base
// commit, never the pull request's tree.
const knownBase = baseRepo([pass("a.html"), error("known.html", "known crash"), fail("failed.html"), crash("crashed.html", "SIGSEGV")]);
// A pull request can edit its own results.json; that must not widen the known list.
writeFileSync(
  join(knownBase, "packages", "cli", "wpt", "results.json"),
  JSON.stringify({ results: [pass("a.html"), error("sneaky.html", "edited")] }),
);
const known = knownNonPassFromBase("canary", knownBase);
check(
  "known pages come from the base commit",
  known.some((result) => result.path === "known.html") &&
    known.some((result) => result.path === "failed.html") &&
    known.some((result) => result.path === "crashed.html") &&
    !known.some((result) => result.path === "a.html") &&
    !known.some((result) => result.path === "sneaky.html"),
  JSON.stringify(known),
);
check("empty base results know nothing", knownNonPassFromBase("canary", baseRepo([])).length === 0);
check("a base without results knows nothing", knownNonPassFromBase("canary", baseRepo(null)).length === 0);
check("a bad base ref is not used", knownNonPassFromBase("--upload-pack=x", knownBase).length === 0);

// The committed results are several megabytes; the git output must not be truncated.
const padding = "x".repeat(600);
const bigResults = Array.from({ length: 2000 }, (_, at) => ({ path: `p${at}.html`, kind: "reftest", status: "pass", reason: padding }));
bigResults[0] = error("big-known.html", "known crash");
check(
  "a base results file over a megabyte is read in full",
  knownNonPassFromBase("canary", baseRepo(bigResults)).some((result) => result.path === "big-known.html"),
);

const knownRun = write("known-run", [pass("a.html"), error("known.html", "known crash")]);
const fallback = gate([knownRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("known errors from the base pass without a native baseline", fallback.status === 0, fallback.text);

const driftRun = write("drift-run", [pass("a.html"), error("failed.html", "compiler crash")]);
const drift = gate([driftRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a page the base already fails is not a new error when it errors", drift.status === 0, drift.text);

const passToErrorRun = write("pass-to-error", [error("a.html", "script threw")]);
const passToError = gate([passToErrorRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a page that passed on the base still fails when it errors", passToError.status === 1, passToError.text);

const failCrashRun = write("fail-crash", [crash("failed.html", "SIGSEGV")]);
const failCrash = gate([failCrashRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a crash on a page that only failed is a new error", failCrash.status === 1, failCrash.text);

const knownCrashRun = write("known-crash", [crash("crashed.html", "SIGSEGV")]);
const knownCrash = gate([knownCrashRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a crash the base already records is known", knownCrash.status === 0, knownCrash.text);

const passCrashRun = write("pass-crash", [crash("a.html", "SIGSEGV")]);
const passCrash = gate([passCrashRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a crash on a page that passed is a new error", passCrash.status === 1, passCrash.text);

const sneakyRun = write("sneaky-run", [error("sneaky.html", "edited")]);
const widened = gate([sneakyRun], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a page a pull request adds to its own results is still a new error", widened.status === 1, widened.text);
check("without a base ref the old behavior stands", gate([sneakyRun], undefined, undefined, []).status === 1);

const missingFallback = gate([knownRun], undefined, undefined, [], { cwd: baseRepo(null), baseRef: "canary" });
check("a base without results fails closed", missingFallback.status === 1, missingFallback.text);

const buildFallback = gate([write("build-known-run", [error("known.html", "ERROR scriptc build failed")])], undefined, undefined, [], { cwd: knownBase, baseRef: "canary" });
check("a build failure still fails with the fallback", buildFallback.status === 1, buildFallback.text);

// The no-artifact fallback reads the committed results as the base branch's known non-pass rows:
// they are the macOS run, so their failures are known on Linux, but their passes are not
// authoritative for a Linux run — a page macOS passes and this run skips is a platform
// difference, not a lost pass. Each workflow's fallback branch must therefore pass --base-ref.
const committed = JSON.parse(readFileSync(join(ROOT, "packages/cli/wpt/results.json"), "utf8")).results as
  { path: string; kind: string; status: string; reason?: string }[];
for (const workflow of [".github/workflows/ci-canary.yml", ".github/workflows/ci-wpt-full.yml"]) {
  const text = readFileSync(join(ROOT, workflow), "utf8");
  check(`${workflow}: the fallback reads the committed results as known rows`,
    text.includes("baseline+=(--base-ref canary)") &&
    /wpt baseline: committed.*results\.json/.test(text),
    "fallback branch");
}
const macosBase = baseRepo(committed);
const knownFromCommit = gate([write("fallback-known", [error("css/css-images/empty-background-image.html",
  "compiler crash: EISDIR: illegal operation on a directory, read")])], undefined, undefined, [], { cwd: macosBase, baseRef: "canary" });
check("a known error from the committed results is not new with the fallback", knownFromCommit.status === 0, knownFromCommit.text);
const passRows = committed.filter((result) => result.status === "pass");
const platformGap = gate([write("fallback-platform", [
  { path: passRows[0].path, kind: "reftest", status: "pass" },
  { path: passRows[1].path, kind: "reftest", status: "skip", reason: "script: not in checkout" },
])], undefined, undefined, [], { cwd: macosBase, baseRef: "canary" });
check("a page macOS passes and this run skips is not a lost pass", platformGap.status === 0, platformGap.text);
const absentFromCommit = gate([write("fallback-absent", [error("not/in/the/results.html", "compiler crash")])],
  undefined, undefined, [], { cwd: macosBase, baseRef: "canary" });
check("an error on a page the committed results do not record is new", absentFromCommit.status === 1, absentFromCommit.text);

const merged = join(dir, "merged.json");
const run = spawnSync(process.execPath, [SCRIPT, "--results", write("s1", [pass("a.html")]), write("s2", [pass("b.html")]), "--out", merged], { encoding: "utf8" });
check("shards merge", run.status === 0 && JSON.parse(readFileSync(merged, "utf8")).results.length === 2);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
