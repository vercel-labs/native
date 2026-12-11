// The GPU canvas batch has to mean the same thing as the CPU path when it falls back or reaches
// the canvas's edges: a clear that starts a batch, fills queued before a gradient or a composite
// change, a first batch drawn over content the CPU made, a canvas that changed size, a turned
// clearRect, and a stroke under a transparent fillStyle. Each scenario is checked by snapshotting
// the page with NATIVE_GPU_CANVAS=1 and 0 and requiring the same pixels, composited and flat.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const W = 60, H = 40, ROWS = 6;
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H * ROWS + 10}">
<style>html, body { margin: 0; width: ${W}px; height: ${H * ROWS + 10}px; background: #ffffff; }
canvas { display: block; width: ${W}px; height: ${H}px; }</style>
</head><body>
${[1, 2, 3, 4, 5, 6].map((n) => `<canvas id="c${n}" width="${W * 2}" height="${H * 2}"></canvas>`).join("\n")}
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const TAU = Math.PI * 2;
const ctxOf = (id: string): CanvasRenderingContext2D => {
  const c = (document.getElementById(id) as HTMLCanvasElement).getContext("2d")!;
  c.setTransform(2, 0, 0, 2, 0, 0);
  return c;
};
// 1. A full-canvas clear that starts the batch, then a CPU-only op: the clear must land.
{
  const c = ctxOf("c1");
  c.strokeStyle = "#cc0000"; c.lineWidth = 8;
  c.beginPath(); c.moveTo(0, 0); c.lineTo(60, 40); c.stroke();
  c.clearRect(0, 0, 60, 40);
  c.strokeStyle = "#000000"; c.lineWidth = 4;
  c.beginPath(); c.moveTo(6, 20); c.lineTo(54, 20); c.stroke();
}
// 2. A solid fill queued before the fill style becomes a gradient: it keeps its solid colour.
{
  const c = ctxOf("c2");
  c.fillStyle = "#0000cc"; c.fillRect(5, 5, 20, 20);
  const g = c.createLinearGradient(0, 0, 60, 0);
  g.addColorStop(0, "#00ff00"); g.addColorStop(1, "#00ff00");
  c.fillStyle = g;
  c.beginPath(); c.arc(45, 20, 10, 0, TAU); c.fill();
}
// 3. The first GPU batch over content the CPU drew: the content stays.
{
  const c = ctxOf("c3");
  c.strokeStyle = "#cc0000"; c.lineWidth = 6;
  c.beginPath(); c.moveTo(4, 20); c.lineTo(56, 20); c.stroke();
  c.fillStyle = "rgba(0, 0, 255, 0.5)"; c.fillRect(10, 5, 20, 20);
}
// 4. A canvas that changes size, then a fill and a read-back of the new size.
{
  const cv = document.getElementById("c4") as HTMLCanvasElement;
  const before = cv.getContext("2d")!;
  before.fillStyle = "#cc0000"; before.fillRect(0, 0, 10, 10);
  cv.width = 80; cv.height = 60;
  const c = cv.getContext("2d")!;
  c.fillStyle = "#0000cc"; c.fillRect(0, 0, 40, 30);
  const d = c.getImageData(20, 15, 1, 1).data;
  console.log("resize " + cv.width + "x" + cv.height + " " + d[0] + "," + d[1] + "," + d[2] + "," + d[3]);
}
// 5. A turned clearRect whose bounding box covers the canvas clears only the rect it names.
{
  const c = ctxOf("c5");
  c.fillStyle = "#cc0000"; c.fillRect(0, 0, 60, 40);
  c.save();
  c.translate(30, 20); c.rotate(0.4);
  c.clearRect(-30, -30, 60, 60);
  c.restore();
}
// 6. A transparent fillStyle does not stop a stroke.
{
  const c = ctxOf("c6");
  c.fillStyle = "rgba(0, 0, 0, 0)";
  c.strokeStyle = "#cc0000"; c.lineWidth = 6;
  c.beginPath(); c.moveTo(4, 20); c.lineTo(56, 20); c.stroke();
}
`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

function diff(a: Image, b: Image): { max: number; mean: number; over: number; at: string } {
  if (a.w !== b.w || a.h !== b.h) return { max: 255, mean: 255, over: 999999, at: "size" };
  let max = 0, sum = 0, n = 0, over = 0, at = "";
  for (let i = 0; i < a.rgba.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs(a.rgba[i] - b.rgba[i]);
    sum += d; n++;
    if (d > 2) over++;
    if (d > max) { max = d; const p = i >> 2; at = `${p % a.w},${Math.floor(p / a.w)}`; }
  }
  return { max, mean: sum / n, over, at };
}

const dir = mkdtempSync(join(tmpdir(), "native-canvas-gpu-fixes-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, build.stderr.slice(-600));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

function snapshot(name: string, attributes: Record<string, string>): { image: Image; out: string } {
  const out = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, ...attributes, NATIVE_SNAPSHOT: out } });
  if (r.status !== 0 || !existsSync(out)) throw new Error(`render failed (${name})\n${r.stderr.slice(-2000)}`);
  for (const line of r.stdout.split("\n")) if (line.startsWith("resize ")) console.log(`# ${line}`);
  return { image: decodePng(out), out };
}

// Composited: the window's own path, and the case where a batch has textures.
const compOn = snapshot("comp-on", { NATIVE_GPU_CANVAS: "1", NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: join(dir, "comp-on.png") });
const compOff = snapshot("comp-off", { NATIVE_GPU_CANVAS: "0", NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: join(dir, "comp-off.png") });
const comp = diff(compOn.image, compOff.image);
console.log(`# composited: gpu vs cpu max ${comp.max}/255 mean ${comp.mean.toFixed(3)} at ${comp.at}`);
ok("a composited frame has the same pixels with the GPU on and off", comp.max <= 2,
   `max ${comp.max} at ${comp.at}, ${comp.over} over`);

// Flat: the replay path a canvas takes when there is no texture, which is where the fallbacks run.
const flatOn = snapshot("flat-on", { NATIVE_GPU_CANVAS: "1" });
const flatOff = snapshot("flat-off", { NATIVE_GPU_CANVAS: "0" });
const flat = diff(flatOn.image, flatOff.image);
console.log(`# flat: gpu vs cpu max ${flat.max}/255 mean ${flat.mean.toFixed(3)} at ${flat.at}`);
ok("a flat snapshot has the same pixels with the GPU on and off", flat.max <= 2,
   `max ${flat.max} at ${flat.at}, ${flat.over} over`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
