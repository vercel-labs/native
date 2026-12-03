// Frame-time harness for the GPU raster path: a page of 2,000 solid rects repaints every frame,
// and the harness reports median frame and paint times with NATIVE_GPU_RASTER off and on.
//
// One cell changes colour each frame. NATIVE_DAMAGE=0 makes every dirty frame a full paint, and
// the paint's commands are the chunk's content key, so the chunk holding all 2,000 fills is
// rebuilt every frame without recolouring 2,000 elements first.
//
// Not part of the test suite (it measures a machine, it does not assert pixels):
//   node tests/scratch.ts node tests/gpu-raster-frame-time.ts
// Timing belongs on the build Mac, normally macos-27-a.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin") {
  console.log("skipped: the GPU raster path is macOS only");
  process.exit(0);
}

const W = 1200, H = 800, COUNT = 2000, FRAMES = 60;

const cells: string[] = [];
for (let i = 0; i < COUNT; i++) {
  const x = (i % 50) * 24, y = Math.floor(i / 50) * 20;
  cells.push(`<div class="cell" style="left:${x}px;top:${y}px"></div>`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.cell { position: absolute; width: 20px; height: 15px; background: #204060; }
</style></head><body>
${cells.join("\n")}
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const cell = document.querySelector(".cell") as HTMLElement;
const tick = (ms: number): void => {
  cell.style.backgroundColor = "hsl(" + ((ms / 10) % 360) + " 65% 45%)";
  requestAnimationFrame(tick);
};
requestAnimationFrame(tick);
`;

// GPU_RASTER_DIR keeps the built app between runs, so tuning the measurement does not rebuild it.
const dir = process.env.GPU_RASTER_DIR ?? mkdtempSync(join(tmpdir(), "native-gpu-raster-perf-"));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
if (!existsSync(exe)) {
  const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (build.status !== 0 || !existsSync(exe)) {
    console.error(build.stderr ?? build.stdout);
    process.exit(1);
  }
} else {
  console.log("# reusing " + exe);
}

const steps = Array.from({ length: FRAMES + 5 }, (_, i) => `frame ${i * 16}`).join(" | ");

interface Sample {
  style: number; anim: number; layout: number; shape: number;
  paint: number; total: number; raster: number; painted: number;
}

function measure(gpu: boolean): Sample[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_FRAME_TIMES: "1",
    NATIVE_COMPOSITOR_STATS: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  const out: Sample[] = [];
  let raster = 0;
  for (const line of r.stderr.split("\n")) {
    const gpuStats = /gpu_raster: .*cpu_ms=([\d.]+) gpu_ms=([\d.]+)/.exec(line);
    if (gpuStats !== null) raster = Number(gpuStats[1]) + Number(gpuStats[2]);
    const stats = /rasterms=([\d.]+)/.exec(line);
    if (stats !== null) raster = Number(stats[1]);
    const m = /^native: frame \d+ .* style=([\d.]+) anim=([\d.]+) layout=([\d.]+)(?: shape=([\d.]+))? paint=([\d.]+) .* total=([\d.]+).* painted=(\d+)/.exec(line);
    if (m !== null) {
      out.push({ style: Number(m[1]), anim: Number(m[2]), layout: Number(m[3]),
                 shape: m[4] === undefined ? 0 : Number(m[4]), paint: Number(m[5]),
                 total: Number(m[6]), raster, painted: Number(m[7]) });
      raster = 0;
    }
  }
  return out;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  if (s.length === 0) return NaN;
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The median over the steady-state painting frames: the first few include the first paint and
 *  the JIT, and a step's second frame is idle (a repaint runs once per recolour). */
function steady(samples: Sample[], field: keyof Sample): number {
  const painting = samples.filter((s) => s.painted >= COUNT);
  return median((painting.length > 5 ? painting : samples).slice(5).map((s) => s[field]));
}

const REPS = 3;
const off: { [k in keyof Sample]: number[] } = { style: [], anim: [], layout: [], shape: [], paint: [], total: [], raster: [], painted: [] };
const on: { [k in keyof Sample]: number[] } = { style: [], anim: [], layout: [], shape: [], paint: [], total: [], raster: [], painted: [] };
for (let rep = 0; rep < REPS; rep++) {
  const offSamples = measure(false);
  const onSamples = measure(true);
  for (const field of ["style", "anim", "layout", "shape", "paint", "total", "raster"] as (keyof Sample)[]) {
    off[field].push(steady(offSamples, field));
    on[field].push(steady(onSamples, field));
  }
  console.log(`# rep ${rep + 1}: off frame=${steady(offSamples, "total").toFixed(2)} paint=${steady(offSamples, "paint").toFixed(2)} ms, ` +
              `on frame=${steady(onSamples, "total").toFixed(2)} paint=${steady(onSamples, "paint").toFixed(2)} ms, ` +
              `frames=${Math.min(offSamples.length, onSamples.length)}`);
}

const offTotal = median(off.total), onTotal = median(on.total);
const offPaint = median(off.paint), onPaint = median(on.paint);
const offRaster = median(off.raster), onRaster = median(on.raster);
const speedTotal = offTotal / onTotal;
const speedPaint = offPaint / onPaint;
const speedRaster = offRaster / onRaster;
console.log(`# ${COUNT} rects, ${W}x${H}, ${FRAMES} frames, median of ${REPS} runs`);
console.log(`# flag off: frame ${offTotal.toFixed(2)} ms (style ${median(off.style).toFixed(2)} anim ${median(off.anim).toFixed(2)} layout ${median(off.layout).toFixed(2)} paint ${offPaint.toFixed(2)}, raster batch ${offRaster.toFixed(2)} ms)`);
console.log(`# flag on:  frame ${onTotal.toFixed(2)} ms (style ${median(on.style).toFixed(2)} anim ${median(on.anim).toFixed(2)} layout ${median(on.layout).toFixed(2)} paint ${onPaint.toFixed(2)}, raster batch ${onRaster.toFixed(2)} ms)`);
console.log(`# GPU raster path: ${speedTotal.toFixed(2)}× ${speedTotal >= 1 ? "faster" : "slower"} per frame ` +
            `(${speedPaint.toFixed(2)}× on the paint stage, ${speedRaster.toFixed(2)}× on the raster batch)`);
