// A rect thinner than one device pixel has to be drawn at the fraction of the pixel it covers:
// both of its edges can fall inside the same pixel, so a coverage that follows only the nearest
// edge makes it nearly opaque. The page draws such rects (0.25 px and 0.5 px across, on each
// axis) and the test requires the GPU frame to match the CoreGraphics frame. A second page draws
// the same turned slivers near the far corner of an 8192x8192 canvas, where the shader meets them
// in device coordinates around 8000: the coverage has to survive that too.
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

function snapshotAt(where: string, binary: string, name: string, gpu: boolean): Image {
  const out = join(where, `${name}.png`);
  const r = spawnSync(binary, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_GPU_CANVAS: gpu ? "1" : "0", NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0", NATIVE_SNAPSHOT_COMPOSITED: out,
  } });
  if (r.status !== 0 || !existsSync(out)) throw new Error(`render failed (${name})\n${r.stderr.slice(-2000)}`);
  return decodePng(out);
}
const snapshot = (name: string, gpu: boolean): Image => snapshotAt(dir, exe, name, gpu);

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

// The same slivers near the far corner of an 8192x8192 canvas: the transformed branch sees them in
// device coordinates around 8000, where a float's step is a thousandth of a pixel and the cross
// products that sum to a thin rect's area are millions of times larger than the area.
const FAR = 8192; // the canvas bitmap, in device px
const FAR_CSS = FAR / 2; // its size in CSS px, so the page draws it one device pixel to one
const FAR_AT = 4000; // the slivers' centre, CSS px: device 8000
const FAR_SHOW = FAR_AT - 40; // the window's top-left inside the canvas, CSS px
const FAR_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #ffffff; }
canvas { position: absolute; left: ${-FAR_SHOW}px; top: ${-FAR_SHOW}px; width: ${FAR_CSS}px; height: ${FAR_CSS}px; }
</style>
</head><body><canvas id="c" width="${FAR}" height="${FAR}"></canvas>
<script src="app.ts"></script></body></html>`;

const FAR_SCRIPT = `
const c = (document.getElementById("c") as HTMLCanvasElement).getContext("2d")!;
c.setTransform(2, 0, 0, 2, 0, 0);
c.fillStyle = "#ffffff";
c.fillRect(${FAR_SHOW}, ${FAR_SHOW}, ${W}, ${H});
c.fillStyle = "#000000";
// The turned slivers of the first page, moved to the canvas's far corner.
for (const [i, deg] of [15, 45, 90].entries()) {
  const a = (deg * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
  const tx = ${FAR_AT - 11.4} + i * 11.4, ty = ${FAR_AT} + 0.4;
  c.setTransform(2 * cos, 2 * sin, -2 * sin, 2 * cos, 2 * tx, 2 * ty);
  for (const [y, h] of [[-9.7, 0.25], [-2.9, 0.5], [4.1, 0.25], [11.3, 0.5]] as [number, number][]) {
    c.fillRect(-8, y, 16, h);
  }
}
c.setTransform(2, 0, 0, 2, 0, 0);
`;

const farDir = mkdtempSync(join(tmpdir(), "native-canvas-thin-rects-far-"));
writeFileSync(join(farDir, "index.html"), FAR_PAGE);
writeFileSync(join(farDir, "app.ts"), FAR_SCRIPT);
const farExe = join(farDir, "app");
const farBuild = spawnSync("node", ["compiler/cli.ts", "build", farDir, "-o", farExe], { encoding: "utf8" });
ok("the far-corner page builds", farBuild.status === 0, farBuild.stderr.slice(-600));
if (farBuild.status === 0) {
  const farGpu = snapshotAt(farDir, farExe, "gpu", true);
  const farCpu = snapshotAt(farDir, farExe, "cpu", false);
  const fd = diff(farGpu, farCpu);
  console.log(`# thin rects at 8000,8000: gpu vs cpu max ${fd.max}/255, ${fd.over} channels over 2 at ${fd.at}`);
  ok("a thin rect near a large canvas's far corner keeps its coverage", fd.max <= 2,
     `max ${fd.max} at ${fd.at}, ${fd.over} channels over 2`);
  let farInk = 0;
  for (let y = 0; y < farGpu.h; y++) {
    for (let x = 0; x < farGpu.w; x++) {
      const i = (y * farGpu.w + x) * 4;
      if (farGpu.rgba[i] < 250) farInk++;
    }
  }
  ok("the far-corner slivers are drawn", farInk > 200, `${farInk} dark channels`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
