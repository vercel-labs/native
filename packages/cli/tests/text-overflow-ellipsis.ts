// text-overflow: ellipsis, as CSS Overflow 3 5.1 and CSS Overflow 4 5.2.1 define it: the ellipsis
// is styled and baseline-aligned by the block container, never by the inline box whose text it
// replaces; it hides the characters and atomic inline-level boxes it needs the room from, drawing
// none when the block is hidden; and it stays at the edge the line runs past when the box scrolls.
//   npm test
//
// The page leans on colour rather than glyph metrics: the block's colour (red) says which box the
// ellipsis came from, so an ellipsis styled by the inline span (blue) shows up blue or not at all,
// and a scrolled line's ellipsis sits at the scrollport edge rather than back at the content edge.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const TEXT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".repeat(6);
const LONG = "0123456789".repeat(18);

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=220">
<style>
html, body { margin: 0; background: #fff; }
.box { position: absolute; left: 10px; overflow: hidden; white-space: nowrap;
  text-overflow: ellipsis; color: #ff0000; font: 30px/1 monospace; }
.box span { color: #0000ff; font-size: 10px; }
#styled { top: 0; width: 200px; }
#hidden { top: 60px; width: 200px; visibility: hidden; }
#hidden span { visibility: visible; }
#scrolled { top: 120px; width: 100px; font-size: 10px; white-space: pre; }
#atomic { top: 160px; width: 100px; font-size: 10px; }
#atomic b { display: inline-block; width: 150px; height: 10px; background: #00ff00; }
</style></head><body>
<div class="box" id="styled"><span>${TEXT}</span></div>
<div class="box" id="hidden"><span>${TEXT}</span></div>
<div class="box" id="scrolled"><span>${LONG}</span></div>
<div class="box" id="atomic">abc<b></b></div>
<script src="app.ts"></script>
</body></html>`;

// The scrolled box shows its content from 60px on: the characters the scroll revealed run to the
// scrollport's end edge, where the ellipsis goes.
const SCRIPT = `document.getElementById("scrolled")!.scrollLeft = 60;
`;

function buildAndRun(): Image {
  const dir = mkdtempSync(join(tmpdir(), "native-text-overflow-ellipsis-"));
  writeFileSync(join(dir, "index.html"), PAGE);
  writeFileSync(join(dir, "app.ts"), SCRIPT);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  const png = join(dir, "out.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return decodePng(png);
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const img = buildAndRun();
// Snapshots are 2x the CSS pixels the page lays out in.
function rgb(x: number, y: number): [number, number, number] {
  const o = (Math.round(y * 2) * img.w + Math.round(x * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}

const isRed = (x: number, y: number): boolean => {
  const [r, g, b] = rgb(x, y);
  return r > 150 && g < 100 && b < 100;
};
const isBlue = (x: number, y: number): boolean => {
  const [r, g, b] = rgb(x, y);
  return b > 150 && r < 100;
};
const isGreen = (x: number, y: number): boolean => {
  const [r, g, b] = rgb(x, y);
  return g > 150 && r < 100 && b < 100;
};
const isInk = (x: number, y: number): boolean => {
  const [r, g, b] = rgb(x, y);
  return r < 0xf0 || g < 0xf0 || b < 0xf0;
};

function anyIn(test: (x: number, y: number) => boolean, x0: number, x1: number, y0: number, y1: number): boolean {
  for (let x = x0; x <= x1; x += 0.5) {
    for (let y = y0; y <= y1; y += 0.5) if (test(x, y)) return true;
  }
  return false;
}

// A 10px blue span in a 30px red block: the ellipsis that ends the line is the block's, so it comes
// out red and large, right after the blue text stops. Had the inline box styled it, no red glyph
// would be drawn at the end of the line at all. (The boxes sit at x=10, so the 200px one ends at
// page x=210.)
check("the text the line keeps is the inline box's", anyIn(isBlue, 12, 180, 0, 50));
check("the block's own styling draws the ellipsis", anyIn(isRed, 190, 209, 0, 50),
  "expected red ellipsis glyphs at the end of the box");

// The block hides its own painting, so the ellipsis is hidden with it: the line ends where the cut
// is, with nothing drawn after the characters that stay.
check("a hidden block draws no ellipsis", anyIn(isBlue, 12, 180, 60, 110), "the visible span still draws");
check("a hidden block leaves the cells past the cut empty", !anyIn(isInk, 192, 209, 60, 110),
  "expected nothing after the characters that stay");

// Scrolled by 60px, the line runs past the scrollport at the box's end edge, so the ellipsis ends
// there — not back at the content edge the unscrolled line ended at.
check("a scrolled line ends in an ellipsis at the scrollport edge", anyIn(isRed, 99, 109, 120, 140),
  "expected the ellipsis in the last stretch of the box");
check("a scrolled line does not keep its ellipsis at the content edge", !anyIn(isRed, 30, 80, 120, 140),
  "expected no ellipsis where the unscrolled line ended");
check("the characters past a scrolled ellipsis are hidden", !anyIn(isBlue, 100, 109, 120, 140),
  "expected the characters the scroll revealed past the ellipsis to be hidden");

// An atomic inline-level box that runs past the edge is hidden, and the ellipsis takes its place:
// no green box, and the block's ellipsis where the box would have started.
check("the ellipsis replaces an atomic inline-level box that runs past the edge",
  anyIn(isRed, 15, 60, 160, 180));
check("the atomic inline-level box the ellipsis replaces is not drawn", !anyIn(isGreen, 10, 110, 160, 180),
  "expected no green box in the eliding line");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
