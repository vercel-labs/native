// Frame-time harness for the box-shadow primitive: a page of 800 blurred box shadows repaints
// every frame, and the harness reports median frame and paint times with NATIVE_GPU_RASTER off
// and on.
//
// One cell changes colour each frame. NATIVE_DAMAGE=0 makes every dirty frame a full paint, so the
// chunk holding the fills and their shadows is rebuilt every frame without recolouring 800
// elements first. Every command on the page is a solid fill or a CMD_SHADOW, so the GPU path
// lowers the whole page and the CoreGraphics path rasters it as one chunk.
//
// Not part of the test suite (it measures a machine, it does not assert pixels):
//   node tests/scratch.ts node tests/gpu-raster-frame-time-shadows.ts
// Timing belongs on the build Mac, normally macos-27-a.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin") {
  console.log("skipped: the GPU raster path is macOS only");
  process.exit(0);
}

const W = 1200, H = 800, COUNT = 800, FRAMES = 60;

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
.cell { position: absolute; width: 20px; height: 15px; background: #dbe4ee;
        box-shadow: 0 4px 12px rgba(15,23,42,0.5); }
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

// SHADOW_PERF_PAGE_DIR keeps the page in a fixed directory, for a windowed run on the 'mac'
// desktop; SHADOW_PERF_PAGE_ONLY writes and builds it, prints the paths, and stops.
const pageDir = process.env.SHADOW_PERF_PAGE_DIR;
const dir = pageDir !== undefined && pageDir !== ""
  ? (mkdirSync(pageDir, { recursive: true }), pageDir)
  : mkdtempSync(join(tmpdir(), "native-gpu-raster-shadow-perf-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0 || !existsSync(exe)) {
  console.error(build.stderr);
  process.exit(1);
}

if (process.env.SHADOW_PERF_PAGE_ONLY !== undefined && process.env.SHADOW_PERF_PAGE_ONLY !== "0") {
  console.log(`# page ${dir}`);
  console.log(`# exe ${exe}`);
  process.exit(0);
}

const steps = Array.from({ length: FRAMES + 5 }, (_, i) => `frame ${i * 16}`).join(" | ");

interface Sample { paint: number; total: number; raster: number; painted: number; fallbacks: number }

function measure(gpu: boolean): Sample[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_FRAME_TIMES: "1",
    NATIVE_DAMAGE: "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_GPU_TIMING: "1",
  } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  const out: Sample[] = [];
  let raster = 0, fallbacks = 0;
  for (const line of r.stderr.split("\n")) {
    const stats = /cpu_ms=([\d.]+)/.exec(line);
    if (stats !== null && line.includes("gpu_raster:")) {
      raster = Number(stats[1]);
      const fb = /fallbacks=(\d+)/.exec(line);
      if (fb !== null) fallbacks = Number(fb[1]);
    }
    const m = /^native: frame \d+ .* paint=([\d.]+) .* total=([\d.]+).* painted=(\d+)/.exec(line);
    if (m !== null) {
      out.push({ paint: Number(m[1]), total: Number(m[2]), raster, painted: Number(m[3]), fallbacks });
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
const off: { [k in keyof Sample]: number[] } = { paint: [], total: [], raster: [], painted: [], fallbacks: [] };
const on: { [k in keyof Sample]: number[] } = { paint: [], total: [], raster: [], painted: [], fallbacks: [] };
for (let rep = 0; rep < REPS; rep++) {
  const offSamples = measure(false);
  const onSamples = measure(true);
  for (const field of ["paint", "total", "raster", "fallbacks"] as (keyof Sample)[]) {
    off[field].push(steady(offSamples, field));
    on[field].push(steady(onSamples, field));
  }
  console.log(`# rep ${rep + 1}: off frame=${steady(offSamples, "total").toFixed(2)} paint=${steady(offSamples, "paint").toFixed(2)} ms, ` +
              `on frame=${steady(onSamples, "total").toFixed(2)} paint=${steady(onSamples, "paint").toFixed(2)} ms, ` +
              `frames=${Math.min(offSamples.length, onSamples.length)}`);
}

const offTotal = median(off.total), onTotal = median(on.total);
const offPaint = median(off.paint), onPaint = median(on.paint);
const speedTotal = offTotal / onTotal;
const speedPaint = offPaint / onPaint;
console.log(`# ${COUNT} blurred shadows, ${W}x${H}, ${FRAMES} frames, median of ${REPS} runs`);
console.log(`# flag off: frame ${offTotal.toFixed(2)} ms (paint ${offPaint.toFixed(2)} ms)`);
console.log(`# flag on:  frame ${onTotal.toFixed(2)} ms (paint ${onPaint.toFixed(2)} ms)`);
console.log(`# GPU raster path: ${speedTotal.toFixed(2)}× ${speedTotal >= 1 ? "faster" : "slower"} per frame ` +
            `(${speedPaint.toFixed(2)}× on the paint stage)`);
console.log(`# flag-on fallback spans per frame: ${median(on.fallbacks)}`);
