// Rows absolutely positioned inside an `overflow-y: auto` pane are painted outside the pane's
// scroll transform, and the compositor moves them with it. A scroll of the pane has to show the
// rows the new offset exposes, and the picture has to be the one a full paint draws at that offset.
// That holds only while every command in the pane's list moves with its content: a sticky bar, a
// layer held against the viewport, a clip inside the pane or a box painted before the pane's list
// existed all stay where the paint left them, so the pane paints the scrollport instead. A box
// painted before the list existed and below the pane's first screen is culled before any of that
// runs, and the pane has to hear about it all the same: what was skipped is what the list misses.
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
const ROWS = 30;
const PANE_H = 400;
const VIEW_W = 1400;
const THUMB = [203, 213, 225]; // #cbd5e1
const NEGZ = [124, 58, 237]; // #7c3aed
const dir = mkdtempSync(join(tmpdir(), "native-scroll-auto-positioned-"));

/** A pane, where it sits, and where a scroll of it stops. */
const PANES: Array<[string, number, number]> = [
  ["A", 10, 1160],
  ["B", 240, 1180],
  ["C", 470, 1160],
  ["D", 700, 200],
  ["E", 930, 40],
  ["F", 1160, 500],
];

const paneRules = PANES.map(([id, left]) =>
  `#pane${id} { position: absolute; left: ${left}px; top: 20px; width: 220px; height: ${PANE_H}px;` +
  ` overflow-y: auto; overflow-x: hidden; background: #ffffff; }`).join("\n");

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${VIEW_W}, height=${PANE_H + 40}, resizable=no">
<title>auto pane</title>
<style>
html, body { margin: 0; padding: 0; background: #ffffff; font: 12px/1.3 system-ui, sans-serif; }
${paneRules}
.col { position: relative; left: 0; top: 0; width: 220px; height: ${ROWS * ROW_H}px; }
.row { position: absolute; left: 0; width: 220px; height: ${ROW_H}px; box-sizing: border-box;
       display: flex; align-items: center; padding: 0 10px; border-bottom: 1px solid rgba(28,28,31,0.10);
       background: #ffffff; }
/* A bar the scroll holds at the scrollport's edge, placed by the offsets instead of the row. */
.stick { position: sticky; top: 0; margin-left: 8px; width: 40px; height: 18px; background: #1f9d55; }
/* A layer placed against the viewport: its pixels stay while the content scrolls. */
#paneC .row { background-image: linear-gradient(90deg, #ff3b30 0%, #ffe066 100%); background-attachment: fixed; }
/* A clip inside the pane: its rectangle moves with the content, the clip a paint pushes does not. */
#clipcol { position: relative; left: 0; top: 480px; width: 220px; height: 120px; overflow: hidden; }
#cliprow { position: absolute; left: 0; width: 220px; height: ${ROW_H}px; box-sizing: border-box;
           display: flex; align-items: center; padding: 0 10px; font-weight: 600; }
/* A box the context paints before the pane's list exists: the negative z-index pass runs first. */
#negz { z-index: -1; position: absolute; left: 0; top: 100px; width: 220px; height: 40px; background: #7c3aed; }
/* The same box, below the pane's first screen: the paint culls it before the pane's list exists. */
#paneF { background: none; }
#paneF .row { background: none; }
#negzF { z-index: -1; position: absolute; left: 0; top: 620px; width: 220px; height: 60px; background: #7c3aed; }
.thumb { flex: 0 0 auto; width: 24px; height: 24px; border-radius: 6px; background: #cbd5e1; }
.line { margin-left: 8px; font-weight: 600; white-space: nowrap; }
.btns { position: fixed; right: 4px; top: 4px; z-index: 99; font: 10px monospace; }
/* A box outside every pane, for a repaint the scroll does not move anything for. */
#flash { position: absolute; left: 0; top: 0; width: 12px; height: 12px; background: #2a7cff; }
.btns div { width: 40px; height: 14px; margin-bottom: 2px; padding: 0 2px; }
</style>
</head><body>
<div id="paneA"><div class="col" id="colA"></div></div>
<div id="paneB"><div class="col" id="colB"></div></div>
<div id="paneC"><div class="col" id="colC"></div></div>
<div id="paneD"><div id="clipcol"></div></div>
<div id="paneE"></div>
<div id="paneF"><div class="col" id="colF"></div></div>
<div id="flash"></div>
<div class="btns" id="btns"></div>
<script type="module" src="app.ts"></script>
</body></html>`);

writeFileSync(join(dir, "app.ts"), `const panes: Record<string, HTMLElement> = {
  A: document.getElementById("paneA")!,
  B: document.getElementById("paneB")!,
  C: document.getElementById("paneC")!,
  D: document.getElementById("paneD")!,
  E: document.getElementById("paneE")!,
  F: document.getElementById("paneF")!,
};
function rowsInto(col: HTMLElement, withStick: boolean, withLine: boolean): void {
  for (let i = 0; i < ${ROWS}; i++) {
    const row = document.createElement("div");
    row.className = "row";
    row.style.top = String(i * ${ROW_H}) + "px";
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    row.appendChild(thumb);
    if (withLine) {
      const line = document.createElement("div");
      line.className = "line";
      line.textContent = "Row " + String(i + 1);
      row.appendChild(line);
    }
    if (withStick) {
      const stick = document.createElement("div");
      stick.className = "stick";
      row.appendChild(stick);
    }
    col.appendChild(row);
  }
}
rowsInto(document.getElementById("colA")!, false, true);
rowsInto(document.getElementById("colB")!, true, true);
rowsInto(document.getElementById("colC")!, false, true);
// The pane whose content is a short clipped stage: its rows are absolute inside it.
const clipcol = document.getElementById("clipcol")!;
for (let i = 0; i < 4; i++) {
  const row = document.createElement("div");
  row.id = i === 0 ? "cliprow" : "";
  row.className = "cliprow";
  row.style.top = String(i * ${ROW_H}) + "px";
  row.textContent = "Clipped " + String(i + 1);
  clipcol.appendChild(row);
}
// The pane with a box its context paints before the pane's own content.
const paneE = panes.E;
for (let i = 0; i < ${ROWS}; i++) {
  const row = document.createElement("div");
  row.style.cssText = "height:${ROW_H}px;border-bottom:1px solid rgba(28,28,31,0.10);box-sizing:border-box;";
  row.textContent = "Row " + String(i + 1);
  paneE.appendChild(row);
}
const negz = document.createElement("div");
negz.id = "negz";
paneE.appendChild(negz);
// The pane whose negative z-index box sits below its first screen: the paint culls the box before
// the pane records the list the scroll would composite.
const colF = document.getElementById("colF")!;
for (let i = 0; i < ${ROWS}; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.style.top = String(i * ${ROW_H}) + "px";
  const line = document.createElement("div");
  line.className = "line";
  line.textContent = "Row " + String(i + 1);
  row.appendChild(line);
  colF.appendChild(row);
}
const negzF = document.createElement("div");
negzF.id = "negzF";
colF.appendChild(negzF);
const stops: Record<string, number> = { ${PANES.map(([id, , offset]) => `${id}: ${offset}`).join(", ")} };
for (const id of ["A", "B", "C", "D", "E", "F"]) {
  const btn = document.createElement("div");
  btn.id = id.toLowerCase();
  btn.textContent = id.toLowerCase();
  btn.addEventListener("click", () => { panes[id].scrollTop = stops[id]; });
  document.getElementById("btns")!.appendChild(btn);
}
const flash = document.getElementById("flash")!;
let flashes = 0;
const repaint = document.createElement("div");
repaint.id = "repaint";
repaint.textContent = "repaint";
repaint.addEventListener("click", () => {
  flashes++;
  flash.style.background = flashes % 2 === 0 ? "#2a7cff" : "#ff3b30";
});
document.getElementById("btns")!.appendChild(repaint);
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

/** The frames the click and the scroll after it run as, as a run longer than it went. */
const steps = (buttons: string[]): string => {
  let out = "";
  for (let i = 0; i < buttons.length; i++) out += `${i === 0 ? "" : " | "}frame ${16 + i * 16} | click #${buttons[i]}`;
  return `${out} | frame ${16 + buttons.length * 16} | frame ${16 + buttons.length * 16}`;
};

/** The frame as the frames left it: the composited picture, without a paint of its own. */
function composited(buttons: string[], png: string, extra: Record<string, string> = {}): [string, string] {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: {
      ...process.env,
      NATIVE_STEPS: `${steps(buttons)} | paintstats | snapshotnow ${png}`,
      NATIVE_FRAME_TIMES: "1",
      ...extra,
    },
  });
  if (r.status !== 0) {
    ok(`the ${buttons.join(",")} run succeeds`, false, r.stderr.trim().split("\n").pop() ?? "");
    return ["", ""];
  }
  return [String(r.stderr), String(r.stdout)];
}

/** The same page painted whole at the same offset, which is the picture a scroll has to show. */
function forcedPaint(buttons: string[], png: string): boolean {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: {
      ...process.env,
      NATIVE_STEPS: steps(buttons),
      NATIVE_SNAPSHOT: png,
      NATIVE_RETAIN: "0",
      NATIVE_PAINT_CULL: "0",
    },
  });
  if (r.status !== 0) {
    ok(`the ${buttons.join(",")} full paint succeeds`, false, r.stderr.trim().split("\n").pop() ?? "");
    return false;
  }
  return true;
}

const paintedBy = (stderr: string): number[] =>
  stderr.split("\n").filter((l) => l.includes("native: frame")).map((l) => Number(/painted=(\d+)/.exec(l)?.[1] ?? "-1"));

for (const [id, left, offset] of PANES) {
  const button = id.toLowerCase();
  const png = join(dir, `${button}.png`);
  const referencePng = join(dir, `${button}-full.png`);
  const [stderr, stdout] = composited([button], png);
  if (stderr === "" || !forcedPaint([button], referencePng)) continue;
  const painted = paintedBy(stderr);
  const after = painted.slice(1).reduce((a, b) => a + b, 0);
  const compositedFrames = Number(/composited (\d+)/.exec(stdout)?.[1] ?? "-1");
  if (id === "A") {
    // Plain rows: the scroll moves the recorded list, and no frame paints a box.
    ok("A: the first paint records the whole list", painted[0] > ROWS * 2, `painted=${painted[0]}`);
    ok("A: the scroll composites instead of painting", compositedFrames >= 1 && after === 0,
      `composited=${compositedFrames} painted-after=${after}`);
  } else {
    ok(`${id}: the pane paints the scrollport instead of compositing`,
      compositedFrames === 0 && after > 0, `composited=${compositedFrames} painted-after=${after}`);
  }
  ok(`${id}: the scrolled picture is the one a full paint draws`,
    diff(decodePng(png), decodePng(referencePng)) === 0,
    `${diff(decodePng(png), decodePng(referencePng))} pixels differ`);
  // The offset really moved the pane: the rows it shows are on screen.
  const img = decodePng(png);
  const scale = img.w / VIEW_W;
  const row = Math.floor((offset + 20) / ROW_H);
  if (id === "A" || id === "B" || id === "C") {
    const top = row * ROW_H - offset;
    ok(`${id}: row ${row} shows at the new offset`,
      near(img, Math.round((left + 22) * scale), Math.round((20 + top + 30) * scale), THUMB, 12));
  }
  if (id === "B") {
    // The bar sticks at the scrollport's top edge over the row the offset stops in: a scroll that
    // moved the recorded pixels without it would carry it off the top with the row.
    const green = countIn(img, scale, left + 10, left + 210, 20, 20 + 40, (r, g, b) =>
      Math.abs(r - 31) < 16 && Math.abs(g - 157) < 16 && Math.abs(b - 85) < 16);
    ok("B: the sticky bar holds the scrollport's top edge", green > 100, `${green} green pixels`);
  }
  if (id === "C") {
    // The gradient runs red to yellow across the window, so a row shows a colour no plain row has.
    const warm = countIn(img, scale, left + 150, left + 210, 20 + 26, 20 + 54, (r, g, b) => r > 200 && b < 140);
    ok("C: the fixed layer paints over the row", warm > 1000, `${warm} warm pixels`);
  }
  if (id === "F") {
    // The box the paint culled is below the pane's first screen. A composited scroll moves the pixels
    // the list holds and nothing else, so the box has to be on screen once the offset reaches it.
    const purple = countIn(img, scale, left + 150, left + 210, 20 + 125, 20 + 195, (r, g, b) =>
      Math.abs(r - NEGZ[0]) <= 12 && Math.abs(g - NEGZ[1]) <= 12 && Math.abs(b - NEGZ[2]) <= 12);
    ok("F: the offscreen negative-z box shows at the new offset", purple > 500, `${purple} purple pixels`);
  }
}

/** Pixels in a CSS-pixel rectangle that `hit` accepts, at the snapshot's scale. */
function countIn(img: Image, scale: number, x0: number, x1: number, y0: number, y1: number,
    hit: (r: number, g: number, b: number) => boolean): number {
  let n = 0;
  for (let y = Math.round(y0 * scale); y < Math.round(y1 * scale); y++) {
    for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x++) {
      const i = (y * img.w + x) * 4;
      if (img.rgba[i + 3] > 200 && hit(img.rgba[i], img.rgba[i + 1], img.rgba[i + 2])) n++;
    }
  }
  return n;
}

// A repaint at the offset the page is already at appends each row's recorded range instead of
// walking it, so the row paints nothing and its fixed layer never reaches the counters: the pane
// has to hear from the replay that its list holds a layer a scroll cannot carry, or the scroll
// after the repaint composites that layer where the old offset left it.
const repaintPng = join(dir, "repaint.png");
const repaintFull = join(dir, "repaint-full.png");
// The second repaint is the one that appends the rows' ranges: the first still walks them, since
// their records were made in the paint before it.
const [repaintErr, repaintOut] = composited(["repaint", "repaint", "c"], repaintPng,
  { NATIVE_DAMAGE: "0", NATIVE_DAMAGE_STATS: "1" });
if (repaintErr !== "" && forcedPaint(["repaint", "repaint", "c"], repaintFull)) {
  ok("C: the scroll after a repaint is refused as an unsafe list",
    /native: scroll miss reason=not-full:unsafe/.test(repaintErr), "no unsafe miss");
  const afterRepaint = Number(/composited (\d+)/.exec(repaintOut)?.[1] ?? "-1");
  ok("C: the scroll after a repaint paints the scrollport", afterRepaint === 0, `composited=${afterRepaint}`);
  ok("C: the picture after a repaint is the one a full paint draws",
    diff(decodePng(repaintPng), decodePng(repaintFull)) === 0,
    `${diff(decodePng(repaintPng), decodePng(repaintFull))} pixels differ`);
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
