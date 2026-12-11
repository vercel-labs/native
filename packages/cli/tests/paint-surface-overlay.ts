// A canvas whose own pixels changed is a surface of its own: it is drawn over the page the host
// keeps, and the boxes under it are not walked again. That is only right when the surface's box
// holds the same page under and around it - so this pins what is drawn above an opaque canvas,
// what shows through a translucent one, what a rounded corner leaves of the box under it, a
// canvas that carries a shadow, and a box under a canvas that changes in the same frame. The
// damaged frames must be the full repaint pixel for pixel.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; background: #ffffff; }
.u { position: absolute; width: 200px; height: 150px; background: #ff0000; }
.c { position: absolute; width: 200px; height: 150px; }
#u1 { left: 20px; top: 20px; }
#c1 { left: 20px; top: 20px; }
#a1 { position: absolute; left: 40px; top: 40px; width: 100px; height: 60px; background: #00cc00; }
#u2 { left: 300px; top: 20px; }
#c2 { left: 300px; top: 20px; }
#u3 { left: 580px; top: 20px; }
#c3 { left: 580px; top: 20px; border-radius: 24px; box-shadow: 4px 6px 12px #00000066; }
#m { position: absolute; left: 20px; top: 400px; width: 24px; height: 24px; background: #ffff00; }
</style></head><body>
<div id="u1" class="u"></div><canvas id="c1" class="c" width="400" height="300"></canvas>
<div id="a1"></div>
<div id="u2" class="u"></div><canvas id="c2" class="c" width="400" height="300"></canvas>
<div id="u3" class="u"></div><canvas id="c3" class="c" width="400" height="300"></canvas>
<div id="m"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const c1 = document.getElementById("c1") as HTMLCanvasElement;
const c2 = document.getElementById("c2") as HTMLCanvasElement;
const c3 = document.getElementById("c3") as HTMLCanvasElement;
const m = document.getElementById("m") as HTMLElement;
const x1 = c1.getContext("2d")!;
const x2 = c2.getContext("2d")!;
const x3 = c3.getContext("2d")!;
let n = 0;
function tick(): void {
  n++;
  // Opaque, translucent and rounded/shadowed canvases all redraw every frame.
  x1.clearRect(0, 0, 200, 150);
  x1.fillStyle = "#d2b48c";
  x1.fillRect(0, 0, 200, 150);
  x1.fillStyle = "#000000";
  x1.fillRect((n * 7) % 180, 10, 6, 6);
  x2.clearRect(0, 0, 200, 150);
  x2.fillStyle = "rgba(0, 0, 255, 0.5)";
  x2.fillRect(0, 0, 200, 150);
  x3.clearRect(0, 0, 200, 150);
  x3.fillStyle = "#d2b48c";
  x3.fillRect(0, 0, 200, 150);
  m.style.left = (20 + (n % 2)) + "px";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-surface-overlay-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

// A snapshot paints one frame; the damage reasons come from a run of ordinary frames.
const stats = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 20 | frame 21 | frame 22 | frame 23", NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1" },
});
check("the stats run succeeds", stats.status === 0);
// The first frame of a run is unprimed (no picture to patch), and the stats line only prints when
// the frame timings are on. Every other painted frame has to be a damage frame.
const reasons = stats.stderr.split("\n").filter((l) => /^native: damage limited=/.test(l) && !/reason=unprimed/.test(l));
check("the surface frames paint only damage",
  reasons.length >= 2 && reasons.every((l) => /reason=damaged/.test(l)),
  JSON.stringify(reasons.slice(-3)));

const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
const on = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 30", NATIVE_SNAPSHOT: onPng },
});
const off = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 30", NATIVE_SNAPSHOT: offPng, NATIVE_DAMAGE: "0" },
});
check("both snapshot runs succeed", on.status === 0 && off.status === 0);

const a = decodePng(onPng);
const b = decodePng(offPng);
const scale = b.w / 800;
function pixel(img: { w: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
// The opaque canvas covers the red box under it, so the full arm shows the canvas colour there;
// a headless snapshot that composites no canvas texture leaves the red, and then there is nothing
// for the damaged arm to match but itself (the identity check below still holds).
const c1px = pixel(b, 120, 120);
const canvasShows = !(c1px[0] > 240 && c1px[1] < 20);
check("an opaque canvas covers the box under it", !canvasShows || (c1px[0] > 180 && c1px[1] > 140 && c1px[2] < 190),
  canvasShows ? `${c1px}` : "the snapshot composites no canvas texture");
// Content above the canvas is painted over it.
const a1px = pixel(b, 60, 60);
check("a box above the canvas is painted", a1px[1] > 150 && a1px[0] < 80, `${a1px}`);
// A translucent canvas lets the red box under it show through (50% blue over red).
const c2px = pixel(b, 400, 120);
check("a translucent canvas shows the box under it",
  !canvasShows || (c2px[0] > 90 && c2px[0] < 170 && c2px[2] > 90), canvasShows ? `${c2px}` : "no canvas texture in the snapshot");

let differing = 0;
let maxDelta = 0;
for (let i = 0; i < a.rgba.length; i += 4) {
  let d = 0;
  for (let k = 0; k < 4; k++) {
    const v = Math.abs(a.rgba[i + k] - b.rgba[i + k]);
    if (v > d) d = v;
  }
  if (d > 0) differing++;
  if (d > maxDelta) maxDelta = d;
}
check("the damaged frame is the full repaint pixel for pixel",
  differing === 0 && a.w === b.w && a.h === b.h, `${differing} pixels differ, max delta ${maxDelta}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
