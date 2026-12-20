// The CI selection helpers: a shard takes the sorted pages round-robin, and a smoke sample takes a
// deterministic share of each directory with a floor for small ones. Neither may depend on the
// machine it runs on, or two jobs would report different pages.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseSkipPages, directoryOf, parseShard, parseSmoke, keepResult, shardPages, smokePages } from "../compiler/wpt-select.ts";

/** A repository whose canary commit holds the given results, or no results file for null. */
function baseRepo(results: object[] | null): string {
  const repo = mkdtempSync(join(tmpdir(), "native-wpt-skip-"));
  const git = (args: string[]): string => {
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
  // The helper reads origin/<base>; point it at the commit without a network remote.
  git(["update-ref", "refs/remotes/origin/canary", git(["rev-parse", "HEAD"]).trim()]);
  return repo;
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const paths = [
  "css/css-grid/a.html",
  "css/css-grid/b.html",
  "css/css-grid/c.html",
  "css/css-text/d.html",
  "css/css-text/e.html",
  "dom/f.html",
];
const pathOf = (p: string): string => p;

// Shards are one-based on the command line and zero-based inside.
check("1/4 parses", JSON.stringify(parseShard("1/4")) === JSON.stringify({ index: 0, count: 4 }));
check("4/4 parses", parseShard("4/4").index === 3);
check("no shard means the whole run", parseShard(undefined).count === 1);
for (const bad of ["0/4", "5/4", "1/0", "1", "a/b", ""]) {
  let threw = false;
  try {
    parseShard(bad);
  } catch {
    threw = true;
  }
  check(`rejects ${JSON.stringify(bad)}`, threw);
}

const shards = [0, 1, 2, 3].map((index) => shardPages(paths, pathOf, { index, count: 4 }));
check("every page is in exactly one shard", shards.flat().length === paths.length);
check("shards do not overlap", new Set(shards.flat()).size === paths.length);
check(
  "shard order is the sorted path order",
  JSON.stringify(shards[0]) === JSON.stringify(["css/css-grid/a.html", "css/css-text/e.html"]),
  JSON.stringify(shards[0]),
);
check(
  "one directory still splits evenly",
  [0, 1, 2, 3].map((i) => shardPages(paths.slice(0, 3), pathOf, { index: i, count: 4 }).length).join(",") ===
    "1,1,1,0",
);

check("the longest configured directory wins", directoryOf("css/css-conditional/container-queries/x.html", ["css", "css/css-conditional/container-queries"]) === "css/css-conditional/container-queries");
check("an unconfigured path falls back to its own directory", directoryOf("other/dir/x.html", ["css"]) === "other/dir");

check("0.2 parses", parseSmoke("0.2") === 0.2);
check("no smoke means no sample", parseSmoke(undefined) === null);
for (const bad of ["0", "-1", "1.5", "x"]) {
  let threw = false;
  try {
    parseSmoke(bad);
  } catch {
    threw = true;
  }
  check(`rejects smoke ${JSON.stringify(bad)}`, threw);
}

const small = smokePages(["css/css-grid/a.html", "css/css-grid/b.html"], pathOf, ["css/css-grid"], 0.2);
check("a directory at the floor keeps every page", small.length === 2, JSON.stringify(small));

const many = Array.from({ length: 100 }, (_, at) => `css/css-grid/${String(at).padStart(3, "0")}.html`);
const sample = smokePages(many, pathOf, ["css/css-grid"], 0.2);
check("20% of a large directory is kept", sample.length === 20, String(sample.length));
check(
  "the same pages are kept every time",
  JSON.stringify(sample) === JSON.stringify(smokePages(many, pathOf, ["css/css-grid"], 0.2)),
);
check("the sample is sorted", JSON.stringify(sample) === JSON.stringify([...sample].sort()));

const selected = new Set(["css/css-grid/a.html"]);
check("a selected runnable page is kept", keepResult("css/css-grid/a.html", "pass", selected));
check("an unselected pass is dropped", !keepResult("css/css-grid/b.html", "pass", selected));
check("a frontend error survives every slice", keepResult("css/css-grid/b.html", "error", selected));
check("a crash survives every slice", keepResult("css/css-grid/b.html", "crash", selected));
check("a pass that became a skip survives every slice", keepResult("css/css-grid/b.html", "skip", selected));

const twoDirs = smokePages(
  [...many, ...many.map((p) => p.replace("css-grid", "css-text"))],
  pathOf,
  ["css/css-grid", "css/css-text"],
  0.2,
);
check("each directory is sampled on its own", twoDirs.length === 40, String(twoDirs.length));

// A smoke sample leaves out the pages the base results skip, so a platform gap cannot fail a
// pull request. The list is the base commit's, never the pull request's tree.
const baseWithSkip = baseRepo([
  { path: "dom/events/skipped.html", kind: "reftest", status: "skip", reason: "unsupported" },
  { path: "dom/events/passes.html", kind: "reftest", status: "pass" },
  { path: "dom/events/fails.html", kind: "reftest", status: "fail", reason: "pixels differ" },
  { path: "dom/events/errors.html", kind: "reftest", status: "error", reason: "script threw" },
]);
writeFileSync(
  join(baseWithSkip, "packages", "cli", "wpt", "results.json"),
  JSON.stringify({ results: [{ path: "dom/events/leaked.html", kind: "reftest", status: "skip" }] }),
);
const skipped = baseSkipPages("canary", baseWithSkip);
check("the base results name their skipped pages", skipped.has("dom/events/skipped.html") && !skipped.has("dom/events/passes.html"), JSON.stringify([...skipped]));
check("a pull request cannot add to the skip list", !skipped.has("dom/events/leaked.html"), JSON.stringify([...skipped]));
check("empty base results skip nothing", baseSkipPages("canary", baseRepo([])).size === 0);
check("a base without results skips nothing", baseSkipPages("canary", baseRepo(null)).size === 0);
check("a bad base ref skips nothing", baseSkipPages("--upload-pack=x", baseWithSkip).size === 0);

const candidates = ["dom/events/skipped.html", "dom/events/passes.html", "dom/events/fails.html", "dom/events/errors.html"];
const kept = smokePages(
  candidates.filter((page) => !skipped.has(page)),
  (page) => page,
  ["dom/events"],
  1,
);
check("a base-skip page is never sampled", !kept.includes("dom/events/skipped.html"), JSON.stringify(kept));
check(
  "pass, fail and error pages are still sampled",
  ["passes", "fails", "errors"].every((name) => kept.includes(`dom/events/${name}.html`)),
  JSON.stringify(kept),
);

const nothingSkipped = baseSkipPages("canary", baseRepo(null));
const oldSample = smokePages(
  candidates.filter((page) => !nothingSkipped.has(page)),
  (page) => page,
  ["dom/events"],
  1,
);
check("a base without results keeps the old sample", oldSample.length === candidates.length, JSON.stringify(oldSample));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
