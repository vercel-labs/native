// A long list whose rows are shown through a clipped scrollport that the compositor moves: the
// rows below the first screenful must paint too. The list is scrolled two ways — the content
// wrapper translated with `transform: translateY(-N)` and the scrollport's `scrollTop` — and the
// picture is read from the display list as the frames left it (`snapshotnow`, no full paint), so a
// frame that composited from a list the paint culled comes out missing the rows it moved into
// view. Chrome paints every row at every offset; these are its colours.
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
const PANE_H = 600;
const VIEW_W = 800;
const THUMB = [203, 213, 225]; // #cbd5e1, the thumbnail's solid fill
const dir = mkdtempSync(join(tmpdir(), "native-paint-cull-scroll-"));

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>long list</title>
<style>
html, body { margin: 0; padding: 0; background: #ffffff; font: 13px/1.4 system-ui, sans-serif; }
/* overflow-y: scroll keeps the bar drawn, so a scroll composites from the recorded list instead
   of painting the scrollport again. */
#pane { position: relative; width: 520px; height: ${PANE_H}px; overflow-y: scroll; overflow-x: hidden; background: #ffffff; }
#col { position: absolute; left: 0; top: 0; width: 520px; height: 19200px; transform: translateY(0px); }
.row { position: absolute; left: 0; width: 520px; height: ${ROW_H}px; display: flex; align-items: center;
       box-sizing: border-box; padding: 0 12px; border-bottom: 1px solid rgba(28,28,31,0.09); }
.thumb { flex: 0 0 auto; width: 40px; height: 40px; border-radius: 8px; background: #cbd5e1; }
.text { margin-left: 12px; display: flex; flex-direction: column; }
.text b { font-size: 14px; font-weight: 600; line-height: 20px; }
.text span { margin-top: 2px; font-size: 12px; line-height: 16px; color: #6b6b72; }
.meta { margin-left: auto; width: 90px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #6b6b72; }
</style>
</head><body>
<div id="pane"><div id="col"></div></div>
<script type="module" src="app.ts"></script>
</body></html>`);

writeFileSync(join(dir, "app.ts"), `const col = document.getElementById("col")!;
const pane = document.getElementById("pane")!;
for (let i = 0; i < 300; i++) {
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
const defs: [string, string, () => void][] = [
  ["t0", "t0", () => { col.style.transform = "translateY(0px)"; pane.scrollTop = 0; }],
  ["t2k", "t2k", () => { col.style.transform = "translateY(-2000px)"; }],
  ["t10k", "t10k", () => { col.style.transform = "translateY(-10000px)"; }],
  ["s0", "s0", () => { col.style.transform = "translateY(0px)"; pane.scrollTop = 0; }],
  ["s2k", "s2k", () => { col.style.transform = "translateY(0px)"; pane.scrollTop = 2000; }],
  ["s10k", "s10k", () => { col.style.transform = "translateY(0px)"; pane.scrollTop = 10000; }],
];
defs.forEach(([id, label, fn], i) => {
  const btn = document.createElement("div");
  btn.id = id;
  btn.textContent = label;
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

// Chrome 158 at 2 device pixels per CSS pixel: each visible row shows its thumbnail fill, a title
// and a meta line at every offset, through both the transform and the scroll.
for (const [id, offset] of [["t0", 0], ["t2k", 2000], ["t10k", 10000],
                            ["s0", 0], ["s2k", 2000], ["s10k", 10000]] as [string, number][]) {
  const png = join(dir, `now-${id}.png`);
  const steps = `frame 16 | click #${id} | frame 32 | frame 32 | snapshotnow ${png}`;
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps, NATIVE_FRAME_TIMES: "1" } });
  if (r.status !== 0) { ok(`${id}: the run succeeds`, false, r.stderr.trim().split("\n").pop() ?? ""); continue; }
  const frames = String(r.stderr).split("\n").filter((l) => l.includes("native: frame"));
  const painted = frames.slice(-2).map((l) => Number(/painted=(\d+)/.exec(l)?.[1] ?? "-1"));
  ok(`${id}: the move composites without painting the page`,
    painted.length === 2 && painted.every((n) => n === 0), `painted=${painted.join(",")}`);
  const img = decodePng(png);
  const scale = img.w / VIEW_W;
  for (const row of samples(offset)) {
    const top = row * ROW_H - offset;
    const label = `${id} row ${row}`;
    ok(`${label}: the thumbnail paints`, near(img, Math.round(32 * scale), Math.round((top + 32) * scale), THUMB, 12));
    ok(`${label}: the title paints`, darkIn(img, scale, 64, 250, top + 10, top + 34) > 200);
    ok(`${label}: the meta paints`, darkIn(img, scale, 418, 508, top + 18, top + 46) > 20);
  }
}

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
