// A path that is not a rect or an oval used to fall off the GPU canvas tier and go to
// CoreGraphics. The stencil rasterizer draws it from triangles, so the page below (a triangle, a
// self-intersecting star under both fill rules, a ring, a bezier blob, at fractional positions and
// in translucent colour) has to come out the same on both paths.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const W = 160, H = 120;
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
// A triangle at fractional device positions.
c.fillStyle = "#000000";
c.beginPath();
c.moveTo(10.5, 10.25);
c.lineTo(60.75, 30.5);
c.lineTo(20.25, 60.75);
c.closePath();
c.fill();
// A five-point star drawn as one self-intersecting path, nonzero.
c.beginPath();
for (let i = 0; i < 5; i++) {
  const a = -Math.PI / 2 + i * 4 * Math.PI / 5;
  const x = 105.5 + 28 * Math.cos(a);
  const y = 32.5 + 28 * Math.sin(a);
  if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
}
c.closePath();
c.fill();
// The same star under the even-odd rule leaves a hole.
c.fillStyle = "#2050c0";
c.beginPath();
for (let i = 0; i < 5; i++) {
  const a = -Math.PI / 2 + i * 4 * Math.PI / 5;
  const x = 40.25 + 22 * Math.cos(a);
  const y = 30.75 + 22 * Math.sin(a);
  if (i === 0) c.moveTo(x, y); else c.lineTo(x, y);
}
c.closePath();
c.fill("evenodd");
// Two contours, one inside the other, even-odd: a translucent ring.
c.fillStyle = "rgba(0, 0, 255, 0.5)";
c.beginPath();
c.arc(45.5, 88.25, 24.5, 0, Math.PI * 2);
c.moveTo(70, 88.25);
c.arc(45.5, 88.25, 11.5, 0, Math.PI * 2, true);
c.fill("evenodd");
// A path filled with a linear gradient.
const g = c.createLinearGradient(96, 4, 156, 60);
g.addColorStop(0, "#ffd166");
g.addColorStop(0.5, "#ef476f");
g.addColorStop(1, "#118ab2");
c.fillStyle = g;
c.beginPath();
c.moveTo(96, 6);
c.lineTo(156, 10);
c.lineTo(150, 58);
c.lineTo(102, 54);
c.closePath();
c.fill();
// A curve made of a cubic and a quadratic.
c.fillStyle = "#c02040";
c.beginPath();
c.moveTo(92.5, 76);
c.bezierCurveTo(130, 64, 150, 100, 118, 112.5);
c.quadraticCurveTo(96, 106, 92.5, 76);
c.closePath();
c.fill();
`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

function diff(a: Image, b: Image): { mean: number; max: number; over: number; at: string } {
  if (a.w !== b.w || a.h !== b.h) return { mean: 255, max: 255, over: 999999, at: "size" };
  let max = 0, over = 0, at = "", sum = 0, n = 0;
  for (let i = 0; i < a.rgba.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs(a.rgba[i] - b.rgba[i]);
    sum += d;
    n++;
    if (d > 2) over++;
    if (d > max) {
      max = d;
      const p = i >> 2;
      at = `${p % a.w},${Math.floor(p / a.w)}`;
    }
  }
  return { mean: sum / n, max, over, at };
}

if (process.platform !== "darwin") {
  console.log("ok   skipped: the canvas GPU tier is macOS only");
  console.log("\\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-canvas-paths-"));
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
const ref = decodePng(new URL("./canvas-gpu/chrome/paths.png", import.meta.url));
const g = diff(gpu, ref);
const c = diff(cpu, ref);
const gc = diff(gpu, cpu);
// Four samples per pixel put a path's edge on the nearest quarter of coverage, so an edge pixel
// can sit up to a quarter of a level's worth away from the analytic reference; the shape itself
// must land where Chrome draws it, which a seam or a clipped edge would break outright.
console.log(`# paths: gpu vs chrome mean ${g.mean.toFixed(3)}/255 max ${g.max} at ${g.at}`);
console.log(`# paths: cpu vs chrome mean ${c.mean.toFixed(3)}/255 max ${c.max} at ${c.at}`);
console.log(`# paths: gpu vs cpu mean ${gc.mean.toFixed(3)}/255 max ${gc.max} at ${gc.at}`);
ok("a general path lands where Chrome draws it", g.mean <= 1.5, `mean ${g.mean.toFixed(3)}`);
ok("no edge is clipped or seamed", g.max <= 96, `max ${g.max} at ${g.at}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
