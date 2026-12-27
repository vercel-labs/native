// Rects of text in a box that lays its content out down the page: a range over an element's own
// text gives one rect per line, as wide as the characters it holds, and an inline box gives one
// per run of its content, each turned back onto the page the way the line was turned. Every
// expected line was taken from Chrome, to one decimal place.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=300"><style>
@font-face { font-family: "Fixture"; src: url("fixture.ttf"); }
html, body { margin: 0; padding: 0; font: 16px/20px "Fixture"; }
.v { position: absolute; top: 10px; width: 100px; height: 200px; background: #eeeeee; }
#rl { left: 10px; writing-mode: vertical-rl; }
#lr { left: 130px; writing-mode: vertical-lr; }
#s { background: #888888; }
</style></head><body>
<div class="v" id="rl">abcdefghij klmnopqrst uvwxyz</div>
<div class="v" id="lr">abcdefghij klmnopqrst uvwxyz</div>
<div class="v" id="sa" style="top: 220px"><span id="s">abc def</span></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const one = (v: number): number => Math.round(v * 10) / 10;
const fmt = (r: DOMRect): string => [r.left, r.top, r.width, r.height].map(one).join(",");
function log(id: string, from: number, to: number): void {
  const el = document.getElementById(id) as Element;
  const node = el.firstChild as Node;
  const r = document.createRange();
  r.setStart(node, from);
  r.setEnd(node, to);
  const rects: string[] = [];
  const list = r.getClientRects();
  for (let i = 0; i < list.length; i++) rects.push(fmt(list[i]));
  console.log(id + " " + from + ".." + to + " rects " + rects.join(" | ") + " box " + fmt(r.getBoundingClientRect()));
}
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ["rl", "lr"]) {
      log(id, 2, 7);
      log(id, 0, 28);
      log(id, 15, 20);
    }
    const s = document.getElementById("s") as Element;
    const list = s.getClientRects();
    const parts: string[] = [];
    for (let i = 0; i < list.length; i++) parts.push(fmt(list[i]));
    console.log("span rects " + parts.join(" | "));
  });
});
`;

const EXPECTED_LOG = [
  // The first line's column is the rightmost of the box, its font box inset from the content edge
  // by the upper leading; five characters of it are 41.9 of the line's 169.9 long.
  "rl 2..7 rects 89,28.8,22,41.9 box 89,28.8,22,41.9",
  // The whole text makes two columns: the first 169.9 long, the second 54.8, one line height apart.
  "rl 0..28 rects 89,10,22,169.9 | 69,10,22,54.8 box 69,10,42,169.9",
  // A run that starts partway down the first column.
  "rl 15..20 rects 89,130.5,22,43.7 box 89,130.5,22,43.7",
  // vertical-lr stacks the other way, from the left edge.
  "lr 2..7 rects 129,28.8,22,41.9 box 129,28.8,22,41.9",
  "lr 0..28 rects 129,10,22,169.9 | 149,10,22,54.8 box 129,10,42,169.9",
  "lr 15..20 rects 129,130.5,22,43.7 box 129,130.5,22,43.7",
  // An inline box's background is one rect for the run, turned onto the page with the line.
  "span rects 0,219,55,22",
];

// Chrome's shaper and HarfBuzz measure the same face with advances that differ in the last few
// hundredths of a pixel, which a rect carries into its position and width. The lines are printed
// to a tenth, so their numbers are compared within a tenth; everything between the numbers — the
// id, the character offsets, the words and the count of rects — must match exactly.
function sameLine(want: string, got: string): boolean {
  const wantParts = want.split(/-?\d+(?:\.\d+)?/g);
  const gotParts = got.split(/-?\d+(?:\.\d+)?/g);
  const wantNums = want.match(/-?\d+(?:\.\d+)?/g) ?? [];
  const gotNums = got.match(/-?\d+(?:\.\d+)?/g) ?? [];
  if (wantParts.length !== gotParts.length || wantNums.length !== gotNums.length) return false;
  for (let i = 0; i < wantParts.length; i++) if (wantParts[i] !== gotParts[i]) return false;
  for (let i = 0; i < wantNums.length; i++) {
    if (Math.abs(Number(wantNums[i]) - Number(gotNums[i])) > 0.1 + 1e-9) return false;
  }
  return true;
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-vertical-rects-"));
// The font is pinned to a bundled fixture, so the font box, the line height and the advances are
// the same on every platform; the expected lines below are Chrome's for this face.
copyFileSync(fileURLToPath(new URL("./fonts/NotoSans-Variable-Subset.ttf", import.meta.url)), join(dir, "fixture.ttf"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").filter((l) => l !== "");
const want = EXPECTED_LOG;
check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got)}`);
for (let i = 0; i < Math.min(got.length, want.length); i++) check(want[i], sameLine(want[i], got[i]), `got ${JSON.stringify(got[i])}`);

if (failed > 0) {
  console.error(`\n${failed} vertical rect check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall vertical rect checks passed");
