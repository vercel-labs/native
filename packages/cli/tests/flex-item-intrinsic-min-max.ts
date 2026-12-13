// A flex item's main size against the intrinsic sizing keywords: `min-content`, `max-content` and
// `fit-content` name a size for min-width, max-width and max-height instead of reading as `auto`,
// and an automatic minimum size is zero only where the item's own main axis scrolls — an item that
// scrolls on its cross axis alone keeps its content-based minimum (CSS Flexbox 1 §4.5,
// CSS Sizing 3 §5.1).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
body { margin: 0; }
.row { display: flex; align-items: flex-start; }
.col { display: flex; flex-direction: column; align-items: flex-start; }
.content { width: 100px; height: 100px; }
/* Only the main axis scrolls here: 100px of content is wider than the line, and the item's
   automatic minimum is zero, so it shrinks to nothing. */
.x-scroller { overflow-x: hidden; overflow-y: clip; }
/* The other way round: the cross axis scrolls, so the minimum main size still comes from the
   content, and the item keeps its 100px. */
.y-scroller { overflow-x: clip; overflow-y: hidden; }
</style></head>
<body>
<!-- A row: a scroll container on the main axis collapses, one that scrolls across it does not. -->
<div class="row" style="width: 0; height: 100px">
  <div id="rowX" class="x-scroller"><div class="content"></div></div>
  <div id="rowY" class="y-scroller"><div class="content"></div></div>
</div>
<!-- A column: the two swap roles, since a column's main axis runs down the page. -->
<div class="col" style="width: 100px; height: 0">
  <div id="colY" class="y-scroller"><div class="content"></div></div>
  <div id="colX" class="x-scroller"><div class="content"></div></div>
</div>
<!-- min-width: min-content holds the item at its 100px of content against a zero flex basis. -->
<div class="row" style="width: 0; height: 100px">
  <div id="minW" style="min-width: min-content; flex-basis: 0"><div class="content"></div></div>
</div>
<!-- max-width: min-content caps a 200px flex basis at the item's min-content width. -->
<div class="row" style="width: 200px; height: 100px">
  <div id="maxW" style="max-width: min-content; flex-basis: 200px"><div class="content"></div></div>
</div>
<!-- max-height: min-content caps a 200px flex basis at the item's min-content height. -->
<div class="col" style="width: 100px; height: 200px">
  <div id="maxH" style="max-height: min-content; flex-basis: 200px"><div class="content"></div></div>
</div>
<!-- A stretched item is measured at the width its own max-width gives it: the two 100px floats
     stack, so the item is 100px wide and 100px tall rather than as tall as one row of floats. -->
<div style="display: flex; flex-direction: column; width: 200px; height: 200px">
  <div id="fitWith" style="max-width: min-content"><div style="float: left; width: 100px; height: 50px"></div><div style="float: left; width: 100px; height: 50px"></div></div>
</div>
<!-- fit-content on a column item: never below min-content, never above the space it is given. -->
<div class="col" style="width: 300px; height: 200px">
  <div id="fitC" style="width: fit-content"><div class="content"></div></div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function size(id: string): string {
  const r = (document.getElementById(id) as HTMLElement).getBoundingClientRect();
  return Math.round(r.width) + "x" + Math.round(r.height);
}
for (const id of ["rowX", "rowY", "colY", "colX", "minW", "maxW", "maxH", "fitWith", "fitC"]) {
  console.log(id + " " + size(id));
}
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-flex-item-intrinsic-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const sizes = new Map<string, string>();
for (const line of r.stdout.split("\n")) {
  const [id, value] = line.split(" ");
  if (id !== undefined && value !== undefined) sizes.set(id, value);
}
const got = (id: string): string => sizes.get(id) ?? "";
console.log(`     got ${[...sizes].map(([k, v]) => `${k}=${v}`).join(" ")}`);

// A scroll container on the main axis has an automatic minimum size of zero, so only the value of
// the axis that scrolls is pinned: the box shrinks to nothing along it.
check("a row item scrolling on the main axis collapses to 0px", got("rowX") === "0x100", got("rowX"));
check("a row item scrolling across the main axis keeps its content width", got("rowY") === "100x100", got("rowY"));
check("a column item scrolling on the main axis collapses to 0px", got("colY") === "100x0", got("colY"));
check("a column item scrolling across the main axis keeps its content height", got("colX") === "100x100", got("colX"));
// The intrinsic keywords name a size for the min/max properties rather than reading as `auto`.
check("min-width: min-content holds a zero-basis item at its min-content width", got("minW") === "100x100", got("minW"));
check("max-width: min-content caps a wider flex basis", got("maxW") === "100x100", got("maxW"));
check("max-height: min-content caps a taller flex basis", got("maxH") === "100x100", got("maxH"));
check("a stretched item is measured at its max-width, not the line's", got("fitWith") === "100x100", got("fitWith"));
check("width: fit-content keeps a column item at its content width", got("fitC") === "100x100", got("fitC"));

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
