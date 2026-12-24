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

// Text long enough to wrap into several lines in a 120px column and to stay on one line at its
// max-content width, so the height alone tells the two apart.
const TEXT = "intrinsic flex sizing measures the block size the content takes across every line it " +
  "makes at the inline size the item is given, not at the width the keyword alone would name";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
body { margin: 0; }
p { margin: 0; }
.row { display: flex; align-items: flex-start; }
.col { display: flex; flex-direction: column; align-items: flex-start; }
.col-fill { display: flex; flex-direction: column; }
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
<!-- A narrow column: max-height: max-content names the height the paragraph takes wrapped at the
     width it is given, which is the height the same paragraph takes with no cap at all. The
     capped item sets its automatic minimum aside, so the cap is what decides its height. -->
<div class="col-fill" style="width: 120px">
  <p id="paraCap" style="min-height: 0; max-height: max-content">${TEXT}</p>
  <p id="paraAuto">${TEXT}</p>
</div>
<!-- The same paragraph where it fits on one line: the height it takes unwrapped. -->
<div class="col-fill" style="width: 2000px">
  <p id="paraWide">${TEXT}</p>
</div>
<!-- The item's own 100px height is what a percentage inside it resolves against, however the
     intrinsic max-height that caps it is measured. -->
<div class="col-fill" style="width: 200px">
  <div id="pctItem" style="height: 100px; max-height: max-content">
    <div style="height: 60px"></div>
    <div id="pctChild" style="height: 50%"></div>
  </div>
</div>
<!-- An intrinsic keyword on an auto-height block is measured from the block itself, and the
     measurement must not leave a percentage height inside it resolved against the height the block
     happened to have: the child keeps its content height, as it does in the same block with no
     keyword at all. -->
<div style="width: 200px">
  <div id="pctAuto" style="max-height: max-content">
    <div style="height: 20px"></div>
    <div id="pctAutoChild" style="height: 50%">x</div>
  </div>
  <div id="pctAutoMin" style="min-height: min-content">
    <div style="height: 20px"></div>
    <div id="pctAutoMinChild" style="height: 50%">x</div>
  </div>
  <div id="pctRef">
    <div style="height: 20px"></div>
    <div id="pctRefChild" style="height: 50%">x</div>
  </div>
</div>
<!-- A min-content minimum is a border-box height: the padding counts once, whether box-sizing
     puts it inside the 50px of content or around it. -->
<div class="col-fill" style="width: 200px">
  <div id="padContent" style="padding: 10px; min-height: min-content; flex: 0 0 0"><div style="height: 50px"></div></div>
  <div id="padBorder" style="box-sizing: border-box; padding: 10px; min-height: min-content; flex: 0 0 0"><div style="height: 50px"></div></div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function size(id: string): string {
  const r = (document.getElementById(id) as HTMLElement).getBoundingClientRect();
  return Math.round(r.width) + "x" + Math.round(r.height);
}
for (const id of ["rowX", "rowY", "colY", "colX", "minW", "maxW", "maxH", "fitWith", "fitC",
  "paraCap", "paraAuto", "paraWide", "pctItem", "pctChild", "pctAutoChild", "pctAutoMinChild",
  "pctRefChild", "padContent", "padBorder"]) {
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
// An intrinsic block size is measured at the inline size the box is laid out at: `max-content` on
// the block axis names the wrapped height at that width, not the height of one unwrapped line.
const heightOf = (id: string): number => Number(got(id).split("x")[1]);
check("max-height: max-content measures the wrapped paragraph at the item's width",
  heightOf("paraCap") === heightOf("paraAuto"), `cap ${got("paraCap")}, auto ${got("paraAuto")}`);
check("max-height: max-content keeps the wrapped paragraph taller than one line",
  heightOf("paraCap") > heightOf("paraWide"), `cap ${got("paraCap")}, one line ${got("paraWide")}`);
// Measuring the intrinsic cap must not leave a percentage height inside the item resolved against
// no height: the item takes its own 100px while it is measured, and 60px once the cap applies, so
// the 50% child is 30px rather than collapsing to the height of its content.
check("an intrinsic max-height leaves a percentage height against the item's own height",
  heightOf("pctChild") === 30, got("pctChild"));
check("the intrinsic max-height caps the item at its content height", heightOf("pctItem") === 60, got("pctItem"));
// Measuring an auto-height block for an intrinsic keyword must put it back at its content height
// rather than at the height it happened to have (zero before its first layout), or the percentage
// inside it resolves against that height and collapses.
check("an intrinsic max-height leaves a percentage in an auto-height block its content height",
  heightOf("pctAutoChild") === heightOf("pctRefChild") && heightOf("pctRefChild") > 0,
  `keyword ${got("pctAutoChild")}, no keyword ${got("pctRefChild")}`);
check("an intrinsic min-height leaves a percentage in an auto-height block its content height",
  heightOf("pctAutoMinChild") === heightOf("pctRefChild") && heightOf("pctRefChild") > 0,
  `keyword ${got("pctAutoMinChild")}, no keyword ${got("pctRefChild")}`);
// The keyword names a border-box height, so the item's padding is counted once and not again.
check("min-height: min-content counts a content-box padding once", heightOf("padContent") === 70, got("padContent"));
check("min-height: min-content counts a border-box padding once", heightOf("padBorder") === 70, got("padBorder"));

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all checks passed");
