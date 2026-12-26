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
//
// The edge is the one the box's used inline axis ends at, and the box elides only when its
// `overflow` clips that axis: in a vertical writing mode the inline axis is the physical vertical
// one, and paint containment, which is not an `overflow` value, leaves both axes visible.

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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=780">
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
#vclip { top: 400px; left: 10px; width: 40px; height: 100px; writing-mode: vertical-rl;
  overflow-x: visible; overflow-y: clip; }
#vspill { top: 400px; left: 80px; width: 40px; height: 100px; writing-mode: vertical-rl;
  overflow-x: clip; overflow-y: visible; }
#contained { top: 520px; left: 10px; width: 100px; height: 40px; contain: paint; overflow: visible; }
#halfgone { top: 580px; width: 100px; font-size: 10px; }
#halffit { top: 620px; width: 100px; font-size: 10px; }
#halfgone b, #halffit b { display: inline-block; height: 10px; background: #00ff00; opacity: 0.5; }
#halfgone b { width: 150px; }
#halffit b { width: 40px; }
#nestgone { top: 660px; width: 100px; font-size: 10px; }
#nestfit { top: 700px; width: 100px; font-size: 10px; }
#nestgone b, #nestfit b { display: inline-block; height: 10px; }
#nestgone b { width: 150px; }
#nestfit b { width: 40px; }
#nestgone i, #nestfit i { display: inline-block; width: 20px; height: 10px; background: #00ff00; }
.pos { position: relative; }
.fade { opacity: 0.5; }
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
<div class="box" id="vclip"><span>${LONG}</span></div>
<div class="box" id="vspill"><span>${LONG}</span></div>
<div class="box" id="contained"><span>${TEXT}</span></div>
<div class="box" id="halfgone"><span>abc</span><b></b></div>
<div class="box" id="halffit"><span>ab</span><b></b><span>cdefghijklmnop</span></div>
<div class="box" id="nestgone"><span>abc</span><b><i class="pos"></i><i class="fade"></i></b></div>
<div class="box" id="nestfit"><span>ab</span><b><i class="pos"></i><i class="fade"></i></b><span>cdefghijklmnop</span></div>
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
// A #00ff00 box faded to 50% over the white page, rather than drawn opaque.
const isHalfGreen = (x: number, y: number): boolean => {
  const [r, g, b] = rgb(x, y);
  return g > 200 && r > 70 && r < 180 && b > 70 && b < 180;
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

// `text-overflow` cuts the inline axis its writing mode gives the box, whose overflow property is
// the physical one that axis runs on (CSS Overflow 3, 5.1, CSS Writing Modes 4, 6.1). A vertical-rl
// box runs its line down the page, so `overflow-y` clips its inline axis and `overflow-x` clips
// across its lines. (These boxes are at x=10..50 and x=80..120, y=400..500.)
check("a vertical line clips on its inline axis and ends in an ellipsis", anyIn(isRed, 10, 50, 470, 500),
  "expected the block's ellipsis where the vertical line runs past the box");
check("a vertical line draws no ellipsis across its lines", !anyIn(isRed, 10, 50, 400, 465),
  "expected the ellipsis only at the end of the inline axis");
check("a vertical line keeps the text along its inline axis", anyIn(isBlue, 10, 50, 405, 465));

// The inverse: the box clips across its lines and leaves its inline axis visible, which is a
// combination `overflow` allows (`clip` is not a scroll container, so it doesn't make the other
// axis `auto`). The line runs past the box with no ellipsis, as its inline axis is not clipped.
check("a line clipped across its lines draws no ellipsis", !anyIn(isRed, 80, 120, 400, 500),
  "expected no ellipsis in a box whose overflow on its inline axis is visible");
check("a line with a visible inline axis runs past the box", anyIn(isBlue, 80, 120, 505, 615),
  "expected the text below the box");

// Paint containment clips the box's contents to its padding box, but containment is not an
// `overflow` value: no axis of the box clips its overflow, so there is no ellipsis to draw.
check("paint containment clips the content past the box", !anyIn(isBlue, 111, 200, 520, 560),
  "expected the text past the padding box clipped");
check("paint containment alone draws no ellipsis", !anyIn(isRed, 60, 110, 520, 560),
  "expected no ellipsis where an `overflow` clip would have ended the line");

// An atomic inline-level box with `opacity` below 1 is a stacking context of its own, so it paints
// in the context's layer rather than its parent's walk. It is still inline content on the line, and
// the ellipsis still hides it when it runs past the edge, rather than being covered by it: the line
// ends in the block's red ellipsis with no faded box under it. (#halfgone is at x=10..110,
// y=580..590; its trailing box starts at page x=28 and runs past the box's edge at 110.)
check("an atomic box the ellipsis replaces is hidden though it paints in its context's layer",
  !anyIn(isHalfGreen, 10, 110, 578, 600), "expected the faded box past the edge hidden");
check("a line whose atomic box is replaced still ends in the block's ellipsis",
  anyIn(isRed, 25, 45, 578, 600), "expected the ellipsis the faded box would have covered");

// The box that fits stays, drawn by that same layer and faded by its own opacity: the ellipsis takes
// its room from the run after it. (#halffit is at x=10..110, y=620..630; its box spans x=22..62.)
check("an atomic box the ellipsis keeps is painted in its context's layer",
  anyIn(isHalfGreen, 22, 62, 618, 640), "expected the faded box that fits before the ellipsis");
check("the run after the kept atomic box makes room for the ellipsis",
  anyIn(isRed, 90, 110, 618, 640), "expected the ellipsis at the end of that line");

// Hiding an atomic box hides everything inside it, including descendants that paint in a layer
// of their own: a positioned box and a box with `opacity` below 1 inside the replaced box are
// gone with it. (#nestgone is at x=10..110, y=660..670; its trailing box starts at page x=28,
// holding an opaque positioned box at x=28..48 and a faded one at x=48..68, both inside the clip.)
check("a positioned box inside an atomic box the ellipsis replaces is hidden",
  !anyIn(isGreen, 10, 110, 658, 680), "expected the positioned descendant hidden with its box");
check("an opacity box inside an atomic box the ellipsis replaces is hidden",
  !anyIn(isHalfGreen, 10, 110, 658, 680), "expected the faded descendant hidden with its box");

// Inside the atomic box that fits, the same descendants still paint. (#nestfit is at x=10..110,
// y=700..710; its box spans x=22..62, the positioned box x=22..42 and the faded one x=42..62.)
check("a positioned box inside an atomic box the ellipsis keeps is painted",
  anyIn(isGreen, 22, 42, 698, 720), "expected the positioned descendant of the kept box");
check("an opacity box inside an atomic box the ellipsis keeps is painted",
  anyIn(isHalfGreen, 42, 62, 698, 720), "expected the faded descendant of the kept box");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
