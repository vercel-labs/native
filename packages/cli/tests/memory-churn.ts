// A page that mounts and drops styled boxes must not grow: an element that leaves the document
// takes its animation state with it, so a list that re-renders or a card that lands and is
// replaced costs nothing once the box is gone. The rows drive frame time headlessly and read the
// child's RSS from /proc, so the accumulator is measured, not inferred.
//   npm test
//
// Before the fix the animation state table was a strong Map keyed by element: one styled box
// mounted and removed per frame grew RSS about 7 MB/s and stayed at that slope. Now the table is
// weak, and the same page is flat after warm-up.

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-memory-churn-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>churn</title>
<style>
html, body { margin: 0; font: 13px/1.4 system-ui; }
#stage { position: relative; width: 480px; height: 600px; }
.row { position: absolute; left: 0; width: 480px; height: 59px; border-bottom: 1px solid #ddd;
       transition: transform .2s ease-out, background-color .12s linear; }
.sheet { position: absolute; width: 164px; height: 96px; animation: .14s linear sheet-in; }
@keyframes sheet-in { 0% { opacity: 0 } to { opacity: 1 } }
</style></head><body><div id="stage"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
// NATIVE_CHURN stops the page's own churn after that many frames, so a run can show what the page
// does once its last detached box is behind it.
writeFileSync(join(dir, "app.ts"), `const stage = document.getElementById("stage")!;
const limit = process.env.NATIVE_CHURN !== undefined ? Number(process.env.NATIVE_CHURN) : Infinity;
let n = 0;
function draw(): void {
  if (n < limit) {
    const el = document.createElement("div");
    el.className = n % 2 === 0 ? "row" : "sheet";
    el.textContent = "row " + String(n);
    stage.appendChild(el);
    const first = stage.firstElementChild;
    if (stage.childElementCount > 20 && first !== null) stage.removeChild(first);
  }
  n++;
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
`);

const exe = join(dir, "app");
const build = spawn("node", ["compiler/cli.ts", "build", dir, "-o", exe], { stdio: "inherit" });
const built = await new Promise<number>((resolve) => build.on("exit", (code) => resolve(code ?? 1)));
if (built !== 0) {
  console.error("native: the churn page did not build");
  process.exit(1);
}

/**
 * Steps that advance the page's frame clock to `end` ms one frame every 16 ms, each paced to
 * real time. A page that allocates per frame then spreads the same allocations over the same
 * number of real seconds, so the RSS slope is the one a running app has.
 */
function frameSteps(end: number): string {
  const steps: string[] = [];
  for (let t = 0; t <= end; t += 16) {
    steps.push(`frame ${t}`);
    steps.push("wait 16");
  }
  return steps.join(" | ");
}

/** Runs the app headlessly and samples its VmRSS every 100 ms: [ms, MB]. */
function sample(end: number, extra: Record<string, string> = {}): Promise<[number, number][]> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], {
      env: { ...process.env, ...extra, NATIVE_STEPS: frameSteps(end) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const pid = child.pid;
    if (pid === undefined) return reject(new Error("no pid"));
    const started = performance.now();
    const samples: [number, number][] = [];
    const timer = setInterval(() => {
      try {
        const status = readFileSync(`/proc/${pid}/status`, "utf8");
        const m = /VmRSS:\s+(\d+) kB/.exec(status);
        if (m !== null) samples.push([performance.now() - started, Number(m[1]) / 1024]);
      } catch {
        // The process exited between ticks.
      }
    }, 100);
    child.on("exit", (code) => {
      clearInterval(timer);
      if (code !== 0) return reject(new Error(`app exited ${code}`));
      resolve(samples);
    });
  });
}

/** MB per second of a least-squares fit over the samples after `skipMs`, and the growth. */
function slope(samples: [number, number][], skipMs: number): { slope: number; growth: number; span: number } {
  const data = samples.filter(([t]) => t >= skipMs);
  if (data.length < 4) return { slope: 0, growth: 0, span: 0 };
  const span = (data[data.length - 1][0] - data[0][0]) / 1000;
  const mt = data.reduce((s, [t]) => s + t, 0) / data.length;
  const mr = data.reduce((s, [, r]) => s + r, 0) / data.length;
  let num = 0;
  let den = 0;
  for (const [t, r] of data) {
    num += (t - mt) * (r - mr);
    den += (t - mt) * (t - mt);
  }
  const growth = data[data.length - 1][1] - data[0][1];
  return { slope: den === 0 ? 0 : (num / den) * 1000, growth, span };
}

// The rows read VmRSS from /proc: they measure the Linux host, and the RSS they assert is the
// one the launch-critical slope was measured on. Elsewhere they are reported as skipped.
if (process.platform !== "linux") {
  console.log("ok   RSS rows need /proc (Linux): skipped on " + process.platform);
} else {
// 60 s of real time with a styled box mounted and removed every 16 ms frame. The fit skips the
// first 10 s of start-up; the tolerance is ±0.05 MB/s of allocator noise around a flat line, so
// the slope must stay under 0.1 MB/s. With the strong state map it was about 7.5 MB/s.
{
  const samples = await sample(60000);
  const fit = slope(samples, 10000);
  ok("a page that mounts and drops a styled box every frame is flat over 60 s",
    fit.slope < 0.1,
    `slope ${fit.slope.toFixed(3)} MB/s, ${fit.growth >= 0 ? "+" : ""}${fit.growth.toFixed(1)} MB over ${fit.span.toFixed(1)} s (want < 0.1 ± 0.05)`);
}

// The churn stops after 10 s of frames; from then on there is nothing to accumulate, so the RSS
// must stop moving. This is the unit-level half of the row: the state table releases what the
// page dropped instead of holding it.
{
  const samples = await sample(60000, { NATIVE_CHURN: "600" });
  const fit = slope(samples, 20000);
  ok("the page settles once its last detached box is behind it",
    fit.slope < 0.05,
    `slope ${fit.slope.toFixed(3)} MB/s after churn stopped, ${fit.growth >= 0 ? "+" : ""}${fit.growth.toFixed(1)} MB over ${fit.span.toFixed(1)} s (want < 0.05 ± 0.05)`);
}
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
