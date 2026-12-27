// The scratch pool outlives a frame. A page that used a very large blur layer leaves its texture
// behind; a later page whose own layers fit the budget must not be refused because that cold
// texture is still counted. Before a budget rejection the pool drops the textures this frame has
// not used and whose command buffers have completed, then tries again.
//   npm test
//
// macOS only: Metal is the target.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

function diff(a: Image, b: Image): { size: boolean; max: number; mean: number } {
  if (a.w !== b.w || a.h !== b.h) return { size: false, max: 255, mean: 255 };
  let max = 0, sum = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
      sum += d;
      if (d > max) max = d;
    }
  }
  return { size: true, max, mean: sum / (3 * a.w * a.h) };
}

const W = 1600, H = 1200;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#big { position: absolute; left: 0; top: 0; width: 530px; height: 455px;
  background: linear-gradient(120deg, #2a5bd7, #0f8f7a); filter: blur(20px); }
#small { position: absolute; left: 0; top: 0; width: 700px; height: 700px; display: none; opacity: 0.6; }
#small div { position: absolute; }
.g, .n { position: absolute; opacity: 0.6; }
.g > div, .n > div { position: absolute; }
</style></head><body><div id="big"></div><div id="small">
  <div style="left:0;top:0;width:500px;height:450px;background:#1d4ed8"></div>
  <div style="left:200px;top:250px;width:500px;height:450px;background:#dc2626"></div>
</div>
<script type="module" src="app.ts"></script></body></html>`;

// Half a second in, the big blur goes away and a full-window translucent group appears. Its own
// layer is far smaller than the budget, but it needs a bigger texture than the one the blur left,
// and the cold pair is still pooled: without an eviction the new layer is refused and the frame
// falls back to the replay.
const SCRIPT = `
let switched = false;
function tick(now: number): void {
  // The steps hand each frame the run's clock, so the switch waits on that time.
  if (now >= 500 && !switched) {
    switched = true;
    (document.getElementById("big") as HTMLElement).style.display = "none";
    (document.getElementById("small") as HTMLElement).style.display = "block";
    console.log("PHASE2");
  }
  if (switched) {
    // Keep the page changing, so every step paints a frame.
    const small = document.getElementById("small") as HTMLElement;
    small.style.transform = "translateX(" + (now % 7) + "px)";
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const root = mkdtempSync(join(tmpdir(), "native-gpu-scratch-evict-"));
const dir = join(root, "evict");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));

/** Runs the page frame by frame with both streams merged, so the PHASE2 marker keeps its place
 *  among the scene lines. */
function run(name: string, gpu: boolean): { image: Image | null; log: string } {
  const png = join(root, `${name}.png`);
  const r = spawnSync("/bin/sh", ["-c", `"${exe}" 2>&1`], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_DAMAGE: "0",
    NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    // A 24 MB budget makes the arithmetic of this case small and deterministic.
    NATIVE_GPU_GROUP_BUDGET_KB: "24576",
    NATIVE_STEPS: "frame 10 | frame 700 | frame 1200 | frame 1700 | frame 2200 | frame 2700 | frame 3200 | frame 3700 | frame 4200 | frame 4700",
  } });
  if (r.status !== 0) {
    console.error(`${name} did not render\n${(r.stderr ?? "").slice(-1500)}`);
    process.exit(1);
  }
  return { image: existsSync(png) ? decodePng(png) : null, log: r.stdout ?? "" };
}

const off = run("evict-off", false);
const on = run("evict-on", true);

const lines = on.log.split("\n");
const at = lines.findIndex((l) => l.trim() === "PHASE2");
const before = at >= 0 ? lines.slice(0, at) : lines;
const after = at >= 0 ? lines.slice(at) : [];
const sceneKb = (ls: string[]): number[] => {
  const out: number[] = [];
  for (const l of ls) {
    const m = /gpu_raster_scene: fallbacks=(\d+) rasters=\d+[^\n]*?group_kb=(\d+)/.exec(l);
    if (m) out.push(Number(m[2]));
  }
  return out;
};
const afterScenes = sceneKb(after).length;
const afterFallbacks = after.filter((l) => /gpu_raster_scene: fallbacks=[1-9]/.test(l)).length;
const afterCancel = after.filter((l) => /cancel/.test(l)).length;
const bigKb = sceneKb(before)[0] ?? 0;
console.log(`# big phase: group_kb=${bigKb}; after the switch: ${afterScenes} scene lines, ` +
            `${afterFallbacks} with fallbacks, ${afterCancel} cancelled`);

ok("the big blur layer lowers in the first phase", bigKb >= 10000, `${bigKb} KB`);
// A frame may still wait for the big layer's frame to complete right after the switch; what
// matters is that the pool makes room again instead of refusing the small page for good.
ok("the small page keeps drawing on the GPU", afterScenes >= 3, `${afterScenes} scene lines`);
ok("the small page's layers have no fallbacks", afterScenes >= 3 && afterFallbacks === 0,
   `${afterFallbacks} of ${afterScenes} scene lines fell back`);

if (off.image && on.image) {
  const d = diff(off.image, on.image);
  ok("the second phase matches the replay", d.size && d.max <= 42 && d.mean <= 1.2,
     `max ${d.max}/255, mean ${d.mean.toFixed(3)}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
