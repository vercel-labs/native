// The CI selection helpers: a shard takes the sorted pages round-robin, and a smoke sample takes a
// deterministic share of each directory with a floor for small ones. Neither may depend on the
// machine it runs on, or two jobs would report different pages.
//   npm test

import { directoryOf, parseShard, parseSmoke, keepResult, shardPages, smokePages } from "../compiler/wpt-select.ts";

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

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
