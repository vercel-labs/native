// Frame-time harness for Stage D: a page heavy in text repaints every frame, with NATIVE_GPU_RASTER
// off and on. The text is the primitive: 1,000 short runs, all of them lowered to atlas glyphs
// when the flag is on and rastered by CoreGraphics when it is off.
//
// One run's colour changes each frame; NATIVE_DAMAGE=0 makes every dirty frame a full paint.
// Not part of the test suite (it measures a machine, it does not assert pixels):
//   node tests/scratch.ts node scripts/gpu-raster-text-frame-time.ts
// Timing belongs on a build Mac, normally macos-27-a.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin") {
  console.log("skipped: the GPU raster path is macOS only");
  process.exit(0);
}

const W = 1200, H = 800, LINES = 60, CHARS = 250, FRAMES = 60;
const WORD = "The quick brown fox jumps over the lazy dog 0123456789. ";
const GLYPHS = LINES * CHARS;

// One text command with the page's glyphs in it: the frame's cost is the raster, not a thousand
// box paints. The colour change each frame is what keeps the frame dirty.
const body = Array.from({ length: LINES }, () => WORD.repeat(Math.ceil(CHARS / WORD.length)).slice(0, CHARS)).join("\n");

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#doc { position: absolute; left: 4px; top: 2px; margin: 0; font-family: Helvetica;
       font-size: 9px; line-height: 13px; color: #111827; white-space: pre; }
</style></head><body>
<pre id="doc">${body}</pre>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const doc = document.getElementById("doc") as HTMLElement;
const tick = (ms: number): void => {
  doc.style.color = "hsl(" + ((ms / 10) % 360) + " 65% 45%)";
  requestAnimationFrame(tick);
};
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-text-perf-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0 || !existsSync(exe)) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = Array.from({ length: FRAMES + 5 }, (_, i) => `frame ${i * 16}`).join(" | ");

interface Sample { paint: number; total: number; raster: number }

function measure(gpu: boolean): Sample[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_FRAME_TIMES: "1",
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
    const stats = /cpu_ms=([\d.]+)/.exec(line);
    if (stats !== null && line.includes("gpu_raster:")) raster = Number(stats[1]);
    const m = /^native: frame \d+ .* paint=([\d.]+) .* total=([\d.]+)/.exec(line);
    if (m !== null) {
      out.push({ paint: Number(m[1]), total: Number(m[2]), raster });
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

/** The steady-state painting frames: drop the first paint and the JIT. */
function steady(samples: Sample[], field: keyof Sample): number {
  const painting = samples.filter((s) => s.paint > 0);
  return median((painting.length > 8 ? painting : samples).slice(6).map((s) => s[field]));
}

const REPS = 2;
const off: { [k in keyof Sample]: number[] } = { paint: [], total: [], raster: [] };
const on: { [k in keyof Sample]: number[] } = { paint: [], total: [], raster: [] };
for (let rep = 0; rep < REPS; rep++) {
  const offSamples = measure(false);
  const onSamples = measure(true);
  for (const field of ["paint", "total", "raster"] as (keyof Sample)[]) {
    off[field].push(steady(offSamples, field));
    on[field].push(steady(onSamples, field));
  }
  console.log(`# rep ${rep + 1}: off frame=${steady(offSamples, "total").toFixed(2)} paint=${steady(offSamples, "paint").toFixed(2)} ms, ` +
              `on frame=${steady(onSamples, "total").toFixed(2)} paint=${steady(onSamples, "paint").toFixed(2)} ms`);
}

const offTotal = median(off.total), onTotal = median(on.total);
const offPaint = median(off.paint), onPaint = median(on.paint);
const speedTotal = offTotal / onTotal;
const speedPaint = offPaint / onPaint;
console.log(`# one text command, ${GLYPHS} glyphs, ${W}x${H}, ${FRAMES} frames, median of ${REPS} runs`);
console.log(`# flag off: frame ${offTotal.toFixed(2)} ms (paint ${offPaint.toFixed(2)} ms)`);
console.log(`# flag on:  frame ${onTotal.toFixed(2)} ms (paint ${onPaint.toFixed(2)} ms)`);
console.log(`# GPU text: ${speedTotal.toFixed(2)}× ${speedTotal >= 1 ? "faster" : "slower"} per frame ` +
            `(${speedPaint.toFixed(2)}× on the paint stage)`);
