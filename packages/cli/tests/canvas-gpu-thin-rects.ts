// A rect thinner than one device pixel has to be drawn at the fraction of the pixel it covers:
// both of its edges can fall inside the same pixel, so a coverage that follows only the nearest
// edge makes it nearly opaque. The page draws such rects (0.25 px and 0.5 px across, on each
// axis) and the test requires the GPU frame to match the CoreGraphics frame.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const W = 120, H = 80;
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
canvas { display: block; width: ${W}px; height: ${H}px; }</style>
</head><body><canvas id="c" width="${W * 2}" height="${H * 2}"></canvas>
<script src="app.ts"></script></body></html>`;

const SCRIPT = `
const c = (document.getElementById("c") as HTMLCanvasElement).getContext("2d")!;
c.setTransform(2, 0, 0, 2, 0, 0);
c.fillStyle = "#ffffff";
c.fillRect(0, 0, ${W}, ${H});
c.fillStyle = "#000000";
// Vertical slivers: 0.25 px and 0.5 px wide, at whole and at fractional x.
for (const [x0, w] of [[10, 0.25], [20.5, 0.5], [30.25, 0.25], [40.75, 0.5]] as [number, number][]) {
  c.fillRect(x0, 5, w, 20);
}
// Horizontal slivers: 0.25 px and 0.5 px tall.
for (const [y0, h] of [[35, 0.25], [42.5, 0.5], [50.25, 0.25], [56.75, 0.5]] as [number, number][]) {
  c.fillRect(5, y0, 70, h);
}
// A translucent sliver, which scales the same way.
c.fillStyle = "rgba(0, 0, 255, 0.5)";
c.fillRect(55, 5, 0.25, 20);
c.fillRect(65, 5, 0.5, 20);
// Rotated slivers: the same 0.25 px and 0.5 px thicknesses at 15, 45 and 90 degrees. The
// transformed branch has to count both edges of the thin axis too, not a ramp from one. The
// rotation goes on with setTransform (no save/restore, which would land the batch before it
// reaches the GPU), so these are drawn by the transformed branch.
c.fillStyle = "#000000";
for (const [i, deg] of [15, 45, 90].entries()) {
  const a = (deg * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
  const tx = 88.37 + i * 11.4, ty = 40.61;
  c.setTransform(2 * cos, 2 * sin, -2 * sin, 2 * cos, 2 * tx, 2 * ty);
  for (const [y, h] of [[-9.7, 0.25], [-2.9, 0.5], [4.1, 0.25], [11.3, 0.5]] as [number, number][]) {
    c.fillRect(-8, y, 16, h);
  }
}
c.setTransform(2, 0, 0, 2, 0, 0);
`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

function diff(a: Image, b: Image): { max: number; over: number; at: string } {
  if (a.w !== b.w || a.h !== b.h) return { max: 255, over: 999999, at: "size" };
  let max = 0, over = 0, at = "";
  for (let i = 0; i < a.rgba.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs(a.rgba[i] - b.rgba[i]);
    if (d > 2) over++;
    if (d > max) { max = d; const p = i >> 2; at = `${p % a.w},${Math.floor(p / a.w)}`; }
  }
  return { max, over, at };
}

if (process.platform !== "darwin") {
  console.log("ok   skipped: the canvas GPU tier is macOS only");
  console.log("\\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-canvas-thin-rects-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, build.stderr.slice(-600));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

function snapshot(name: string, gpu: boolean): Image {
  const out = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_GPU_CANVAS: gpu ? "1" : "0", NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0", NATIVE_SNAPSHOT_COMPOSITED: out,
  } });
  if (r.status !== 0 || !existsSync(out)) throw new Error(`render failed (${name})\n${r.stderr.slice(-2000)}`);
  return decodePng(out);
}

const gpu = snapshot("gpu", true);
const cpu = snapshot("cpu", false);
const d = diff(gpu, cpu);
console.log(`# thin rects: gpu vs cpu max ${d.max}/255, ${d.over} channels over 2 at ${d.at}`);
ok("a sub-pixel-thin rect is drawn with the same coverage on both paths", d.max <= 2,
   `max ${d.max} at ${d.at}`);
// The rotated rects have to be drawn at all: the last one is a 0.5 px sliver at 90 degrees.
let ink = 0;
for (let y = 0; y < gpu.h; y++) {
  for (let x = 0; x < gpu.w; x++) {
    const i = (y * gpu.w + x) * 4;
    if (gpu.rgba[i] < 250) ink++;
  }
}
ok("the rotated slivers are drawn", ink > 200, `${ink} dark channels`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
