// Text decorations as CSS Text Decoration 3 and 4 place and paint them: which boxes a decoration
// reaches (an atomic inline stops it, `display: contents` generates no box to decorate but doesn't
// stop it), the position and thickness of the lines a decorating box draws over the text it
// decorates, and the layer the shadows, the lines and the text are painted in. Each case sits in
// its own band beside a twin, and the difference between the two is what proves the behaviour.
//   node tests/suite.ts text-decoration-paint

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=1290"><style>
body { margin: 0; background: #ffffff; font: 16px/20px monospace; color: #000000; }
.band { position: absolute; left: 10px; width: 560px; height: 40px; }
.u { text-decoration: underline; }
#atomic-grid { top: 10px; }
#atomic-control { top: 50px; }
#atomic-block { top: 90px; }
#contents-through { top: 130px; }
#contents-own { top: 170px; }
#contents-float { top: 210px; }
#metrics-propagated { top: 250px; height: 60px; }
#metrics-control { top: 320px; }
#round-23 { top: 360px; }
#round-2 { top: 400px; }
#round-3 { top: 440px; }
#round-min { top: 480px; }
#round-1 { top: 520px; }
#order-under { top: 560px; }
#order-through { top: 600px; }
#shadow { top: 640px; }
#shadow-translucent { top: 680px; height: 60px; }
#shadow-order { top: 750px; height: 60px; }
#shadow-dashed { top: 820px; height: 60px; }
#shadow-wavy { top: 890px; height: 60px; }
#shadow-split { top: 960px; }
#shadow-whole { top: 1010px; }
#hidden-span { top: 1060px; height: 60px; }
#hidden-twin { top: 1130px; height: 60px; }
#hidden-control { top: 1200px; height: 60px; }
.hidden-deco { text-decoration: underline; line-height: 50px; white-space: pre; }
.big { font-size: 40px; }
.split-shadow { margin-left: 30px; text-decoration: underline; text-decoration-thickness: 2px;
  text-underline-offset: 2px; color: #000000; text-shadow: -19.2px 0 #ff0000; white-space: pre; }
</style></head><body>
<div class="band u" id="atomic-grid"><span style="display: inline-grid">xxxxxxxx</span></div>
<div class="band u" id="atomic-control">xxxxxxxx</div>
<div class="band u" id="atomic-block"><span style="display: inline-block">xxxxxxxx</span></div>
<div class="band u" id="contents-through"><div style="display: contents"><div>xxxxxxxx</div></div></div>
<div class="band" id="contents-own"><div style="display: contents; text-decoration: underline"><div>xxxxxxxx</div></div></div>
<div class="band u" id="contents-float"><span style="display: contents; float: left"><span>xxxxxxxx</span></span></div>
<div class="band" id="metrics-propagated"><div style="font-size: 80px; line-height: 60px; text-decoration: underline"><p style="margin: 0; font: 16px/20px monospace">xxxxxxxx</p></div></div>
<div class="band" id="metrics-control"><p style="margin: 0; font: 16px/20px monospace; text-decoration: underline">xxxxxxxx</p></div>
<div class="band" id="round-23"><span style="text-decoration: underline; text-decoration-thickness: 2.3px; white-space: pre">xx        </span></div>
<div class="band" id="round-2"><span style="text-decoration: underline; text-decoration-thickness: 2px; white-space: pre">xx        </span></div>
<div class="band" id="round-3"><span style="text-decoration: underline; text-decoration-thickness: 3px; white-space: pre">xx        </span></div>
<div class="band" id="round-min"><span style="text-decoration: underline; text-decoration-thickness: 0.3px; white-space: pre">xx        </span></div>
<div class="band" id="round-1"><span style="text-decoration: underline; text-decoration-thickness: 1px; white-space: pre">xx        </span></div>
<div class="band" id="order-under"><span style="color: #ff0000; text-decoration: underline; text-decoration-color: #0000ff; text-decoration-thickness: 14px; text-underline-offset: -14px">MMMM</span></div>
<div class="band" id="order-through"><span style="color: #0000ff; text-decoration: line-through; text-decoration-color: #ff0000; text-decoration-thickness: 6px">HHHH</span></div>
<div class="band" id="shadow"><span style="text-decoration: underline; text-shadow: 8px 8px #000000; white-space: pre">ll            </span></div>
<div class="band" id="shadow-translucent"><span style="font-size: 24px; line-height: 24px; color: #00a000; text-decoration: underline; text-decoration-thickness: 8px; text-underline-offset: -10px; text-shadow: 0 30px rgba(0, 0, 255, 0.5); white-space: pre">MMMM      </span></div>
<div class="band" id="shadow-order"><span style="font-size: 24px; line-height: 24px; color: #00a000; text-decoration: underline; text-decoration-thickness: 6px; text-underline-offset: -12px; text-shadow: 0 30px #ff0000, 0 32px #0000ff; white-space: pre">MMMM      </span></div>
<div class="band" id="shadow-dashed"><span style="text-decoration: underline dashed; text-decoration-thickness: 3px; text-shadow: 0 24px 4px #000000; white-space: pre">ll            </span></div>
<div class="band" id="shadow-wavy"><span style="text-decoration: underline wavy; text-decoration-thickness: 2px; text-shadow: 0 24px 4px #000000; white-space: pre">ll            </span></div>
<div class="band" id="shadow-split"><div class="split-shadow"><span>MMMM</span><span>MMMM</span></div></div>
<div class="band" id="shadow-whole"><div class="split-shadow">MMMMMMMM</div></div>
<div class="band hidden-deco" id="hidden-span">xx          <span class="big" style="visibility: hidden">MM</span></div>
<div class="band hidden-deco" id="hidden-twin">xx          <span class="big" style="color: transparent">MM</span></div>
<div class="band hidden-deco" id="hidden-control">xx          <span class="big" style="visibility: hidden; display: inline-block">MM</span></div>
</body></html>`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-text-decoration-paint-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);

/** The snapshot's device pixels per CSS pixel: it draws the page at twice its size. */
const scale = img.w / 600;
const dev = (v: number): number => Math.round(v * scale);
const at = (x: number, y: number): number[] => {
  const o = (y * img.w + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
};

/** How much of one device row ink covers, from 0 to 1. */
function cover(x0: number, x1: number, y: number): number {
  let sum = 0;
  for (let x = x0; x < x1; x++) sum += 1 - Math.min(...at(x, y).slice(0, 3)) / 255;
  return sum / (x1 - x0);
}

/** A run of rows at least part of a band's width is covered on, as its device rows. */
interface Group {
  top: number;
  bottom: number;
}

/**
 * The runs of rows of a band that a decoration line fills, top to bottom. A row counts as the
 * line's when most of the way across the band is inked, and the rows of its antialiased edges join
 * the run they touch; a glyph's row inks far less of the band, so it names no line of its own.
 */
function lineGroups(y: number, x0: number, x1: number, height = 40): Group[] {
  const strong: boolean[] = [];
  const any: boolean[] = [];
  for (let row = dev(y); row < dev(y + height); row++) {
    const c = cover(dev(x0), dev(x1), row);
    strong.push(c >= 0.5);
    any.push(c >= 0.05);
  }
  const out: Group[] = [];
  for (let i = 0; i < strong.length; i++) {
    if (!strong[i]) continue;
    let top = i;
    let bottom = i;
    while (top > 0 && any[top - 1]) top--;
    while (bottom + 1 < any.length && any[bottom + 1]) bottom++;
    out.push({ top: dev(y) + top, bottom: dev(y) + bottom });
    i = bottom;
  }
  return out;
}

/** How many device rows a band's decoration line covers, over its trailing spaces. */
function lineRows(y: number, x0 = 40, x1 = 100): number {
  const groups = lineGroups(y, x0, x1);
  return groups.length === 0 ? 0 : groups[groups.length - 1].bottom - groups[groups.length - 1].top + 1;
}

/** The last row of a band's glyphs, above the band's decoration line. */
function glyphBottom(y: number, line: Group, x0 = 10, x1 = 100): number {
  for (let row = line.top - 1; row >= dev(y); row--) {
    if (cover(dev(x0), dev(x1), row) > 0.02) return row;
  }
  return -1;
}

/** Inked pixels of a rect that are nearer red than green or blue. */
function red(x0: number, y0: number, x1: number, y1: number): number {
  let n = 0;
  for (let y = dev(y0); y < dev(y1); y++) {
    for (let x = dev(x0); x < dev(x1); x++) {
      const [rr, gg, bb] = at(x, y);
      if (rr > 150 && gg < 110 && bb < 110) n++;
    }
  }
  return n;
}

/** Inked pixels of a rect that are nearer blue than red or green. */
function blue(x0: number, y0: number, x1: number, y1: number): number {
  let n = 0;
  for (let y = dev(y0); y < dev(y1); y++) {
    for (let x = dev(x0); x < dev(x1); x++) {
      const [rr, gg, bb] = at(x, y);
      if (bb > 150 && rr < 110 && gg < 110) n++;
    }
  }
  return n;
}

/** The device rows of a rect that hold a pixel of the chosen colour. */
function colourRows(y: number, x0: number, x1: number, count: (x0: number, y0: number, x1: number, y1: number) => number): number[] {
  const out: number[] = [];
  for (let row = dev(y); row < dev(y + 40); row++) {
    if (count(x0, row / scale, x1, (row + 1) / scale) > 0) out.push(row);
  }
  return out;
}

// An atomic inline lays out on its own, so a decoration declared above it is not drawn over its
// text (CSS Text Decoration 3 §2: not propagated to the contents of atomic inline descendants),
// while the same run in a plain inline box takes it.
check("a plain inline's text takes the parent's underline", lineGroups(50, 10, 100).length === 1,
  JSON.stringify(lineGroups(50, 10, 100)));
check("an inline-grid's text takes no underline from its parent", lineGroups(10, 10, 100).length === 0,
  JSON.stringify(lineGroups(10, 10, 100)));
check("an inline-block's text takes none either", lineGroups(90, 10, 100).length === 0,
  JSON.stringify(lineGroups(90, 10, 100)));

// A decoration propagates through a `display: contents` element, which generates no box to stop
// at, but one declared on that element decorates nothing: line decorations travel the box tree
// rather than inheriting (CSS Text Decoration 3 §2, note).
check("a decoration reaches a block through a display: contents wrapper", lineGroups(130, 10, 100).length === 1,
  JSON.stringify(lineGroups(130, 10, 100)));
check("a decoration declared on a display: contents element decorates nothing", lineGroups(170, 10, 100).length === 0,
  JSON.stringify(lineGroups(170, 10, 100)));
check("a float on a boxless element doesn't stop the decoration", lineGroups(210, 10, 100).length === 1,
  JSON.stringify(lineGroups(210, 10, 100)));

// A decorating box's lines are measured from the text it decorates on the line, so a 16px
// paragraph inside an 80px underlined block takes the same underline as one that declares the
// decoration itself (CSS Text Decoration 4 §2.4, §2.5).
const propagated = lineGroups(250, 10, 100)[0] ?? null;
const control = lineGroups(320, 10, 100)[0] ?? null;
const thicknessOf = (g: Group | null): number => (g === null ? -1 : g.bottom - g.top + 1);
const offsetOf = (y: number, g: Group | null): number => (g === null ? -1 : g.top - glyphBottom(y, g) - 1);
check("a decoration propagated into smaller text uses that text's metrics",
  propagated !== null && control !== null && thicknessOf(propagated) === thicknessOf(control) &&
  offsetOf(250, propagated) === offsetOf(320, control),
  `propagated ${JSON.stringify(propagated)} at ${offsetOf(250, propagated)}, control ${JSON.stringify(control)} at ${offsetOf(320, control)}`);

// A decoration's thickness is rounded to a whole device pixel, and kept at one (CSS Text
// Decoration 4 §2.4): 2.3px draws what 2px draws, 0.3px what 1px draws, and neither collapses into
// the other or into a third pixel.
const thin = lineRows(360);
const two = lineRows(400);
const three = lineRows(440);
const minimum = lineRows(480);
const one = lineRows(520);
check("2.3px of thickness rounds down to 2px", thin > 0 && thin === two, `${thin} rows vs ${two}`);
check("0.3px of thickness keeps one pixel", minimum === one, `${minimum} rows vs ${one}`);
check("the rounding keeps 1px, 2px and 3px apart", one < two && two < three, `${one}, ${two}, ${three}`);

// The shadows a run casts come first, then the lines under its text, then the text, then the
// line-through (CSS Text Decoration 3 §5.1). A thick underline pulled up across the glyphs stays
// behind them, and a thick line-through covers them, which the two colours show.
const underRows = colourRows(560, 10, 45, blue);
check("an underline is painted under the text",
  underRows.length > 0 && red(10, underRows[0] / scale, 45, (underRows[underRows.length - 1] + 1) / scale) > 0,
  `blue rows ${JSON.stringify(underRows)}: red ${underRows.length === 0 ? 0 : red(10, underRows[0] / scale, 45, (underRows[underRows.length - 1] + 1) / scale)}`);
const throughRows = colourRows(600, 10, 45, red);
check("a line-through is painted over the text",
  throughRows.length > 0 && blue(10, throughRows[0] / scale, 45, (throughRows[throughRows.length - 1] + 1) / scale) === 0,
  `red rows ${JSON.stringify(throughRows)}: blue ${throughRows.length === 0 ? 0 : blue(10, throughRows[0] / scale, 45, (throughRows[throughRows.length - 1] + 1) / scale)}`);

// A shadow layer shadows the text and all its decorations together (CSS Text Decoration 3 §4), so
// the underline casts its own: a second line 8px down and 8px along, over the run's trailing
// spaces, where the band holds no glyph to shadow.
const shadowGroups = lineGroups(640, 40, 140);
const shadowStep = Math.round(8 * scale);
check("an underline casts the run's text shadow",
  shadowGroups.length >= 2 && Math.abs(shadowGroups[1].top - shadowGroups[0].top - shadowStep) <= 1,
  `${JSON.stringify(shadowGroups)}: a shadow ${shadowStep} rows below the line`);

// Each shadow is one shadow of the text and its decorations together, composited once (CSS Text
// Decoration 3 §4): a half-transparent shadow is the same colour where a glyph's shadow meets the
// line's as where the line's is alone, not darker for being drawn twice.
let minRed = 255;
for (let row = dev(706); row < dev(740); row++) {
  for (let col = dev(10); col < dev(200); col++) minRed = Math.min(minRed, at(col, row)[0]);
}
check("a translucent shadow of text and line is composited once",
  minRed >= 110 && minRed <= 150, `darkest red channel ${minRed}, one half-blue layer is about 127`);

// The first shadow in the list is on top (CSS Text Decoration 3 §4), and each holds the text and
// its lines together: the red shadow's glyphs cover the blue shadow's line, rather than every
// line shadow going over every glyph shadow. The rows where the blue line shows below the red one
// over the trailing spaces are the blue shadow's alone; over the glyphs, the red glyphs show there.
const blueOnly: number[] = [];
for (let row = dev(774); row < dev(810); row++) {
  const y0 = row / scale;
  const y1 = (row + 1) / scale;
  if (blue(80, y0, 150, y1) > 0 && red(80, y0, 150, y1) === 0) blueOnly.push(row);
}
const redOverBlue = blueOnly.reduce((sum, row) => sum + red(10, row / scale, 70, (row + 1) / scale), 0);
check("shadows paint in list order, each with its own lines",
  blueOnly.length > 0 && redOverBlue > 0, `blue-only rows ${JSON.stringify(blueOnly)}: red glyph pixels ${redOverBlue}`);

/** The runs of rows a band's trailing spaces are inked on at all, as [first, last] device rows. */
function inkRuns(y: number, height = 60): number[][] {
  const out: number[][] = [];
  for (let row = dev(y); row < dev(y + height); row++) {
    if (cover(dev(40), dev(140), row) <= 0.01) continue;
    const last = out[out.length - 1];
    if (last !== undefined && last[1] === row - 1) last[1] = row;
    else out.push([row, row]);
  }
  return out;
}

/** The pixels of a row over the trailing spaces that hold no ink at all. */
function clearPixels(row: number): number {
  let n = 0;
  for (let col = dev(40); col < dev(140); col++) if (Math.min(...at(col, row).slice(0, 3)) >= 250) n++;
  return n;
}

/** The row of a run that ink covers most. */
function peakRow(run: number[]): number {
  let best = run[0];
  for (let row = run[0]; row <= run[1]; row++) if (cover(dev(40), dev(140), row) > cover(dev(40), dev(140), best)) best = row;
  return best;
}

// A blurred shadow is blurred whatever the line's style: a dashed or wavy line's shadow spreads
// above and below the line it copies, and the dashes' gaps fill in along the line.
for (const [name, y] of [["dashed", 820], ["wavy", 890]] as const) {
  const runs = inkRuns(y);
  const line = runs[0];
  const shadow = runs[runs.length - 1];
  const tall = (r: number[] | undefined): number => (r === undefined ? 0 : r[1] - r[0] + 1);
  check(`a blurred shadow of a ${name} line is soft above and below`,
    runs.length >= 2 && tall(shadow) >= tall(line) + dev(4), `runs ${JSON.stringify(runs)}`);
  if (name === "dashed" && runs.length >= 2) {
    check("a blurred shadow of a dashed line fills the gaps between dashes",
      clearPixels(peakRow(line)) > 0 && clearPixels(peakRow(shadow)) === 0,
      `line row clear ${clearPixels(peakRow(line))}, shadow row clear ${clearPixels(peakRow(shadow))}`);
  }
}

/** Device pixels of one band that differ from the band `dy` CSS px below it. */
function bandDiff(y: number, dy: number, x0 = 10, x1 = 200, height = 40): number {
  let n = 0;
  for (let row = dev(y); row < dev(y + height); row++) {
    for (let col = dev(x0); col < dev(x1); col++) {
      const a = at(col, row);
      const b = at(col, row + dev(dy));
      if (Math.abs(a[0] - b[0]) > 2 || Math.abs(a[1] - b[1]) > 2 || Math.abs(a[2] - b[2]) > 2) n++;
    }
  }
  return n;
}

// A decorating box draws its line across every fragment of the run it decorates, and a shadow
// layer holds the text and all its decorations together and sits below them (CSS Text Decoration 3
// §4; §5.1 paints shadows, then the lines, then the text). So the shadow of the line goes down
// across the whole line rather than fragment by fragment over the text already drawn: the second
// box's shadow here reaches a clear two glyphs back, over the first box's glyphs, and those keep
// the pixels they take in the same run written as one text node. The two bands are that twin pair.
const splitGlyphRed = red(40, 960, 78, 1000);
const wholeGlyphRed = red(40, 1010, 78, 1050);
const shadowAhead = red(10, 960, 40, 1000);
check("a decorated run's shadow reaches back past the run's start",
  shadowAhead > 0, `${shadowAhead} red pixels over the space before the run`);
check("a later fragment's shadow isn't painted over an earlier fragment's glyphs",
  splitGlyphRed <= wholeGlyphRed + 20,
  `split run ${splitGlyphRed} red pixels over the first box, single run ${wholeGlyphRed}`);
const shadowSplit = bandDiff(960, 50);
check("splitting a decorated run into two boxes leaves its shadow where it was",
  shadowSplit <= 64, `${shadowSplit} pixels differ from the single run`);

// A hidden box still takes part in layout, so the text it holds still counts toward the
// thickness, offset and top edge of the decorations of the line; only its drawing is skipped (CSS
// Text Decoration 4 §2). The underline over the visible text beside a hidden larger span is the
// one a transparent span of the same size gives, not the one an atomic box (which the decoration
// doesn't reach) leaves.
const hiddenLine = (y: number): number[] => lineGroups(y, 40, 100, 60).map((g) => [g.top - dev(y), g.bottom - dev(y)]).flat();
const hiddenSpan = hiddenLine(1060);
const hiddenTwin = hiddenLine(1130);
const hiddenControl = hiddenLine(1200);
check("a hidden span's text counts toward the line's decoration metrics",
  hiddenSpan.length === 2 && JSON.stringify(hiddenSpan) === JSON.stringify(hiddenTwin),
  `hidden ${JSON.stringify(hiddenSpan)}, transparent ${JSON.stringify(hiddenTwin)}`);
check("the hidden span changes the line it is measured into",
  hiddenControl.length === 2 && JSON.stringify(hiddenSpan) !== JSON.stringify(hiddenControl),
  `hidden ${JSON.stringify(hiddenSpan)}, without it ${JSON.stringify(hiddenControl)}`);
check("a hidden span draws none of the decoration over itself",
  lineGroups(1060, 135, 170, 60).length === 0, JSON.stringify(lineGroups(1060, 135, 170, 60)));

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall text decoration paint checks passed");
