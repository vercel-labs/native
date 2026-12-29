// A canvas whose rounded clip changes only in the corners: the maximum radius stays the same, so a
// cache key that hashes the corner radius alone reuses the canvas's old clipped pixels and the
// frame keeps the previous corners. The key has to carry every corner.
//
// The page clips a static canvas with `border-radius: 48px 0 0 0` and changes the other corners
// while keeping 48 the largest, then settles. A damaged frame is compared with a full repaint.
// Skipped unless NATIVE_WINDOW_TESTS=1 (it needs a logged-in macOS display) and on other systems.
//   NATIVE_WINDOW_TESTS=1 node tests/suite.ts gpu-damage-clip-corners

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin" || process.env.NATIVE_WINDOW_TESTS !== "1") {
  console.log("ok   skipped: the window capture needs macOS and NATIVE_WINDOW_TESTS=1");
  console.log("\nall passed");
  process.exit(0);
}

const W = 900, H = 600;
const CARD = { x: 160, y: 120, w: 240, h: 240 };
const MOVE = { x: 500, y: 140, w: 60, h: 60 };
const dir = mkdtempSync(join(tmpdir(), "native-gpu-damage-clip-corners-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #f7f6f3; }
/* A canvas clipped by a rounded clip: the largest radius stays 48 while the other corners change. */
#card { position: absolute; left: ${CARD.x}px; top: ${CARD.y}px; width: ${CARD.w}px;
  height: ${CARD.h}px; overflow: hidden; border-radius: 48px 0 0 0; }
#pic { display: block; width: ${CARD.w}px; height: ${CARD.h}px; }
#mover { position: absolute; left: ${MOVE.x}px; top: ${MOVE.y}px; width: ${MOVE.w}px;
  height: ${MOVE.h}px; background: #101010; }
</style></head><body>
<div id="card"><canvas id="pic" width="${CARD.w * 2}" height="${CARD.h * 2}"></canvas></div>
<div id="mover"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
// The canvas is drawn once. Ten frames change the clip's other corners and the mover's colour, so
// the frames are damage-limited; the last frame settles both.
writeFileSync(join(dir, "app.ts"), `const pic = document.getElementById("pic") as HTMLCanvasElement;
const ctx = pic.getContext("2d")!;
const grad = ctx.createLinearGradient(0, 0, ${CARD.w * 2}, ${CARD.h * 2});
grad.addColorStop(0, "#e8590c");
grad.addColorStop(1, "#1971c2");
ctx.fillStyle = grad;
ctx.fillRect(0, 0, ${CARD.w * 2}, ${CARD.h * 2});
const card = document.getElementById("card")!;
const mover = document.getElementById("mover")!;
const corners = ["48px 0 0 0", "48px 48px 0 0", "48px 48px 48px 0", "48px 0 48px 48px"];
let k = 0;
function tick(): void {
  k++;
  if (k < 10) {
    card.style.borderRadius = corners[k % corners.length];
    mover.style.backgroundColor = k % 2 === 0 ? "#101010" : "#303030";
    requestAnimationFrame(tick);
    return;
  }
  card.style.borderRadius = "0 48px 48px 48px";
  mover.style.backgroundColor = "#101010";
}
requestAnimationFrame(tick);
`);
const exe = join(dir, "app");
const b0 = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b0.status !== 0) {
  console.error(b0.stderr);
  process.exit(1);
}

function capture(tag: string, env: Record<string, string>): { png: string; log: string } {
  const png = join(dir, `${tag}.png`);
  const log = join(dir, `${tag}.log`);
  const script = `"${exe}" > "${log}" 2>&1 & pid=$!; ` +
    `for i in $(seq 1 100); do grep -q "native: window id " "${log}" && break; sleep 0.1; done; ` +
    `sleep 6; ` +
    `id=$(sed -n 's/^native: window id //p' "${log}" | tail -1); ` +
    `screencapture -x -o -l"$id" "${png}"; ` +
    `kill $pid; wait $pid 2>/dev/null`;
  spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env } });
  return { png, log: readFileSync(log, "utf8") };
}

const damaged = capture("damaged", {
  NATIVE_GPU_RASTER: "1", NATIVE_GPU_DAMAGE: "1", NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_WINDOW_ID: "1",
});
const whole = capture("whole", {
  NATIVE_GPU_RASTER: "1", NATIVE_DAMAGE: "0", NATIVE_COMPOSITOR_STATS: "1",
  NATIVE_WINDOW_ID: "1",
});
console.log(`# dir ${dir}`);
// The pictures stay somewhere a run can point at them, in a directory this run alone made: a
// fixed path under shared /private/tmp let another local user pre-create the directory and leave
// a symlink under one of these names, and the copy would then write wherever it pointed. mkdtemp
// makes a fresh 0700 directory, and the writes refuse anything already at the name (`wx`) rather
// than following it.
const keep = mkdtempSync(join(tmpdir(), "native-gpu-damage-artifacts-"));
writeFileSync(join(keep, "clip-corners-damaged.png"), readFileSync(damaged.png), { flag: "wx" });
writeFileSync(join(keep, "clip-corners-whole.png"), readFileSync(whole.png), { flag: "wx" });
console.log(`# artifacts ${keep}`);
const gpuPatches = [...damaged.log.matchAll(/native: composite damage gpu /g)].length;
ok("the damaged frames went through the GPU scene", gpuPatches > 0, `${gpuPatches} GPU patches`);

const a = decodePng(damaged.png);
const b = decodePng(whole.png);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
if (a.w === b.w && a.h === b.h) {
  let differing = 0;
  let max = 0;
  let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let y = 0; y < a.h; y++) {
    for (let x = 0; x < a.w; x++) {
      const i = (y * a.w + x) * 4;
      let delta = 0;
      for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(a.rgba[i + c] - b.rgba[i + c]));
      if (delta > 0) {
        differing++;
        if (delta > max) max = delta;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
  }
  console.log(`# clip corners: differing=${differing} max=${max}/255 box=${x0},${y0}..${x1},${y1}`);
  // The clipped canvas is a gradient; the frame must show the settled corners, not the first
  // frame's clipped pixels. A patch rounds through the retained picture and draws the clip's
  // antialiased edge in a slightly different place, so the picture comparison allows a few
  // levels; a stale corner is a whole corner of the wrong colour, which the sample below catches.
  ok("the damaged frame carries the new corners", max <= 24,
    `${differing} pixels differ, max ${max}/255`);
  // The top-left corner was round in the first frames and square in the last: a point just inside
  // it must be the canvas, not the page behind it.
  // The window capture includes the title bar, so the page starts that far down the image.
  const sx = a.w / W, sy = a.w / W;
  const top = a.h - Math.round(H * sy);
  const px = Math.round((CARD.x + 5) * sx), py = top + Math.round((CARD.y + 5) * sy);
  const i = (py * a.w + px) * 4;
  const p = [a.rgba[i], a.rgba[i + 1], a.rgba[i + 2]];
  const page = p[0] > 235 && p[1] > 235 && p[2] > 230;
  ok("the corner the clip squared off shows the canvas", !page, `rgb(${p.join(",")}) at ${px},${py}`);
  // A guard against a blank page: the canvas's gradient is orange to blue.
  let orange = 0, blue = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    if (a.rgba[i] > 180 && a.rgba[i + 2] < 100) orange++;
    if (a.rgba[i + 2] > 150 && a.rgba[i] < 100) blue++;
  }
  ok("the page painted the clipped canvas", orange > 400 && blue > 400,
    `${orange} orange, ${blue} blue pixels`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
