// A border image paints past the box by its outset, and the ink pass does not bind it. The clip
// cull must keep a box whose border image reaches into the clip, gradients included (a gradient
// source is a negative id). Chrome paints the strip inside the clip here.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; background: #ffffff; }
/* The box sits above the viewport; its border image outsets 100px down into it. The box itself
   (and its ink, which the ink pass bounds at the border box) never reaches the viewport. */
.b { position: absolute; left: 100px; top: -220px; width: 100px; height: 60px;
     border: 20px solid transparent;
     border-image: linear-gradient(#ff0000, #0000ff) 1;
     border-image-outset: 220px;
     background: #00ff00; }
#chg { position: absolute; left: 700px; top: 500px; width: 8px; height: 8px; background: #111; }
</style></head><body>
<div class="b"></div>
<div id="chg"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const chg = document.getElementById("chg") as HTMLElement;
let n = 0;
function tick(): void {
  n++;
  // A layout pass each frame keeps the cull's idle gate open: it is the frame this test needs.
  chg.style.top = (280 + (n % 2)) + "px";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cull-border-image-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = "frame 16 | frame 32 | frame 48";

function run(env: Record<string, string>): { status: number | null; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: STEPS, ...env } });
  return { status: r.status, stderr: r.stderr };
}

const onPng = join(dir, "on.png");
const offPng = join(dir, "off.png");
// A full paint is where the cull runs.
const on = run({ NATIVE_SNAPSHOT: onPng, NATIVE_DAMAGE: "0" });
const off = run({ NATIVE_SNAPSHOT: offPng, NATIVE_PAINT_CULL: "0", NATIVE_DAMAGE: "0" });
check("both snapshot runs succeed", on.status === 0 && off.status === 0);
const a = decodePng(onPng);
const b = decodePng(offPng);
const scale = a.w / 800;
function pixel(img: { w: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
// Chrome paints the gradient's strip inside the viewport here.
const at180 = pixel(a, 440, 0);
check("the gradient border image paints inside the viewport", !(at180[0] > 240 && at180[1] > 240 && at180[2] > 240), `${at180}`);
let differing = 0;
let maxDelta = 0;
for (let i = 0; i < a.rgba.length; i += 4) {
  let d = 0;
  for (let k = 0; k < 4; k++) {
    const x = Math.abs(a.rgba[i + k] - b.rgba[i + k]);
    if (x > d) d = x;
  }
  if (d > 0) differing++;
  if (d > maxDelta) maxDelta = d;
}
check("the cull leaves every pixel as it was", differing === 0 && a.w === b.w && a.h === b.h,
  `${differing} pixels differ, max delta ${maxDelta}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
