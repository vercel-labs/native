// Rows absolutely positioned inside an `overflow-y: auto` pane move with the pane's scroll, and a
// paint after that scroll replays the range each row recorded instead of walking it: the range
// stands in the page's own space, one translate away from the new offset. The replay only holds
// while the shift lands on whole pixels of the page and the device, nothing in the range is placed
// by the scroll itself, and no child of it holds such a thing either. Every picture here is the
// one a run without retained ranges paints.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, type Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` - ${detail}`}`);
}

const ROW_H = 60;
const ROWS = 60;
const PANE_H = 500;
const VIEW_W = 1160;
const OFFSET = 1790;
const THUMB = [203, 213, 225]; // #cbd5e1
// A 4x4 PNG with no alpha: rows red, green, blue, white. An image is drawn by a rect that snaps in
// device space inside a transform and in the page's own space outside one.
const IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGP4z8AAR0hMdN5/JAAA0m8X6YFvxBYAAAAASUVORK5CYII=";
const PANES: Array<[string, number]> = [["A", 10], ["B", 240], ["C", 470], ["D", 700], ["E", 930]];
const dir = mkdtempSync(join(tmpdir(), "native-retain-scroll-positioned-"));

const paneRules = PANES.map(([id, left]) =>
  `#pane${id} { position: absolute; left: ${left}px; top: 20px; width: 220px; height: ${PANE_H}px;` +
  ` overflow-y: auto; overflow-x: hidden; background: #ffffff; }`).join("\n");

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${VIEW_W}, height=${PANE_H + 40}, resizable=no">
<title>positioned rows in a scroller</title>
<style>
html, body { margin: 0; padding: 0; background: #ffffff; font: 12px/1.3 system-ui, sans-serif; }
${paneRules}
.col { position: relative; left: 0; top: 0; width: 220px; height: ${ROWS * ROW_H}px; }
.row { position: absolute; left: 0; width: 220px; height: ${ROW_H}px; box-sizing: border-box;
       display: flex; align-items: center; padding: 0 10px; border-bottom: 1px solid rgba(28,28,31,0.10); }
#paneA .row { background: #ffffff; }
/* A layer placed against the viewport: its pixels stay while the page scrolls, so the row that
   paints it cannot be replayed under a translate. */
#paneB .row { background-image: linear-gradient(90deg, #ff3b30 0%, #2a7cff 100%); background-attachment: fixed; }
/* A stacking context whose positioned layer holds a sticky bar, placed by the scroll. */
#paneC .row { z-index: 1; background: #ffffff; }
#paneD .row { background: #ffffff; }
/* A child the row repaints around: its own record holds a layer placed against the viewport. */
.fixedbg { flex: 0 0 auto; width: 60px; height: 20px; margin-left: 8px;
           background-image: linear-gradient(180deg, #ff3b30 0%, #ffe066 100%); background-attachment: fixed; }
#paneE .row { background: #ffffff; }
.shot { flex: 0 0 auto; width: 40px; height: 20px; margin-left: 8px; }
.stick { position: sticky; top: 0; margin-left: 8px; width: 40px; height: 18px; background: #1f9d55; }
.thumb { flex: 0 0 auto; width: 24px; height: 24px; border-radius: 6px; background: #cbd5e1; }
.line { margin-left: 8px; font-weight: 600; white-space: nowrap; }
.btns { position: fixed; right: 4px; top: 4px; z-index: 99; font: 10px monospace; }
.btns div { width: 44px; height: 14px; margin-bottom: 2px; padding: 0 2px; }
/* A box each click changes, so the frame that follows the scroll paints the page. */
#tick { position: absolute; left: 1100px; top: 20px; width: 40px; height: 14px; font: 10px monospace; }
</style>
</head><body>
<div id="paneA"><div class="col" id="colA"></div></div>
<div id="paneB"><div class="col" id="colB"></div></div>
<div id="paneC"><div class="col" id="colC"></div></div>
<div id="paneD"><div class="col" id="colD"></div></div>
<div id="paneE"><div class="col" id="colE"></div></div>
<div id="tick"></div>
<div class="btns" id="btns"></div>
<script type="module" src="app.ts"></script>
</body></html>`);

writeFileSync(join(dir, "app.ts"), `const panes: Record<string, HTMLElement> = {
  A: document.getElementById("paneA")!,
  B: document.getElementById("paneB")!,
  C: document.getElementById("paneC")!,
  D: document.getElementById("paneD")!,
  E: document.getElementById("paneE")!,
};
for (const id of ["A", "B", "C", "D", "E"]) {
  const col = document.getElementById("col" + id)!;
  for (let i = 0; i < ${ROWS}; i++) {
    const row = document.createElement("div");
    row.className = "row";
    row.style.top = String(i * ${ROW_H}) + "px";
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    const line = document.createElement("div");
    line.className = "line";
    line.textContent = "Row " + String(i + 1);
    row.appendChild(thumb);
    if (id === "C") {
      const stick = document.createElement("div");
      stick.className = "stick";
      row.appendChild(stick);
    } else if (id === "D") {
      // The row's own label changes; the child beside it, with the fixed layer, does not.
      const fixed = document.createElement("div");
      fixed.className = "fixedbg";
      row.appendChild(fixed);
    } else if (id === "E") {
      const shot = document.createElement("img");
      shot.className = "shot";
      shot.src = "data:image/png;base64,${IMAGE}";
      row.appendChild(shot);
    }
    row.appendChild(line);
    col.appendChild(row);
  }
}
// Every click also changes a box the rows do not hold, so the next frame paints the page whole and
// the frame's own retained list is the one a scroll replays from.
const tick = document.getElementById("tick")!;
let step = 0;
function bump(): void {
  step++;
  // A colour change names the box alone; a text change would stamp the whole subtree around it.
  tick.style.background = step % 2 === 0 ? "#2a7cff" : "#ff3b30";
}
const buttons: Array<[string, string, number]> = [
  ["s1", "A", ${OFFSET}],
  ["s2", "A", 1500],
  ["s3", "A", 2000],
  ["s1b", "A", ${OFFSET}],
  ["fracA", "A", ${OFFSET} + 0.25],
  ["scrollB", "B", ${OFFSET}],
  ["scrollC", "C", ${OFFSET}],
  ["scrollD", "D", ${OFFSET}],
  ["scrollE", "E", ${OFFSET} + 0.5],
];
buttons.forEach(([id, pane, top], i) => {
  const btn = document.createElement("div");
  btn.id = id;
  btn.textContent = id;
  btn.addEventListener("click", () => { panes[pane].scrollTop = top; bump(); });
  document.getElementById("btns")!.appendChild(btn);
});
const textD = document.createElement("div");
textD.id = "textD";
textD.textContent = "textD";
textD.addEventListener("click", () => {
  const labels = panes.D.querySelectorAll(".line");
  for (let i = 0; i < labels.length; i++) labels[i].textContent = "changed " + String(i + 1);
  bump();
});
document.getElementById("btns")!.appendChild(textD);
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) { console.error(build.stderr); process.exit(1); }

function diff(a: Image, b: Image): number {
  if (a.w !== b.w || a.h !== b.h) return Number.MAX_SAFE_INTEGER;
  let differing = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    const d = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
      Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
    );
    if (d > 1) differing++;
  }
  return differing;
}

function near(img: Image, x: number, y: number, rgb: number[], tol: number): boolean {
  const i = (y * img.w + x) * 4;
  return Math.abs(img.rgba[i] - rgb[0]) <= tol && Math.abs(img.rgba[i + 1] - rgb[1]) <= tol &&
    Math.abs(img.rgba[i + 2] - rgb[2]) <= tol && img.rgba[i + 3] > 200;
}

/** The steps that click each button in turn, and the frame each click lands on. */
function sequence(ids: string[]): string {
  let out = "";
  for (let i = 0; i < ids.length; i++) {
    out += `${i === 0 ? "" : " | "}frame ${30 + i * 30} | click #${ids[i]}`;
  }
  return `${out} | frame ${30 + ids.length * 30}`;
}

/** A run that clicks `ids` in turn and stops on the first paint after the last click. */
function run(ids: string[], png: string, extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: {
      ...process.env,
      NATIVE_COMPOSITOR_LIVE: "1",
      NATIVE_FRAME_TIMES: "1",
      NATIVE_STEPS: `${sequence(ids)} | snapshotcomposited ${png}`,
      ...extra,
    },
  });
  if (r.status !== 0) {
    ok(`the ${ids.join(",")} run succeeds`, false, r.stderr.trim().split("\n").pop() ?? "");
    return "";
  }
  return String(r.stderr);
}

/** The boxes the last painting frame walked, and the boxes it appended from the one the host
 *  holds. The frames after it draw nothing until the page changes again. */
function frameCounts(err: string): [number, number] {
  const lines = err.split("\n").filter((l) => l.includes("native: frame") && !/ paint=0 /.test(l));
  const last = lines[lines.length - 1] ?? "";
  return [Number(/painted=(\d+)/.exec(last)?.[1] ?? "-1"), Number(/ replayed=(\d+)/.exec(last)?.[1] ?? "-1")];
}

/** Runs one scenario with and without retained ranges and answers the counts of the first. */
function scenario(name: string, ids: string[], extra: Record<string, string> = {}): [number, number] | null {
  const png = join(dir, `${name}.png`);
  const plainPng = join(dir, `${name}-plain.png`);
  const err = run(ids, png, extra);
  const plainErr = run(ids, plainPng, { ...extra, NATIVE_RETAIN: "0" });
  if (err === "" || plainErr === "") return null;
  ok(`${name}: the picture is the one without retained ranges`,
    diff(decodePng(png), decodePng(plainPng)) === 0,
    `${diff(decodePng(png), decodePng(plainPng))} pixels differ`);
  return frameCounts(err);
}

/** Each picture is the first paint after the click, in a run that paints every frame whole. */
const whole = { NATIVE_DAMAGE: "0" };
const intA = scenario("intA", ["s1"], whole);
const fracA = scenario("fracA", ["fracA"], whole);
scenario("sticky", ["scrollC"], whole);
const fixedBg = scenario("fixedbg", ["scrollB"], whole);
const multi = scenario("multi", ["s1", "s2", "s3", "s1b"], whole);
const replayChild = scenario("replaychild", ["textD", "scrollD"], whole);
const halfPixel = scenario("halfpixel", ["scrollE"], whole);

if (intA !== null && fracA !== null) {
  // An offset of whole pixels replays the rows; a quarter of a pixel walks them.
  ok("an integer scroll replays the rows", intA[1] >= 200 && intA[0] < 120,
    `painted=${intA[0]} replayed=${intA[1]}`);
  ok("a fractional scroll walks the rows", fracA[0] > 200 && fracA[1] <= intA[1] - 40,
    `painted=${fracA[0]} replayed=${fracA[1]}`);
}
if (fixedBg !== null) {
  // The rows paint a layer placed against the viewport: a translate would carry it along, so the
  // record is unsafe to move and the rows are walked.
  ok("a fixed background keeps its rows from replaying", fixedBg[0] > 200,
    `painted=${fixedBg[0]} replayed=${fixedBg[1]}`);
}
if (multi !== null) {
  // Four scrolls, the last of them back to the first offset: every row replays each time.
  ok("a scroll that comes back replays the rows", multi[0] < 120 && multi[1] >= 200,
    `painted=${multi[0]} replayed=${multi[1]}`);
}
if (replayChild !== null) {
  // The row repaints and appends its child's recorded range, whose fixed layer it never painted:
  // the row has to hear that the range cannot move, or a later scroll carries the layer with it.
  ok("a replayed child's fixed layer keeps the row from replaying", replayChild[0] > 200,
    `painted=${replayChild[0]} replayed=${replayChild[1]}`);
}
if (halfPixel !== null) {
  // Half a CSS pixel is a whole device pixel at 2x, but an image's rect snaps in the page's space
  // outside a transform and in device space inside one, so only a whole pixel of both replays.
  ok("half a CSS pixel walks the rows", halfPixel[0] > 200 && halfPixel[1] <= intA![1] - 40,
    `painted=${halfPixel[0]} replayed=${halfPixel[1]}`);
}

// The panes really scrolled: the rows the offset shows are on screen, cut where the offset stops
// the scrollport in the middle of one.
const img = decodePng(join(dir, "intA.png"));
const scale = img.w / VIEW_W;
for (const row of [30, 33, 35]) {
  const top = row * ROW_H - OFFSET;
  ok(`row ${row}: the thumbnail paints at the new offset`,
    top >= 0 && top + ROW_H <= PANE_H &&
    near(img, Math.round(22 * scale), Math.round((20 + top + 30) * scale), THUMB, 12));
}

// The same with damage on: a damaged frame records nothing a later frame appends, so the rows are
// walked there and the pixels are the ones without retained ranges.
for (const [name, ids] of [["intA", ["s1"]], ["fixedbg", ["scrollB"]], ["sticky", ["scrollC"]]] as Array<[string, string[]]>) {
  const png = join(dir, `${name}-damaged.png`);
  const plainPng = join(dir, `${name}-damaged-plain.png`);
  if (run(ids, png, {}) === "" || run(ids, plainPng, { NATIVE_RETAIN: "0" }) === "") continue;
  ok(`${name}: the damaged frame is the picture without retained ranges`,
    diff(decodePng(png), decodePng(plainPng)) === 0,
    `${diff(decodePng(png), decodePng(plainPng))} pixels differ`);
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
