// An inline write of a paint-only, non-inherited property (opacity, z-index, a transform the
// element already had) restyles the element alone: no descendant's style can depend on it, no box
// moves, so the frame runs no layout and restyles one element per write. A page whose rules test
// the style attribute is the exception: there the write changes which rules match and takes the
// ordinary path.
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

function build(page: string, script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "native-paint-only-"));
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  return exe;
}

function frames(exe: string, steps: string): { styled: number[]; laidOut: number[]; out: string; err: string } {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: steps, NATIVE_FRAME_TIMES: "1" },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  const styled: number[] = [];
  const laidOut: number[] = [];
  for (const line of r.stderr.split("\n")) {
    const m = /^native: frame .* styled=(\d+) laidOut=(\d+)/.exec(line);
    if (m !== null) {
      styled.push(Number(m[1]));
      laidOut.push(Number(m[2]));
    }
  }
  return { styled, laidOut, out: r.stdout, err: r.stderr };
}

// A box with sixty descendants, and a marker that changes so the frames are not idle.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#box { position: absolute; left: 10px; top: 10px; width: 200px; height: 200px; background: #3366cc; }
#box span { color: #ff0000; font: 10px/1.2 sans-serif; }
#m { position: absolute; left: 300px; top: 20px; width: 10px; height: 10px; background: #000000; }
</style></head><body><div id="box">${"<span>x</span>".repeat(60)}</div><div id="m"></div>
<script src="app.ts"></script></body></html>`;

const SCRIPT = `
const box = document.getElementById("box") as HTMLElement;
const m = document.getElementById("m") as HTMLElement;
const first = box.querySelector("span") as HTMLElement;
let n = 0;
function tick(): void {
  n++;
  box.style.opacity = (n % 2 === 0 ? "0.99" : "0.98");
  box.style.zIndex = String(10 + (n % 3));
  m.style.left = (300 + (n % 2)) + "px";
  console.log("desc " + getComputedStyle(first).color);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const exe = build(PAGE, SCRIPT);
const f = frames(exe, "frame 20 | frame 21 | frame 22 | frame 23");
const log = f.out + f.err;
check("the writes ran styles", f.styled.length >= 3, `${f.styled.length} frames`);
check("a descendant's style does not follow the element's writes",
  log.includes("desc rgb(255, 0, 0)") && !/desc rgb\((?!255, 0, 0\))/.test(log),
  log.split("\n").filter((l) => l.startsWith("desc")).slice(-2).join(" | "));
check("an opacity or z-index write restyles one element, not its subtree",
  f.styled.slice(1).every((n) => n <= 12), JSON.stringify(f.styled.slice(1)));
check("an opacity or z-index write runs no layout",
  f.laidOut.slice(1).every((n) => n === 0), JSON.stringify(f.laidOut.slice(1)));

// A [style] rule: the same write changes which rules match, so the element's painted colour has to
// follow it (the ordinary path), and the descendant still inherits its own colour.
const PAGE2 = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; background: #ffffff; }
#box { position: absolute; left: 10px; top: 10px; width: 100px; height: 100px; color: #ff0000; background: #3366cc; }
#box[style] { color: #00ff00; }
#box span { font: 10px/1.2 sans-serif; }
</style></head><body><div id="box"><span>x</span></div><script src="app.ts"></script></body></html>`;
const SCRIPT2 = `
const box = document.getElementById("box") as HTMLElement;
const first = box.querySelector("span") as HTMLElement;
let n = 0;
function tick(): void {
  n++;
  box.style.opacity = (n % 2 === 0 ? "0.9" : "0.8");
  console.log("box color=" + getComputedStyle(box).color + " span=" + getComputedStyle(first).color);
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;
const exe2 = build(PAGE2, SCRIPT2);
const f2 = frames(exe2, "frame 20 | frame 21 | frame 22");
const log2 = f2.out + f2.err;
check("a [style] rule sees the write", /box color=rgb\(0, 255, 0\)/.test(log2),
  log2.split("\n").filter((l) => l.includes("box color")).slice(-1).join(""));

// A transform the box already had is paint-only too, and its computed matrix is what the frame
// reads: the compositor, the ordinary style path and a full paint have to put the box in the same
// place. Before the fast path resolved the element's own style first, the compositor arm drew the
// box untransformed.
const PAGE3 = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=120"><style>
html, body { margin: 0; background: #ffffff; }
#mover { position: absolute; left: 20px; top: 20px; width: 40px; height: 40px; background: #cc0000;
         transform: translateX(0px); }
</style></head><body><div id="mover"></div><script src="app.ts"></script></body></html>`;
const SCRIPT3 = `
const mover = document.getElementById("mover") as HTMLElement;
let n = 0;
function tick(): void {
  n++;
  mover.style.transform = "translateX(" + (n % 2 === 0 ? 0 : 80) + "px)";
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;
const exe3 = build(PAGE3, SCRIPT3);
function snap(extra: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "native-paint-only-snap-"));
  const out = join(dir, "s.png");
  const r = spawnSync(exe3, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: "frame 21", NATIVE_SNAPSHOT: out, ...extra },
  });
  if (r.status !== 0) throw new Error(`snapshot failed\n${r.stderr}`);
  return out;
}
const compositor = decodePng(snap({}));
const ordinary = decodePng(snap({ NATIVE_STYLE_COMPOSITOR: "0" }));
const full = decodePng(snap({ NATIVE_DAMAGE: "0" }));
function at(img: { w: number; rgba: Uint8Array }, x: number, y: number): number[] {
  const scale = img.w / 200;
  const i = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2], img.rgba[i + 3]];
}
const moved = at(compositor, 120, 40);
check("a composited transform write moves the box", moved[0] > 180 && moved[1] < 60, `${moved}`);
const left = at(compositor, 40, 40);
check("a composited transform write leaves the old place", left[0] > 240 && left[1] > 240, `${left}`);
let differs = 0;
for (let i = 0; i < compositor.rgba.length; i += 4) {
  for (let k = 0; k < 4; k++) {
    if (compositor.rgba[i + k] !== ordinary.rgba[i + k] || compositor.rgba[i + k] !== full.rgba[i + k]) { differs++; break; }
  }
}
check("compositor, ordinary style path and full paint agree on a transform write", differs === 0, `${differs} pixels differ`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
