// A composited window patches the picture it keeps; a frame whose damage is only surfaces, only
// compositor rectangles, or a surface inside a backdrop filter still has to be a damage frame,
// and a box the compositor moved has to be damaged where its pixels are. A box painted over a
// surface, moving or still, forces the surface into the page's paint, in its place, while the
// boxes under it stay out of the damage. These run with
// NATIVE_COMPOSITOR_LIVE=1, which composites every frame the way the window does, and hold the
// damaged frames to a full repaint pixel for pixel.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

function build(page: string, script: string): { dir: string; exe: string } {
  const dir = mkdtempSync(join(tmpdir(), "native-surface-merge-"));
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  return { dir, exe };
}

function env(extra: Record<string, string>): Record<string, string | undefined> {
  return { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", ...extra };
}

function reasons(exe: string, steps: string): string[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: env({ NATIVE_STEPS: steps, NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1" }) });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return r.stderr.split("\n").filter((l) => l.startsWith("native: damage "));
}

function identity(tag: string, exe: string, steps: string, dir: string, moving: boolean): void {
  const on = join(dir, `${tag}-on.png`);
  const off = join(dir, `${tag}-off.png`);
  const a = spawnSync(exe, [], { encoding: "utf8", env: env({ NATIVE_STEPS: steps, NATIVE_SNAPSHOT: on }) });
  const b = spawnSync(exe, [], { encoding: "utf8", env: env({ NATIVE_STEPS: steps, NATIVE_SNAPSHOT: off, NATIVE_DAMAGE: "0" }) });
  check(`${tag}: both snapshot runs succeed`, a.status === 0 && b.status === 0, `${a.status} ${b.status}`);
  const ia = decodePng(on);
  const ib = decodePng(off);
  let differing = 0;
  for (let i = 0; i < ia.rgba.length; i += 4) {
    for (let k = 0; k < 4; k++) if (ia.rgba[i + k] !== ib.rgba[i + k]) { differing++; break; }
  }
  check(`${tag}: the damaged frame is the full repaint pixel for pixel`,
    differing === 0 && ia.w === ib.w && ia.h === ib.h, `${differing} pixels differ${moving ? "" : ""}`);
}

// (1) thirteen canvases redrawn every frame, nothing else changes: a surface-only frame.
const P1 = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
.c { position: absolute; width: 60px; height: 40px; }
</style></head><body>${Array.from({ length: 13 }, (_, i) =>
  `<canvas id="c${i}" class="c" width="120" height="80" style="left:${10 + (i % 5) * 75}px;top:${10 + Math.floor(i / 5) * 60}px"></canvas>`).join("")}
<script src="app.ts"></script></body></html>`;
const S1 = `
const ctx: CanvasRenderingContext2D[] = [];
for (let i = 0; i < 13; i++) {
  const c = document.getElementById("c" + i) as HTMLCanvasElement;
  ctx.push(c.getContext("2d")!);
}
let n = 0;
function tick(): void {
  n++;
  for (let i = 0; i < 13; i++) {
    ctx[i].fillStyle = "#ffffff";
    ctx[i].fillRect(0, 0, 60, 40);
    ctx[i].fillStyle = "#123456";
    ctx[i].fillRect((n * 3 + i * 5) % 50, 8, 8, 8);
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// (2) a canvas under a backdrop filter is the only thing that changes.
const P2 = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#c { position: absolute; left: 60px; top: 60px; width: 100px; height: 100px; }
#f { position: absolute; left: 40px; top: 40px; width: 140px; height: 140px;
     backdrop-filter: blur(12px); background: #00000012; }
</style></head><body><canvas id="c" width="200" height="200"></canvas><div id="f"></div>
<script src="app.ts"></script></body></html>`;
const S2 = `
const c = document.getElementById("c") as HTMLCanvasElement;
const x = c.getContext("2d")!;
let n = 0;
function tick(): void {
  n++;
  x.fillStyle = "#ffffff";
  x.fillRect(0, 0, 100, 100);
  x.fillStyle = "#cc2200";
  x.fillRect(10 + (n % 2) * 20, 10, 40, 40);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// (3) text every frame, and a box that moves every eighth frame.
const P3 = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; font: 14px/1.4 sans-serif; }
#t { position: absolute; left: 10px; top: 10px; }
#b { position: absolute; left: 10px; top: 200px; width: 30px; height: 30px; background: #0033cc; }
</style></head><body><div id="t">0</div><div id="b"></div><script src="app.ts"></script></body></html>`;
const S3 = `
const t = document.getElementById("t") as HTMLElement;
const b = document.getElementById("b") as HTMLElement;
let n = 0;
function tick(): void {
  n++;
  t.textContent = "tick " + n + " " + "x".repeat(n % 40);
  if (n % 8 === 0) b.style.left = (10 + ((n / 8) % 2) * 60) + "px";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// (4) a plain box above a canvas changes while the canvas redraws: the box is painted into the
// page, so the canvas has to be painted with it, before it — a canvas drawn on its own over the
// frame would paint the box away. The frame must match a full repaint pixel for pixel.
const P4 = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#c { position: absolute; left: 20px; top: 20px; width: 200px; height: 200px; }
#b { position: absolute; top: 60px; width: 40px; height: 40px; background: #0033cc; }
</style></head><body><canvas id="c" width="400" height="400"></canvas><div id="b"></div>
<script src="app.ts"></script></body></html>`;
const S4 = `
const c = document.getElementById("c") as HTMLCanvasElement;
const b = document.getElementById("b") as HTMLElement;
const x = c.getContext("2d")!;
let n = 0;
function tick(): void {
  n++;
  x.fillStyle = "#ffffff";
  x.fillRect(0, 0, 200, 200);
  x.fillStyle = "#cc2200";
  x.fillRect(10 + (n % 2) * 20, 10, 40, 40);
  b.style.left = (60 + (n % 2) * 30) + "px";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

// (5) a static box painted over a canvas: the canvas redraws, nothing else changes. The box has to
// survive the frame — a surface drawn on its own would cover it.
const P5 = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#c { position: absolute; left: 20px; top: 20px; width: 200px; height: 200px; }
#s { position: absolute; left: 60px; top: 60px; width: 40px; height: 40px; background: #0033cc; }
</style></head><body><canvas id="c" width="400" height="400"></canvas><div id="s"></div>
<script src="app.ts"></script></body></html>`;
const S5 = `
const c = document.getElementById("c") as HTMLCanvasElement;
const x = c.getContext("2d")!;
let n = 0;
function tick(): void {
  n++;
  x.fillStyle = "#ffffff";
  x.fillRect(0, 0, 200, 200);
  x.fillStyle = "#cc2200";
  x.fillRect(10 + (n % 2) * 20, 10, 40, 40);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const a = build(P1, S1);
const rows1 = reasons(a.exe, "frame 20 | frame 21 | frame 22 | frame 23");
check("thirteen canvases alone: every frame is limited damage",
  rows1.length >= 2 && rows1.filter((l) => /limited=1/.test(l) && /reason=damaged/.test(l)).length >= 2,
  JSON.stringify(rows1.slice(-3)));
identity("canvases", a.exe, "frame 23", a.dir, false);

const b = build(P2, S2);
const rows2 = reasons(b.exe, "frame 20 | frame 21 | frame 22 | frame 23");
check("a canvas under a backdrop filter: every frame is limited damage",
  rows2.length >= 2 && rows2.filter((l) => /limited=1/.test(l) && /reason=damaged/.test(l)).length >= 2,
  JSON.stringify(rows2.slice(-3)));
// The filter samples the canvas, so the canvas is painted with the page, before it: no surface is
// drawn on its own over the filtered box.
const folded = rows2.filter((l) => /reason=damaged/.test(l))
  .map((l) => { const m = / surfaces=(\d+)/.exec(l); return m === null ? -1 : Number(m[1]); });
check("a canvas under a backdrop filter: the surface is painted with the page",
  folded.length >= 2 && folded.every((v) => v === 0), JSON.stringify(folded));
identity("backdrop", b.exe, "frame 23", b.dir, false);

const c = build(P3, S3);
const rows3 = reasons(c.exe, "frame 20 | frame 21 | frame 22 | frame 23 | frame 24");
check("text with a box moving every eighth frame: every frame is limited damage",
  rows3.length >= 3 && rows3.filter((l) => /limited=1/.test(l)).length >= 3, JSON.stringify(rows3.slice(-3)));
identity("moved-box", c.exe, "frame 24", c.dir, true);

const d = build(P4, S4);
const rows4 = reasons(d.exe, "frame 20 | frame 21 | frame 22 | frame 23");
check("a plain box over a canvas: every frame is limited damage",
  rows4.length >= 2 && rows4.filter((l) => /limited=1/.test(l) && /reason=damaged/.test(l)).length >= 2,
  JSON.stringify(rows4.slice(-3)));
// The surface is painted with the page: the box over it is page damage, and a surface drawn on its
// own over that frame would erase the box. A kept surface here is a picture that changes.
const kept = rows4.filter((l) => /reason=damaged/.test(l))
  .map((l) => { const m = / surfaces=(\d+)/.exec(l); return m === null ? -1 : Number(m[1]); });
check("a plain box over a canvas: the surface is painted with the page",
  kept.length >= 2 && kept.every((v) => v === 0), JSON.stringify(kept));
identity("plain-overlap", d.exe, "frame 23", d.dir, false);

const e = build(P5, S5);
const rows5 = reasons(e.exe, "frame 20 | frame 21 | frame 22 | frame 23");
check("a static box over a canvas: every frame is limited damage",
  rows5.length >= 2 && rows5.filter((l) => /limited=1/.test(l) && /reason=damaged/.test(l)).length >= 2,
  JSON.stringify(rows5.slice(-3)));
// The box over the canvas survives only if the surface is painted in its place.
const covered = rows5.filter((l) => /reason=damaged/.test(l))
  .map((l) => { const m = / surfaces=(\d+)/.exec(l); return m === null ? -1 : Number(m[1]); });
check("a static box over a canvas: the surface is painted with the page",
  covered.length >= 2 && covered.every((v) => v === 0), JSON.stringify(covered));
identity("static-cover", e.exe, "frame 23", e.dir, false);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
