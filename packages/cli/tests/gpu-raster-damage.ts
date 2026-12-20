// The GPU flag must not turn damage-limited frames into full repaints: with an animated box on a
// static page, both flag states record partial (damage-limited) frames, so ns-relayout-perf's
// paint invalidation keeps working and unchanged chunks are not re-recorded.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster path is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const W = 160, H = 100;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; font: 13px/1.4 sans-serif; }
#chat { position: absolute; left: 10px; top: 10px; width: 130px; height: 60px; overflow: auto;
  border: 1px solid #cccccc; background: #fafafa; }
.row { padding: 2px 4px; border-bottom: 1px solid #e5e5e5; color: #222222; }
#count { position: absolute; left: 10px; top: 76px; color: #333333; }
</style></head><body>
<div id="chat">
  <div class="row">line one</div><div class="row">line two</div><div class="row">line three</div>
  <div class="row">line four</div><div class="row">line five</div><div class="row">line six</div>
  <div class="row" id="stream">streaming: </div>
</div>
<div id="count">0</div>
<script src="app.ts"></script></body></html>`;

const SCRIPT = `
const stream = document.getElementById("stream")!;
const count = document.getElementById("count")!;
let n = 0;
setInterval(() => {
  const text = stream.textContent === null ? "" : stream.textContent;
  stream.textContent = text + " " + String(++n);
  count.textContent = String(n);
}, 40);
`;

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-damage-"));
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0 || !existsSync(exe)) {
  console.error(build.stderr ?? build.stdout);
  process.exit(1);
}

const steps = "wait 250 | wait 250 | wait 250 | wait 250";

function run(gpu: boolean): { limited: number; full: number; gpuFrames: number; reasons: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_FRAME_TIMES: "1",
    NATIVE_DAMAGE_STATS: "1",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    // Damage-list recording is what this test holds; the host compositor's patch path needs a
    // window picture, so a headless run without one would repaint whole for that reason alone.
    NATIVE_COMPOSITOR: "0",
  } });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  let limited = 0, full = 0, gpuFrames = 0;
  const reasons = new Set<string>();
  for (const line of (r.stderr ?? "").split("\n")) {
    const m = /native: damage limited=(\d+).* reason=(\S+)/.exec(line);
    if (m !== null) {
      if (m[1] === "1") limited++;
      else full++;
      reasons.add(m[2]);
    }
    if (line.includes("gpu_raster:")) gpuFrames++;
  }
  return { limited, full, gpuFrames, reasons: [...reasons].join(",") };
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const off = run(false);
const on = run(true);
console.log(`# flag off: damage-limited=${off.limited} full=${off.full} gpu-frames=${off.gpuFrames} reasons=${off.reasons}`);
console.log(`# flag on:  damage-limited=${on.limited} full=${on.full} gpu-frames=${on.gpuFrames} reasons=${on.reasons}`);
ok("flag off limits frames to damage", off.limited > 0, `${off.limited} limited`);
ok("flag on still limits frames to damage", on.limited > 0, `${on.limited} limited`);
ok("flag on records partial frames instead of repainting whole", on.limited > on.full,
   `${on.limited} limited, ${on.full} full`);
// Headless damage frames do not composite; the GPU scene's full-frame path is covered by
// gpu-raster-rects.ts. Here the point is that the flag leaves damage-limited recording intact.
ok("flag on keeps the damage path available", on.limited > 0, `${on.limited} limited`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
