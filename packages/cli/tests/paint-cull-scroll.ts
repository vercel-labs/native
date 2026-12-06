// Two long lists whose rows are shown through a clipped scrollport that the compositor moves:
// the rows below the first screenful must paint too. One list translates its column with
// `transform: translateY(-N)`, the other sets the scrollport's `scrollTop`; one snapshot of the
// display list as the frames left it (`snapshotnow`, no full paint) shows both, so a frame that
// composited from a list the paint culled comes out missing the rows it moved into view. Chrome
// paints every row at every offset; these are its colours.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const ROW_H = 64;
const ROWS = 180;
const COL_H = ROWS * ROW_H;
const PANE_H = 600;
const VIEW_W = 1280;
const OFFSET = 10000;
const THUMB = [203, 213, 225]; // #cbd5e1, the thumbnail's solid fill
const dir = mkdtempSync(join(tmpdir(), "native-paint-cull-scroll-"));

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${VIEW_W}, height=${PANE_H + 20}, resizable=no">
<title>long list</title>
<style>
html, body { margin: 0; padding: 0; background: #ffffff; font: 13px/1.4 system-ui, sans-serif; }
/* overflow-y: scroll keeps the bar drawn, so a scroll composites from the recorded list instead
   of painting the scrollport again. */
#paneT, #paneS { position: absolute; top: 0; width: 520px; height: ${PANE_H}px; overflow-y: scroll; overflow-x: hidden; background: #ffffff; }
#paneT { left: 0; }
#paneS { left: 600px; }
#colT, #colS { position: absolute; left: 0; top: 0; width: 520px; height: ${COL_H}px; transform: translateY(0px); }
/* Two overflow clips with identical layout rects, one outside a scale and one inside it. */
#clipcase { position: absolute; left: 1050px; top: 0; width: 180px; height: 150px; overflow: hidden; background: #ffffff; transform: translateY(0px); }
#scale { position: absolute; left: 0; top: 0; width: 180px; height: 150px; transform: scale(0.5); transform-origin: 0 0; }
#innerclip { position: absolute; left: 0; top: 0; width: 180px; height: 150px; overflow: hidden; }
#spill { position: absolute; left: 140px; top: 20px; width: 120px; height: 80px; background: #ff0000; }
.row { position: absolute; left: 0; width: 520px; height: ${ROW_H}px; display: flex; align-items: center;
       box-sizing: border-box; padding: 0 12px; border-bottom: 1px solid rgba(28,28,31,0.09); }
.thumb { flex: 0 0 auto; width: 40px; height: 40px; border-radius: 8px; background: #cbd5e1; }
.text { margin-left: 12px; display: flex; flex-direction: column; }
.text b { font-size: 14px; font-weight: 600; line-height: 20px; }
.text span { margin-top: 2px; font-size: 12px; line-height: 16px; color: #6b6b72; }
.meta { margin-left: auto; width: 90px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #6b6b72; }
</style>
</head><body>
<div id="paneT"><div id="colT"></div></div>
<div id="paneS"><div id="colS"></div></div>
<div id="clipcase"><div id="scale"><div id="innerclip"><div id="spill"></div></div></div></div>
<script type="module" src="app.ts"></script>
</body></html>`);

writeFileSync(join(dir, "app.ts"), `const colT = document.getElementById("colT")!;
const colS = document.getElementById("colS")!;
const paneS = document.getElementById("paneS")!;
for (const col of [colT, colS]) {
  for (let i = 0; i < ${ROWS}; i++) {
    const row = document.createElement("div");
    row.className = "row";
    row.style.top = String(i * ${ROW_H}) + "px";
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    const text = document.createElement("div");
    text.className = "text";
    const b = document.createElement("b");
    b.textContent = "Row " + String(i + 1) + " title";
    const sp = document.createElement("span");
    sp.textContent = "second line of detail for this row";
    text.appendChild(b);
    text.appendChild(sp);
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = String(i + 1).padStart(3, " ") + " MB";
    row.appendChild(thumb);
    row.appendChild(text);
    row.appendChild(meta);
    col.appendChild(row);
  }
}
const buttons: [string, () => void][] = [
  ["t10k", () => { colT.style.transform = "translateY(-${OFFSET}px)"; }],
  ["s10k", () => { paneS.scrollTop = ${OFFSET}; }],
];
buttons.forEach(([id, fn], i) => {
  const btn = document.createElement("div");
  btn.id = id;
  btn.textContent = id;
  btn.style.cssText = "position:fixed;right:4px;z-index:99;font:10px monospace;padding:0 2px;margin:0;width:34px;height:16px;top:" + String(4 + i * 18) + "px;";
  btn.addEventListener("click", fn);
  document.body.appendChild(btn);
});
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) { console.error(build.stderr); process.exit(1); }

function near(img: ReturnType<typeof decodePng>, x: number, y: number, rgb: number[], tol: number): boolean {
  const i = (y * img.w + x) * 4;
  return Math.abs(img.rgba[i] - rgb[0]) <= tol && Math.abs(img.rgba[i + 1] - rgb[1]) <= tol &&
    Math.abs(img.rgba[i + 2] - rgb[2]) <= tol && img.rgba[i + 3] > 200;
}

/** Whether the pixel at a CSS point is the spill's red. */
function redAt(img: ReturnType<typeof decodePng>, scale: number, x: number, y: number): boolean {
  const i = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return img.rgba[i] > 240 && img.rgba[i + 1] < 20 && img.rgba[i + 2] < 20 && img.rgba[i + 3] > 200;
}

/** Dark pixels in a CSS-pixel rectangle: the text the row paints there. */
function darkIn(img: ReturnType<typeof decodePng>, scale: number, x0: number, x1: number, y0: number, y1: number): number {
  let n = 0;
  for (let y = Math.round(y0 * scale); y < Math.round(y1 * scale); y++) {
    for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x++) {
      const i = (y * img.w + x) * 4;
      const lum = 0.299 * img.rgba[i] + 0.587 * img.rgba[i + 1] + 0.114 * img.rgba[i + 2];
      if (img.rgba[i + 3] > 200 && lum < 150) n++;
    }
  }
  return n;
}

/** The rows a scrollport shows whole at an offset, sampled from the top, middle and bottom. */
function samples(offset: number): number[] {
  const first = Math.ceil(offset / ROW_H);
  const last = Math.floor((offset + PANE_H) / ROW_H) - 1;
  return [...new Set([first, first + 1, Math.floor((first + last) / 2), last])];
}

const png = join(dir, "now.png");
const steps = `frame 16 | click #t10k | click #s10k | frame 32 | frame 32 | snapshotnow ${png}`;
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps, NATIVE_FRAME_TIMES: "1" } });
if (r.status !== 0) {
  ok("the run succeeds", false, r.stderr.trim().split("\n").pop() ?? "");
} else {
  const frames = String(r.stderr).split("\n").filter((l) => l.includes("native: frame"));
  const painted = frames.slice(-2).map((l) => Number(/painted=(\d+)/.exec(l)?.[1] ?? "-1"));
  ok("the moves composite without painting the page",
    painted.length === 2 && painted.every((n) => n === 0), `painted=${painted.join(",")}`);
  const img = decodePng(png);
  const scale = img.w / VIEW_W;
  // Chrome 158 at 2 device pixels per CSS pixel: each visible row shows its thumbnail fill, a
  // title and a meta line at every offset, through both the transform and the scroll.
  for (const [id, x0] of [["t", 0], ["s", 600]] as [string, number][]) {
    for (const row of samples(OFFSET)) {
      const top = row * ROW_H - OFFSET;
      const label = `${id}10k row ${row}`;
      ok(`${label}: the thumbnail paints`, near(img, Math.round((x0 + 32) * scale), Math.round((top + 32) * scale), THUMB, 12));
      ok(`${label}: the title paints`, darkIn(img, scale, x0 + 64, x0 + 250, top + 10, top + 34) > 200);
      ok(`${label}: the meta paints`, darkIn(img, scale, x0 + 418, x0 + 508, top + 18, top + 46) > 20);
    }
  }
  // The inner clip is at 0..180 scaled by 0.5, so the spill's painted right edge is 1140; the
  // outer clip alone would show it to 1180.
  ok("a clip inside a transform is not deduplicated against the same rect outside it",
    redAt(img, scale, 1125, 30) && !redAt(img, scale, 1150, 30));
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
