// Stage E canvases in the GPU rasterizer: a WebGL canvas without IOSurfaces must still be drawn
// (through its chunk's CoreGraphics raster, not skipped), and canvases drawn from their own
// textures must be registered with the host's texture-reuse waits so an animated canvas cannot
// overwrite a buffer an in-flight GPU frame still samples.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU rasterizer and its stats are macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const W = 240, H = 160;
// Canvas boxes in CSS px: a WebGL canvas and a 2D canvas, both animated every frame.
const CANVASES = [
  { name: "webgl", x: 20, y: 20, w: 100, h: 80 },
  { name: "canvas2d", x: 120, y: 20, w: 100, h: 80 },
];

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=${W}, height=${H}"><style>
body { margin: 0; background: #ffffff; }
canvas { position: absolute; width: 100px; height: 80px; }
#w { left: 20px; top: 20px; }
#c { left: 120px; top: 20px; }
</style></head><body>
<canvas id="w" width="100" height="80"></canvas>
<canvas id="c" width="100" height="80"></canvas>
<script>
const w = document.getElementById("w");
const gl = w.getContext("webgl2");
const c = document.getElementById("c");
const ctx = c.getContext("2d");
let n = 0;
function paint() {
  if (gl) {
    gl.clearColor(n % 2 === 0 ? 0.85 : 0.2, 0.25, 0.35, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }
  if (ctx) {
    ctx.fillStyle = n % 2 === 0 ? "#2050c0" : "#c05020";
    ctx.fillRect(0, 0, 100, 80);
  }
}
// One synchronous paint before the first composite, then one each frame: the canvas is never
// blank when the first display list records it, and it keeps changing while frames are in flight.
paint();
if (gl) {
  const px = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  console.log("probe gl=" + px.join(","));
} else {
  console.log("probe gl=null");
}
requestAnimationFrame(function frame() {
  n++;
  paint();
  requestAnimationFrame(frame);
});
</script>
</body></html>`;

function snapshot(exe: string, out: string, attributes: Record<string, string>): { image: Image; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: out,
    // Four frames: the canvases are animated, so they only have a picture after a present.
    NATIVE_STEPS: "frame | frame | frame | frame",
    ...attributes,
  } });
  if (r.status !== 0 || !existsSync(out)) {
    throw new Error(`the page did not render (${r.status})\n${r.stdout}\n${r.stderr.slice(-3000)}`);
  }
  // The page prints the WebGL frame it drew before its first composite. Without a context the
  // canvas comparisons below would pass on a blank canvas, so say so rather than pass silently.
  if (/^probe gl=null$/m.test(r.stdout)) throw new Error("the page has no WebGL2 context");
  return { image: decodePng(out), stderr: r.stderr };
}

interface Diff { max: number; mean: number; at: string; }

function diffRegion(a: Image, b: Image, x: number, y: number, w: number, h: number): Diff {
  let max = 0, sum = 0, count = 0, at = "";
  for (let py = y * 2; py < (y + h) * 2; py++) {
    for (let px = x * 2; px < (x + w) * 2; px++) {
      const o = (py * a.w + px) * 4;
      for (let ch = 0; ch < 4; ch++) {
        const d = Math.abs(a.rgba[o + ch] - b.rgba[o + ch]);
        sum += d; count++;
        if (d > max) { max = d; at = `${px / 2},${py / 2} ch${ch}`; }
      }
    }
  }
  return { max, mean: count > 0 ? sum / count : 255, at };
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

/** The colour at a CSS point of a 2x snapshot, as the four channels. */
function pixel(img: Image, x: number, y: number): number[] {
  const px = Math.round(x * 2), py = Math.round(y * 2);
  const o = (py * img.w + px) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
}

/** A canvas paints when its centre is not the white page behind it. */
function painted(img: Image, c: { x: number; y: number; w: number; h: number }): boolean {
  const p = pixel(img, c.x + c.w / 2, c.y + c.h / 2);
  return Math.min(p[0], p[1], p[2]) < 220 || p[3] < 250;
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-canvas-"));
writeFileSync(join(root, "index.html"), PAGE);
const exe = join(root, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", root, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, build.stderr.slice(-800));
if (build.status !== 0) process.exit(1);

// The flag-off path, with no IOSurfaces: both canvases draw from their bitmaps.
const cpu = snapshot(exe, join(root, "cpu.png"),
                     { NATIVE_GPU_RASTER: "0", NATIVE_GL_SURFACE: "0" });
// The GPU rasterizer with no IOSurfaces: a WebGL canvas has no texture, so the chunk must take
// its CoreGraphics raster instead of the canvas silently disappearing.
const noSurface = snapshot(exe, join(root, "nosurface.png"),
                           { NATIVE_GPU_RASTER: "1", NATIVE_GL_SURFACE: "0",
                             NATIVE_GPU_RASTER_STATS: "1" });
// With IOSurfaces, both canvases are drawn from their own textures by the scene.
const surface = snapshot(exe, join(root, "surface.png"),
                         { NATIVE_GPU_RASTER: "1", NATIVE_GL_SURFACE: "1",
                           NATIVE_GPU_RASTER_STATS: "1" });

for (const c of CANVASES) {
  ok(`${c.name}: the flag-off path paints the canvas`, painted(cpu.image, c),
     `centre ${pixel(cpu.image, c.x + c.w / 2, c.y + c.h / 2).join(",")}`);
}
for (const c of CANVASES) {
  ok(`${c.name}: the canvas is painted with the GPU flag on and no IOSurfaces`,
     painted(noSurface.image, c),
     `centre ${pixel(noSurface.image, c.x + c.w / 2, c.y + c.h / 2).join(",")}`);
}
for (const c of CANVASES) {
  const d = diffRegion(cpu.image, noSurface.image, c.x, c.y, c.w, c.h);
  ok(`${c.name}: the canvas is drawn with the GPU flag on and no IOSurfaces`,
     d.max <= 2 && d.mean <= 0.2, `max ${d.max} at ${d.at}, mean ${d.mean.toFixed(3)}`);
}
for (const c of CANVASES) {
  ok(`${c.name}: the IOSurface-backed canvas is painted`, painted(surface.image, c),
     `centre ${pixel(surface.image, c.x + c.w / 2, c.y + c.h / 2).join(",")}`);
}
for (const c of CANVASES) {
  const d = diffRegion(cpu.image, surface.image, c.x, c.y, c.w, c.h);
  ok(`${c.name}: the IOSurface-backed canvas matches the flag-off path`,
     d.max <= 8 && d.mean <= 0.5, `max ${d.max} at ${d.at}, mean ${d.mean.toFixed(3)}`);
}

// A canvas sampled by the scene is registered as a tracked texture read, which is what lets the
// host wait before overwriting it. Two canvases make the scene track at least two draws a frame.
let tracked = 0, frames = 0;
for (const m of surface.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+) tracked=(\d+)/g)) {
  frames++;
  tracked = Math.max(tracked, Number(m[4]));
}
ok("the GPU rasterizer drew the canvases", frames > 0 && /gpu_raster:/.test(surface.stderr),
   surface.stderr.slice(-600));
ok("both canvas textures are registered with the texture-reuse waits", tracked >= 2,
   `tracked ${tracked} across ${frames} frame(s)`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
