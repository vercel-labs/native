// Frame-time harness for the GPU raster path: a page of 2,000 solid rects repaints every frame,
// and the harness reports median frame and paint times with NATIVE_GPU_RASTER off and on.
//
// One cell changes colour each frame. NATIVE_DAMAGE=0 makes every dirty frame a full paint, and
// the paint's commands are the chunk's content key, so the chunk holding all 2,000 fills is
// rebuilt every frame without recolouring 2,000 elements first.
//
// Not part of the test suite (it measures a machine, it does not assert pixels):
//   node tests/scratch.ts node scripts/gpu-raster-frame-time.ts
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

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const at = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[at];
}

/** Deterministic PRNG so two reports of the same samples agree. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A 95% bootstrap confidence interval for the median. */
function medianCI(xs: number[], seed: number, iters = 2000): [number, number] {
  if (xs.length === 0) return [NaN, NaN];
  const r = rng(seed);
  const meds: number[] = [];
  for (let i = 0; i < iters; i++) {
    const draw: number[] = new Array(xs.length);
    for (let j = 0; j < xs.length; j++) draw[j] = xs[Math.floor(r() * xs.length)];
    meds.push(median(draw));
  }
  meds.sort((a, b) => a - b);
  return [percentile(meds, 0.025), percentile(meds, 0.975)];
}

/** A 95% bootstrap confidence interval for median(a) / median(b). */
function ratioCI(a: number[], b: number[], seed: number, iters = 2000): [number, number] {
  if (a.length === 0 || b.length === 0) return [NaN, NaN];
  const r = rng(seed);
  const ratios: number[] = [];
  for (let i = 0; i < iters; i++) {
    const da: number[] = new Array(a.length);
    const db: number[] = new Array(b.length);
    for (let j = 0; j < a.length; j++) da[j] = a[Math.floor(r() * a.length)];
    for (let j = 0; j < b.length; j++) db[j] = b[Math.floor(r() * b.length)];
    ratios.push(median(da) / median(db));
  }
  ratios.sort((x, y) => x - y);
  return [percentile(ratios, 0.025), percentile(ratios, 0.975)];
}

function fmtCI(centre: number, ci: [number, number], unit = ""): string {
  return `${centre.toFixed(2)}${unit} [${ci[0].toFixed(2)}, ${ci[1].toFixed(2)}]`;
}

function fmtRatio(centre: number, ci: [number, number]): string {
  return `${centre.toFixed(2)}× [${ci[0].toFixed(2)}, ${ci[1].toFixed(2)}]`;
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
// Every steady-state painting frame, for the bootstrap intervals.
const offRaw: { [k in keyof Sample]: number[] } = { style: [], anim: [], layout: [], shape: [], paint: [], total: [], raster: [], painted: [] };
const onRaw: { [k in keyof Sample]: number[] } = { style: [], anim: [], layout: [], shape: [], paint: [], total: [], raster: [], painted: [] };
function rawPainting(samples: Sample[]): Sample[] {
  const painting = samples.filter((s) => s.painted >= COUNT);
  return (painting.length > 5 ? painting : samples).slice(5);
}
for (let rep = 0; rep < REPS; rep++) {
  const offSamples = measure(false);
  const onSamples = measure(true);
  for (const field of ["style", "anim", "layout", "shape", "paint", "total", "raster"] as (keyof Sample)[]) {
    off[field].push(steady(offSamples, field));
    on[field].push(steady(onSamples, field));
  }
  for (const s of rawPainting(offSamples)) for (const f of ["paint", "total", "raster"] as (keyof Sample)[]) offRaw[f].push(s[f]);
  for (const s of rawPainting(onSamples)) for (const f of ["paint", "total", "raster"] as (keyof Sample)[]) onRaw[f].push(s[f]);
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
const n = Math.min(offRaw.total.length, onRaw.total.length);
console.log(`# ${COUNT} rects, ${W}x${H}, ${FRAMES} frames, median of ${REPS} interleaved runs, ${n} painting frames per path`);
console.log(`# flag off: frame ${fmtCI(offTotal, medianCI(offRaw.total, 1), " ms")}, paint ${fmtCI(offPaint, medianCI(offRaw.paint, 2), " ms")}, raster batch ${fmtCI(offRaster, medianCI(offRaw.raster, 3), " ms")}`);
console.log(`# flag on:  frame ${fmtCI(onTotal, medianCI(onRaw.total, 4), " ms")}, paint ${fmtCI(onPaint, medianCI(onRaw.paint, 5), " ms")}, raster batch ${fmtCI(onRaster, medianCI(onRaw.raster, 6), " ms")}`);
console.log(`# GPU raster path: frame ${fmtRatio(speedTotal, ratioCI(offRaw.total, onRaw.total, 7))} ${speedTotal >= 1 ? "faster" : "slower"}, ` +
            `paint ${fmtRatio(speedPaint, ratioCI(offRaw.paint, onRaw.paint, 8))} ${speedPaint >= 1 ? "faster" : "slower"}, ` +
            `raster batch ${fmtRatio(speedRaster, ratioCI(offRaw.raster, onRaw.raster, 9))} ${speedRaster >= 1 ? "faster" : "slower"}`);
