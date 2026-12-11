// Painting a detached node: a node the document doesn't hold shows nowhere, so a change to it
// paints nothing. The case that matters is a scratch canvas — an app samples a picture into a
// canvas made with createElement every frame — and a box built off the document and put in later.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const ROWS = 12;

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; font: 12px monospace; }
.row { position: absolute; left: 0; width: 400px; height: 20px; background: #eef; }
#c { position: absolute; left: 0; top: 260px; width: 100px; height: 30px; }
</style></head><body>
<canvas id="c" width="100" height="30"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ROWS = ${ROWS};
for (let i = 0; i < ROWS; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.style.top = (i * 20) + "px";
  document.body.appendChild(row);
}
const view = document.getElementById("c") as HTMLCanvasElement;
const viewCtx = view.getContext("2d")!;
// The scratch canvas an editor samples into: never put in the document.
const scratch = document.createElement("canvas");
scratch.width = 100;
scratch.height = 30;
const scratchCtx = scratch.getContext("2d")!;
// A box built off the document and put in at frame 15.
const later = document.createElement("div");
later.style.position = "absolute";
later.style.left = "200px";
later.style.top = "120px";
later.style.width = "40px";
later.style.height = "40px";
later.style.background = "#ff0000";
let frame = 0;
function tick(): void {
  frame++;
  // A draw into the scratch canvas: nothing on the page changes, so nothing is painted.
  scratchCtx.fillStyle = frame % 2 === 0 ? "#00ff00" : "#0000ff";
  scratchCtx.fillRect(0, 0, 100, 30);
  scratchCtx.drawImage(view, 0, 0, 100, 30);
  // The box put in half way through the run.
  if (frame === 15) document.body.appendChild(later);
  // The visible canvas does change every frame.
  viewCtx.fillStyle = "#ff0000";
  viewCtx.fillRect(0, 0, 100, 30);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-paint-detached-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const STEPS = Array.from({ length: 20 }, (_, i) => `frame ${(i + 1) * 4}`).join(" | ");

function run(env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: STEPS, ...env } });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

// A draw into a detached canvas marks damage on a node with no painted span; the page must not
// answer that with a full paint (the old answer was markFullPaint("dirty-disconnected"), a walk of
// every box for a canvas that shows nowhere).
const timed = run({ NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1", NATIVE_PAINT_TRACE: "1" });
check("the run succeeds", timed.status === 0);
const detachedMarks = timed.stderr.split("\n").filter((l) => l.includes("paintmarks") && l.includes("dirty-disconnected"));
check("a detached canvas' draws ask for no paint of the page", detachedMarks.length === 0,
  `${detachedMarks.length} frames: ${detachedMarks.slice(0, 3).join(" | ")}`);
const painted: number[] = [];
for (const line of timed.stderr.split("\n")) {
  const m = / styled=(\d+) laidOut=\d+ painted=(\d+)/.exec(line);
  if (m !== null) painted.push(Number(m[2]));
}
check("the pages that do change still paint", painted.some((n) => n > 0),
  `painted per frame: ${painted.join(",")}`);

// The detached box paints once it is put in the document.
const png = join(dir, "page.png");
const shot = run({ NATIVE_SNAPSHOT: png });
check("the snapshot run succeeds", shot.status === 0);
const img = decodePng(png);
// A headless snapshot draws at the device scale (2 device pixels per CSS px).
const scale = img.w / 400;
function pixel(x: number, y: number): number[] {
  const at = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[at], img.rgba[at + 1], img.rgba[at + 2], img.rgba[at + 3]];
}
function near(at: number[], want: number[]): boolean {
  for (let k = 0; k < 3; k++) if (Math.abs(at[k] - want[k]) > 8) return false;
  return at[3] > 200;
}
check("the box put in later shows where it was put", near(pixel(220, 140), [255, 0, 0]), `${pixel(220, 140)}`);
check("the visible canvas still shows its draw", near(pixel(50, 270), [255, 0, 0]), `${pixel(50, 270)}`);
check("a row keeps its own background", near(pixel(300, 30), [238, 238, 255]), `${pixel(300, 30)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
