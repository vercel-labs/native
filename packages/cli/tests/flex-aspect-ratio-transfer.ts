// A flex item with a preferred aspect ratio takes its main size from a definite cross size through
// that ratio (CSS Flexbox 1 §9.2 steps 3B, 3C and 3E): a stretched <img> takes the line's cross
// size less its margins (§9.8), the container's intrinsic width counts the transferred width, and a
// column container whose height only a min-height gives it leaves the items' percentage heights
// indefinite, so they behave as auto (§9.8, CSS Box Sizing 4 §5.1). A wrapped line is as tall as its
// own items, so a wrapping row transfers no cross size before it wraps (§9.4 step 8), and an auto
// cross-axis margin takes the free space instead of stretching the item (§8.1). A max-height that
// caps a row's line stretches its items' cross sizes without rebasing their main sizes (§9.4 step
// 15, §9.8), nor resolves the items' own percentage heights, bare or inside calc(), which behave as
// auto against the indefinite height (§9.2 step 3B, §9.8, CSS 2.1 §10.5), and a flex-basis whose calc() mixes in a percentage is as unresolvable against an
// indefinite height as a bare percentage (§7.2.3). The items' percentage max-heights stay indefinite
// under such a cap too, while a stretched item's cross size is definite, so percentage heights inside
// it resolve against the stretched size (§9.8).
//   node tests/flex-aspect-ratio-transfer.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { encodePng } from "./png.ts";

const GREEN = (): number[] => [0, 128, 0];

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=900"><style>
body { margin: 0; }
.row { display: flex; width: 150px; height: 100px; }
.col { display: flex; flex-direction: column; width: 100px; }
.wrap-row { display: flex; flex-wrap: wrap; width: 150px; height: 100px; align-content: flex-start; }
.col-auto { display: flex; flex-direction: column; width: 100px; }
</style></head><body>
<div class="wrap-row"><img id="wrap-a" src="square.png"><img id="wrap-b" src="square.png"></div>
<div class="row"><img id="stretched" src="square.png" style="min-width: 0; flex-shrink: 0"></div>
<div class="row"><img id="margins" src="square.png" style="margin: 10px 0; min-width: 0"></div>
<div><div id="inline" style="display: inline-flex; height: 100px"><img src="square.png" style="margin: 10px 0"></div></div>
<div><div id="inline-auto" style="display: inline-flex; height: 100px"><img src="square.png" style="margin: auto 0"></div></div>
<div class="col" style="min-height: 300px"><img id="pct" src="wide.png" style="width: 100%; height: 100%; max-width: 100%"><div id="after" style="height: 50px"></div></div>
<div style="display: flex; flex-direction: column; align-items: flex-start; float: left"><img id="basis" src="tall.png" style="flex: 0 0 0%; width: 40px; height: 500px; min-width: 0; min-height: 0"></div>
<div style="clear: both; display: flex; flex-direction: column; width: 100px; height: 200px; align-items: flex-start"><img id="min" src="dot.png" style="min-height: 100px; flex: 1 0 auto"><div style="flex: 1 0 1px"></div></div>
<div><div id="wrap-inline" style="display: inline-flex; flex-wrap: wrap; height: 100px; align-content: flex-start"><img src="square.png"></div></div>
<div class="col-auto"><img id="col-auto" src="tall.png" style="flex: 0 0 0%; margin: 0 auto; min-height: 0"></div>
<div style="display: flex; min-height: 100px"><img id="min-row" src="square.png"></div>
<div style="display: flex; width: 300px; max-height: 50px"><img id="capped" src="big.png"></div>
<div style="display: flex; width: 300px; max-height: 50px; align-items: flex-start"><div style="width: 50px; height: 200px; flex-shrink: 0"></div><div id="capped-pct" style="aspect-ratio: 1; height: 50%"><div style="width: 20px; height: 10px"></div></div><div id="capped-calc" style="aspect-ratio: 1; height: calc(50% + 2px)"><div style="width: 20px; height: 10px"></div></div></div>
<div style="display: flex; flex-direction: column; align-items: flex-start; float: left"><img id="calc-basis" src="tall.png" style="flex-shrink: 0; flex-basis: calc(10px + 10%); width: 40px; height: 500px; min-width: 0; min-height: 0"></div>
<div style="display: flex; flex-direction: column; align-items: flex-start; float: left"><div id="calc-content" style="flex-shrink: 0; flex-basis: calc(10px + 10%); width: 40px; height: 500px; min-height: 0"><div style="height: 30px"></div></div></div>
<div style="display: flex; max-height: 100px"><div style="width: 20px; height: 150px"></div><div id="capped-limit" style="width: 20px; max-height: 50%"></div><div style="width: 20px"><div id="capped-inner" style="display: block; height: 50%"></div><div style="display: block; height: 100px"></div></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ids = ["stretched", "margins", "inline", "inline-auto", "pct", "after", "basis", "min",
  "wrap-a", "wrap-b", "wrap-inline", "col-auto", "min-row", "capped", "capped-pct", "capped-calc", "calc-basis", "calc-content",
  "capped-limit", "capped-inner"];
// The wrapped-row items also report where they sit: two items on one line prove the line broke on
// their own sizes, not on the container's height.
const placed = new Set(["wrap-a", "wrap-b"]);
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ids) {
      const r = document.getElementById(id)!.getBoundingClientRect();
      const at = placed.has(id) ? "@" + Math.round(r.left) + "," + Math.round(r.top) : "";
      console.log(id + "=" + Math.round(r.width) + "x" + Math.round(r.height) + at);
    }
  });
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-flex-aspect-ratio-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
writeFileSync(join(dir, "square.png"), encodePng(20, 20, GREEN));
writeFileSync(join(dir, "wide.png"), encodePng(30, 15, GREEN));
writeFileSync(join(dir, "tall.png"), encodePng(20, 50, GREEN));
writeFileSync(join(dir, "dot.png"), encodePng(1, 1, GREEN));
writeFileSync(join(dir, "big.png"), encodePng(100, 100, GREEN));
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8", cwd: process.cwd() });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const values: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^([\w-]+)=(.*)$/.exec(line.trim());
  if (m) values[m[1]] = m[2];
}

check("a stretched image takes its main size from the line's cross size (§9.2 step 3B)",
  values.stretched === "100x100", values.stretched);
check("a stretched image leaves its cross-axis margins out of that size",
  values.margins === "80x80", values.margins);
check("the container's intrinsic width counts the transferred width, less the margins",
  values.inline === "80x100", values.inline);
check("an auto cross-axis margin keeps the image from stretching, so its natural size stands",
  values["inline-auto"] === "20x100", values["inline-auto"]);
check("a percentage height against a column sized only by min-height behaves as auto",
  values.pct === "100x50" && values.after === "100x50", `${values.pct}, ${values.after}`);
check("a percentage flex-basis against an indefinite height transfers the definite width (§9.2 step 3B)",
  values.basis === "40x100", values.basis);
check("min-height doesn't enter the flex base size the ratio gives (§9.2 step 3E)",
  values.min === "100x100", values.min);
check("a wrapping row has no line cross size to stretch its images into before it wraps (§9.4 step 8)",
  values["wrap-a"] === "20x20@0,0" && values["wrap-b"] === "20x20@20,0", `${values["wrap-a"]}, ${values["wrap-b"]}`);
check("a wrapping row's intrinsic width leaves a stretched image at its natural width",
  values["wrap-inline"] === "20x100", values["wrap-inline"]);
check("an auto cross-axis margin keeps a column's percentage basis from stretching into the line (§8.1, §9.8)",
  values["col-auto"] === "20x50", values["col-auto"]);
check("a height only min-height bounds transfers nothing into a row item's width (§9.4 step 8)",
  values["min-row"] === "20x100", values["min-row"]);
check("a max-height cap stretches a row item's cross size but leaves its flex base size alone (§9.2 step 3B, §9.4 step 15, §9.8)",
  values.capped === "100x50", values.capped);
check("a percentage height beside a sibling that forces the max-height cap behaves as auto, so no cross size transfers (§9.2 step 3B, §9.8)",
  values["capped-pct"] === "20x20", values["capped-pct"]);
check("a calc() height with a percentage beside a sibling that forces the max-height cap behaves as auto too (§9.8, CSS Values 10.1)",
  values["capped-calc"] === "20x20", values["capped-calc"]);
check("a calc() flex-basis with a percentage against an indefinite height transfers the definite width (§7.2.3, §9.2 step 3B)",
  values["calc-basis"] === "40x100", values["calc-basis"]);
check("a calc() flex-basis with a percentage against an indefinite height behaves as content (§7.2.3, §9.2 step 3)",
  values["calc-content"] === "40x30", values["calc-content"]);
check("a percentage max-height beside a sibling that forces the max-height cap behaves as none, so the item stretches to the line (§9.4 step 11, §9.8)",
  values["capped-limit"] === "20x100", values["capped-limit"]);
check("a percentage height inside an item stretched to the max-height cap resolves against its definite stretched size (§9.8)",
  values["capped-inner"] === "20x50", values["capped-inner"]);

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
