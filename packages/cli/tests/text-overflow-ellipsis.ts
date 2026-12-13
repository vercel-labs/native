// text-overflow: ellipsis, as CSS Overflow 3 5.1 and CSS Overflow 4 5.2.1 define it: the ellipsis
// is styled and baseline-aligned by the block container, never by the inline box whose text it
// replaces; it hides the characters and atomic inline-level boxes it needs the room from, drawing
// none when the block is hidden; and it stays at the edge the line runs past when the box scrolls.
//   npm test
//
// The page leans on colour rather than glyph metrics: the block's colour (red) says which box the
// ellipsis came from, so an ellipsis styled by the inline span (blue) shows up blue or not at all,
// and a scrolled line's ellipsis sits at the scrollport edge rather than back at the content edge.
//
// The ellipsis goes at the end edge the box's direction gives it, so a right-to-left line is
// trimmed from its left, with what stays flush against its start edge; a right-to-left run at the
// end of a left-to-right line is trimmed from the side the line ends on.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const TEXT = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".repeat(6);
const LONG = "0123456789".repeat(18);
// One word of Hebrew letters: a run with no spaces is shaped as one right-to-left run whichever
// face the host takes its spaces from.
const HEBREW = "אבגדהוזחטיכלמנסעפצקרשת".repeat(8);

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=390">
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
#walk { top: 190px; width: 100px; }
#drop { top: 230px; width: 100px; }
#walk b, #drop b { display: inline-block; width: 75px; height: 10px; background: #00ff00; }
#walk span + span, #drop span + span { color: #ff00ff; }
#rtl { top: 270px; width: 200px; direction: rtl; }
#mixed { top: 310px; width: 200px; }
#rtl span, #mixed span { font-family: sans-serif; }
#hiddenrun { top: 350px; width: 200px; }
#hiddenrun span { visibility: hidden; }
</style></head><body>
<div class="box" id="styled"><span>${TEXT}</span></div>
<div class="box" id="hidden"><span>${TEXT}</span></div>
<div class="box" id="scrolled"><span>${LONG}</span></div>
<div class="box" id="atomic">abc<b></b></div>
<div class="box" id="walk"><b></b><span>cdef</span><span>ghijklmnop</span></div>
<div class="box" id="drop"><span>ab</span><b></b><span>cdefghij</span></div>
<div class="box" id="rtl"><span>${HEBREW}</span></div>
<div class="box" id="mixed"><span>ab </span><span>${HEBREW}</span></div>
<div class="box" id="hiddenrun"><span>${TEXT}</span></div>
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
const isMagenta = (x: number, y: number): boolean => {
  const [r, g, b] = rgb(x, y);
  return r > 150 && b > 150 && g < 100;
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

// The ellipsis needs more room than the run that crosses the edge has before it, so it takes the
// room from the run before that: two characters' worth of the first span go, and the atomic box
// that starts the line stays (CSS Overflow 3, 5.1). The boxes sit at x=10, so the 100px ones end at
// page x=110; the 75px atomic box ends at 85, and the 10px monospace characters are about 6px.
check("the ellipsis takes its room from the run before the one that crosses the edge",
  anyIn(isRed, 92, 109, 190, 220), "expected the block's ellipsis inside the first span's room");
check("the run that crosses the edge is hidden whole", !anyIn(isMagenta, 10, 110, 190, 220),
  "expected none of the second span drawn");
check("the earlier run keeps the characters that fit before the ellipsis", anyIn(isBlue, 85, 91, 190, 220));
check("the earlier run drops the characters the ellipsis needs", !anyIn(isBlue, 93, 110, 190, 220),
  "expected the first span cut after one character");
check("the atomic box that starts the line stays", anyIn(isGreen, 12, 80, 190, 220));

// Here an atomic box sits between the first span and the run that crosses the edge: the ellipsis
// hides it whole and follows the first span.
check("an atomic box before the crossing run is hidden whole for the ellipsis", !anyIn(isGreen, 10, 110, 230, 260),
  "expected no green box on the line");
check("the ellipsis follows the run before the hidden atomic box", anyIn(isRed, 22, 45, 230, 260));
check("the run before the hidden atomic box stays", anyIn(isBlue, 10, 21, 230, 260));
check("the run past the hidden atomic box is hidden", !anyIn(isMagenta, 10, 110, 230, 260));

/** The first (or, with `last`, the last) half-pixel column in [x0, x1] with a red pixel in the band. */
function redColumn(x0: number, x1: number, y0: number, y1: number, last: boolean): number {
  let found = NaN;
  for (let x = x0; x <= x1; x += 0.5) {
    if (!anyIn(isRed, x, x, y0, y1)) continue;
    if (!last) return x;
    found = x;
  }
  return found;
}

// A right-to-left line runs past its left edge, which is its end edge: the ellipsis goes there,
// and what stays is the start of the line, flush against the right edge it starts from.
const rtlEll = redColumn(10, 60, 270, 300, true);
check("a right-to-left line ends in an ellipsis at its left edge", rtlEll === rtlEll,
  "expected the block's ellipsis at the left of the box");
check("a right-to-left line draws no ellipsis at its right edge", !anyIn(isRed, 150, 209, 270, 300));
check("a right-to-left line keeps the text at its start edge", anyIn(isBlue, 195, 209, 270, 300));
check("the text a right-to-left line keeps runs up to its ellipsis", anyIn(isBlue, rtlEll + 1, rtlEll + 10, 270, 300));
check("nothing is drawn past a right-to-left line's ellipsis", !anyIn(isBlue, 10, redColumn(10, 60, 270, 300, false) - 0.5, 270, 300),
  "expected the text beyond the left edge hidden");

// A right-to-left run at the end of a left-to-right line runs past the right edge: it is cut there
// for the ellipsis, the text before it stays, and nothing follows the ellipsis.
const mixedEll = redColumn(40, 209, 310, 340, false);
check("a mixed-direction line ends in an ellipsis at its right edge", mixedEll === mixedEll);
check("the left-to-right text before the right-to-left run stays", anyIn(isBlue, 10, 21, 310, 340));
check("the right-to-left run keeps the text up to the ellipsis", anyIn(isBlue, mixedEll - 10, mixedEll - 0.5, 310, 340));
check("nothing of the right-to-left run is drawn past the ellipsis", !anyIn(isBlue, mixedEll, 209, 310, 340));

// The ellipsis is the block's: a run it cuts that is itself hidden draws nothing, but the visible
// block still ends the line in its ellipsis.
check("a hidden run in a visible block still ends in the block's ellipsis", anyIn(isRed, 180, 209, 350, 380));
check("a hidden run draws none of its text", !anyIn(isBlue, 10, 209, 350, 380));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
