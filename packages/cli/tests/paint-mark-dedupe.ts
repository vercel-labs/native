// One box is one damage mark, however many times a frame marks it: a canvas an app draws four
// hundred pieces into is one box to repaint, not four hundred. Before the list was deduplicated
// the 257th mark overflowed it and the frame painted the whole page.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#cv { position: absolute; left: 10px; top: 10px; width: 100px; height: 100px; }
#b { position: absolute; left: 300px; top: 40px; width: 20px; height: 20px; background: #0000ff; }
</style></head><body>
<canvas id="cv" width="200" height="200"></canvas>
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
  ctx.fillRect(0, 0, 100, 100);
  // Four hundred draws into one canvas: one box to repaint.
  ctx.fillStyle = "#778899";
  for (let i = 0; i < 400; i++) ctx.fillRect((i * 7) % 96, (i * 11) % 96, 2, 2);
  b.style.top = (n % 2 === 0 ? 40 : 60) + "px";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-mark-dedupe-"));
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
check("no frame overflows the damage list",
  !/overflow/.test(r.stderr) && damage.every((d) => !/overflow/.test(d.reason)), JSON.stringify(damage));
check("the frames paint only damage", damage.filter((d) => d.limited === 1).length >= 3,
  JSON.stringify(damage));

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
