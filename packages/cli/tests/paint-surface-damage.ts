// A canvas redrawn every frame is a surface of its own: the host draws it from a texture, so the
// pixels it changes never make the frame paint the whole page, whatever share of the window it
// covers. A small box that moves still limits the paint to its damage, and the damaged frame is
// the full repaint pixel for pixel.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; background: #ffffff; }
#cv { position: absolute; left: 0; top: 0; width: 700px; height: 450px; }
#b { position: absolute; left: 740px; top: 540px; width: 24px; height: 24px; background: #ff0000; }
</style></head><body>
<canvas id="cv" width="1400" height="900"></canvas>
<div id="b"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const cv = document.getElementById("cv") as HTMLCanvasElement;
const ctx = cv.getContext("2d")!;
const b = document.getElementById("b") as HTMLElement;
let n = 0;
function tick(): void {
  n++;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 700, 450);
  ctx.fillStyle = "#123456";
  ctx.fillRect((n * 9) % 680, 40, 20, 20);
  b.style.top = (n % 2 === 0 ? 540 : 560) + "px";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-surface-damage-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = "frame 20 | frame 21 | frame 22 | frame 23 | frame 24";
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: STEPS, NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);

const damage: { limited: number; rects: number; reason: string }[] = [];
for (const line of r.stderr.split("\n")) {
  const d = /^native: damage limited=(\d+) rects=(\d+) reason=(\S+)/.exec(line);
  if (d !== null) damage.push({ limited: Number(d[1]), rects: Number(d[2]), reason: d[3] });
}
check("the page painted frames", damage.length >= 3, `${damage.length} painted frames`);
check("a canvas redraw does not make the frame paint the page",
  damage.every((d) => d.reason !== "too-big" && d.reason !== "full-mark" && d.reason !== "dirty-overflow"),
  JSON.stringify(damage));
check("the moving box's damage limits the paint", damage.filter((d) => d.limited === 1).length >= 3,
  JSON.stringify(damage));

// The damaged frames must hold the canvas's new pixels: a full repaint of the same frame is the
// reference.
const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
const on = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 24", NATIVE_SNAPSHOT: onPng } });
const off = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 24", NATIVE_SNAPSHOT: offPng, NATIVE_DAMAGE: "0" },
});
check("both snapshot runs succeed", on.status === 0 && off.status === 0);
const a = decodePng(onPng);
const bImg = decodePng(offPng);
let differing = 0;
for (let i = 0; i < a.rgba.length; i += 4) {
  for (let k = 0; k < 4; k++) if (a.rgba[i + k] !== bImg.rgba[i + k]) { differing++; break; }
}
check("the damaged frame matches the full repaint", differing === 0 && a.w === bImg.w && a.h === bImg.h,
  `${differing} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
