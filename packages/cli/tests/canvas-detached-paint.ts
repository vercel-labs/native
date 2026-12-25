// A page that samples a picture into a canvas that isn't in the document, then draws it onto a
// visible canvas, must repaint the visible canvas — and only that box: the off-screen canvas has no
// pixels on screen, so drawing into it is not a whole-page repaint. Before, every such draw marked
// the page with `dirty-disconnected` and the frame painted whole.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng, type Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-canvas-detached-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=640, height=480">
<style>body { margin: 0; background: #101014; color: #d8d8dc; font: 12px monospace; }
#v { position: absolute; left: 8px; top: 8px; }</style></head><body>
<canvas id="v" width="120" height="60"></canvas><div id="t">0</div>
<script type="module" src="app.ts"></script></body></html>`);
writeFileSync(join(dir, "app.ts"), `const v = document.getElementById("v") as HTMLCanvasElement;
const ctx = v.getContext("2d")!;
const t = document.getElementById("t")!;
let k = 0;
function tick(): void {
  k++;
  const off = document.createElement("canvas");
  off.width = 64; off.height = 32;
  const octx = off.getContext("2d")!;
  octx.fillStyle = "#3d3bf3"; octx.fillRect(0, 0, 12, 32);
  ctx.drawImage(off, k % 100, 0);
  t.textContent = "k " + String(k);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(steps: string, png: string): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: {
      ...process.env,
      NATIVE_COMPOSITOR_LIVE: "1",
      NATIVE_FRAME_TIMES: "1",
      NATIVE_DAMAGE_STATS: "1",
      NATIVE_PAINT_TRACE: "1",
      NATIVE_STEPS: `${steps} | snapshotcomposited ${png}`,
    },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return r.stderr;
}

function diff(a: Image, b: Image): number {
  let n = 0;
  const count = Math.min(a.rgba.length, b.rgba.length);
  for (let i = 0; i < count; i += 4) {
    const d = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
      Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
    );
    if (d > 1) n++;
  }
  return n;
}

const pngA = join(dir, "a.png");
const pngB = join(dir, "b.png");
// One animation frame per step (a callback reschedules itself 16.7 ms later): the first run
// draws once, the second three times, so the visible canvas has to show two different pictures.
// Eight and ten animation frames (a callback reschedules itself 16.7 ms later): the visible
// canvas has to show two different pictures, and the frames after the first settle into damaged
// paints.
const steps8 = "frame 16 | frame 32 | frame 48 | frame 64 | frame 80 | frame 96 | frame 112 | frame 128";
const steps10 = `${steps8} | frame 144 | frame 160`;
const outA = run(steps8, pngA);
const outB = run(steps10, pngB);
const both = `${outA}\n${outB}`;

ok("drawing into an off-screen canvas does not mark the page for a full repaint",
  !both.includes("dirty-disconnected"), "dirty-disconnected seen");
// The damage machinery's answer on the frames after the first: "damaged", not "full-mark". (A
// headless run may then paint the page whole because it has no retained picture to patch, which
// is a property of the host, not of the marks.)
const damaged = (both.match(/reason=damaged/g) ?? []).length;
ok("the frames that draw the sampled picture carry damage, not a full mark", damaged > 0, `${damaged} damaged frames`);

const a = decodePng(pngA);
const b = decodePng(pngB);
ok("the visible canvas still shows what was drawn onto it", a.w === b.w && a.h === b.h && diff(a, b) > 0,
  `${a.w}x${a.h} vs ${b.w}x${b.h}, ${diff(a, b)} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
