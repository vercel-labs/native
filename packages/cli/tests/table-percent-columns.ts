// A percentage column beside columns the table sizes: the share is of the table's width, the
// other columns keep the room they need of their own first, and a cell spanning both does not
// squeeze the share (CSS 2.1 17.5.2.2; css-tables' table-colspan-percent-auto). A width a spanning
// cell declares is a floor under the columns it covers, and a share that competing percentages clip
// still leaves them holding what the cell holds.
//   node tests/table-percent-columns.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=1100"><style>
body { margin: 0; font: 16px/1 monospace; }
table { border-spacing: 0; width: 400px; }
td { padding: 0; }
.g { height: 20px; background-color: #008000; }
.b { height: 20px; background-color: #0000ff; }
.r { height: 20px; background-color: #ff0000; }
.wide { height: 10px; }
/* A 90% column beside an empty auto column, under a cell spanning both that needs 380px: the
   share keeps 360px and the auto column takes the 40px left. */
#case1 { position: absolute; left: 0; top: 0; }
/* A 100% column beside a 100px one: the length width is kept, the share takes the 300px left. */
#case2 { position: absolute; left: 0; top: 100px; }
/* The same spanning case under border-collapse with 1px lines, as css-tables'
   table-colspan-percent-auto has it. The table's content width is 399px (its border box holds
   half of each outer line), so the 90% share is an extent of 359.1px: a 358.1px width plus the
   halves of the two lines inside it. The auto column's extent is the 39.9px left, as a 10%
   column's would be in the reference. */
#case3 { position: absolute; left: 0; top: 200px; }
#case3 table { border-collapse: collapse; }
#case3 td { border: 1px solid #000; }
/* A 50% column beside two auto columns that a 300px cell spans: those columns keep the 300px
   the cell needs of them, and the share takes the 100px left. */
#case4 { position: absolute; left: 0; top: 300px; }
/* An empty 25% column beside a 50px <col> whose text is far wider than the table but wraps: the
   length column holds back its min-content width (at least its 50px) while the share is set, not
   its max-content width, so the share keeps 100px and the text wraps in the 300px left. */
#case5 { position: absolute; left: 0; top: 400px; }
#case5 td { vertical-align: top; }
#case5 .text { font-size: 8px; line-height: 8px; }
/* A 50% column and two auto columns, under a 160px cell spanning the share and the first auto
   column. The share is the percent column's part of that cell, so the cell asks the first auto
   column for its 80px, the half of the cell outside the share: that is the column's preferred
   width, against the second auto column's own 20px. Of the 200px the two share, the first takes
   80px of every 100 and the second 20px, so 160px and 40px. */
#case6 { position: absolute; left: 0; top: 650px; }
/* A 50% column and two auto columns of their own 40px and 60px, under a 40px cell spanning the
   share and the first auto column. The 200px share holds the cell outright, so the cell asks the
   first auto column for nothing and both keep their own widths: the 100px left splits 40 to 60. */
#case7 { position: absolute; left: 0; top: 800px; }
/* A 50% column, an empty auto column and one holding 80px, with a 240px cell spanning the share
   and the auto column. The share is the 200px of the 400px table, and the auto column takes the
   half of the declared width outside it, 120px: the declaration is a floor on the columns the cell
   spans, so it reaches the column even though the cell holds nothing. */
#case8 { position: absolute; left: 0; top: 900px; }
/* Two 90% columns and an empty auto column, with a 100px cell spanning the second share and the
   auto column. The shares are clipped to what the 400px table has (360px and 40px), and the auto
   column still takes the 60px that keeps the cell's unbreakable content whole: a cell is never
   narrower than what it holds, so the grid runs 60px past the width the table asked for. */
#case9 { position: absolute; left: 0; top: 1000px; }
</style></head><body>
<div id="case1"><table><tr><td style="width: 90%"><div class="g"></div></td><td><div class="b"></div></td></tr>
  <tr><td colspan="2"><div class="wide" style="width: 380px"></div></td></tr></table></div>
<div id="case2"><table><tr><td style="width: 100%"><div class="g"></div></td>
  <td style="width: 100px"><div class="b"></div></td></tr></table></div>
<div id="case3"><table><tr><td style="width: 90%"><div class="g"></div></td><td><div class="b"></div></td></tr>
  <tr><td colspan="2"><div class="wide" style="width: 380px"></div></td></tr></table></div>
<div id="case4"><table><tr><td style="width: 50%"><div class="g"></div></td><td><div class="b"></div></td>
  <td></td></tr><tr><td></td><td colspan="2"><div class="wide" style="width: 300px"></div></td></tr></table></div>
<div id="case5"><table><col style="width: 50px"><col><tr><td><span class="text">${"wrap ".repeat(120)}</span></td>
  <td style="width: 25%"><div class="g"></div></td></tr></table></div>
<div id="case6"><table><tr><td style="width: 50%"><div class="g"></div></td><td><div class="b"></div></td>
  <td><div class="r"></div></td></tr><tr><td colspan="2"><div class="wide" style="width: 160px"></div></td>
  <td><div class="wide" style="width: 20px"></div></td></tr></table></div>
<div id="case7"><table><tr><td style="width: 50%"><div class="g"></div></td>
  <td><div class="b"><div style="width: 40px; height: 20px"></div></div></td>
  <td><div class="r"><div style="width: 60px; height: 20px"></div></div></td></tr>
  <tr><td colspan="2"><div class="wide" style="width: 40px"></div></td><td></td></tr></table></div>
<div id="case8"><table><tr><td style="width: 50%"><div class="g"></div></td>
  <td><div class="b"></div></td>
  <td><div class="r"><div style="width: 80px; height: 20px"></div></div></td></tr>
  <tr><td colspan="2" style="width: 240px"></td><td></td></tr></table></div>
<div id="case9"><table><tr><td style="width: 90%"><div class="g"></div></td>
  <td style="width: 90%"><div class="b"></div></td><td><div class="r"></div></td></tr>
  <tr><td></td>
  <td colspan="2" style="background-color: #ffff00"><div class="wide" style="width: 100px"></div></td></tr></table></div>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-table-percent-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const png = join(dir, "out.png");
const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const img = decodePng(png);
// The snapshot is two device pixels per CSS pixel.
const px = (x: number, y: number): number[] => {
  const o = (y * img.w + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
};
const near = (p: number[], c: number[]): boolean =>
  Math.abs(p[0] - c[0]) < 8 && Math.abs(p[1] - c[1]) < 8 && Math.abs(p[2] - c[2]) < 8;
const GREEN = [0x00, 0x80, 0x00];
const BLUE = [0x00, 0x00, 0xff];
const RED = [0xff, 0x00, 0x00];
const YELLOW = [0xff, 0xff, 0x00];

/** The first contiguous run of `c` in device row `y`, as [start, end], or null. */
function run1(y: number, c: number[]): number[] | null {
  let start = -1;
  for (let x = 0; x <= img.w; x++) {
    const hit = x < img.w && near(px(x, y), c);
    if (hit && start < 0) start = x;
    if (!hit && start >= 0) return [start, x - 1];
  }
  return null;
}
/** A run's width in CSS px. */
const cssW = (r: number[] | null): number => (r === null ? -1 : (r[1] - r[0] + 1) / 2);

{
  const g = run1(20, GREEN);
  const b = run1(20, BLUE);
  check("a 90% column keeps its share beside a cell spanning it", cssW(g) === 360, `green ${cssW(g)}`);
  check("the auto column beside it takes the 40px left", cssW(b) === 40, `blue ${cssW(b)}`);
}

{
  const g = run1(220, GREEN);
  const b = run1(220, BLUE);
  check("a 100% column leaves a 100px column its width", cssW(g) === 300, `green ${cssW(g)}`);
  check("the 100px column keeps it", cssW(b) === 100, `blue ${cssW(b)}`);
}

{
  const g = run1(420, GREEN);
  const b = run1(420, BLUE);
  check("a collapsed 90% share is an extent with its lines' halves", Math.abs(cssW(g) - 358.1) <= 0.5,
    `green ${cssW(g)}`);
  check("the collapsed auto column takes the rest of the extent", Math.abs(cssW(b) - 38.9) <= 0.5,
    `blue ${cssW(b)}`);
}

{
  const g = run1(620, GREEN);
  const b = run1(620, BLUE);
  check("a spanning cell over auto columns only keeps its room from the share",
    cssW(g) === 100, `green ${cssW(g)}`);
  // The spanning cell's 300px is shared by the two empty auto columns.
  check("the auto columns hold the spanning cell", cssW(b) === 150, `blue ${cssW(b)}`);
}

{
  const g = run1(820, GREEN);
  check("a 25% column keeps its share beside a 50px column of wrapping text", cssW(g) === 100,
    `green ${cssW(g)}`);
  // The text column takes the 300px left, so the share starts there.
  check("the 50px column of text takes the room left", g !== null && g[0] / 2 === 300,
    `green starts at ${g === null ? -1 : g[0] / 2}`);
}

{
  const g = run1(1320, GREEN);
  const b = run1(1320, BLUE);
  const r = run1(1320, RED);
  check("a 50% column keeps its share under a cell it already holds", cssW(g) === 200, `green ${cssW(g)}`);
  check("the auto column the cell spans takes its half of the cell", Math.abs(cssW(b) - 160) <= 0.5,
    `blue ${cssW(b)}`);
  check("the auto column outside the span keeps to its own", Math.abs(cssW(r) - 40) <= 0.5,
    `red ${cssW(r)}`);
}

{
  const g = run1(1620, GREEN);
  const b = run1(1620, BLUE);
  const r = run1(1620, RED);
  check("a cell the share holds asks nothing of the auto column it spans", cssW(g) === 200,
    `green ${cssW(g)}`);
  check("the auto column it spans grows only by its own width", Math.abs(cssW(b) - 80) <= 0.5,
    `blue ${cssW(b)}`);
  check("the auto column outside the span grows only by its own width", Math.abs(cssW(r) - 120) <= 0.5,
    `red ${cssW(r)}`);
}

{
  const g = run1(1820, GREEN);
  const b = run1(1820, BLUE);
  const r = run1(1820, RED);
  check("a cell that declares a width leaves the 50% share its 200px", cssW(g) === 200,
    `green ${cssW(g)}`);
  // The 240px the cell declares is a floor on its span: the half outside the share is the auto
  // column's, 120px, which the cell's empty content asks for just as much as text would.
  check("the auto column the cell spans takes the half of the width outside the share",
    cssW(b) === 120, `blue ${cssW(b)}`);
  check("the column beside them keeps its own 80px", cssW(r) === 80, `red ${cssW(r)}`);
}

{
  const g = run1(2020, GREEN);
  const b = run1(2020, BLUE);
  const r = run1(2020, RED);
  check("the first of two 90% shares keeps its 360px", cssW(g) === 360, `green ${cssW(g)}`);
  // Two 90% shares ask for 720px of a 400px table, so the second keeps what the first left.
  check("a share competing percentages clip keeps what the table has left", cssW(b) === 40,
    `blue ${cssW(b)}`);
  check("the auto column beside a clipped share keeps the room its cell needs", cssW(r) === 60,
    `red ${cssW(r)}`);
  // The 100px the cell holds spans the clipped share and the auto column, which together hold it.
  const cell = run1(2050, YELLOW);
  check("a cell spanning a clipped share keeps its unbreakable content", cssW(cell) === 100,
    `cell ${cssW(cell)}`);
}

if (failed > 0) {
  console.error(`\n${failed} percentage column check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall percentage column checks passed");
