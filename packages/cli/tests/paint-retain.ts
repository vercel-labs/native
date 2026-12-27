// A frame appends the command range of every box whose painting hasn't changed since the list the
// host still holds, and walks the rest. This runs a page a script changes every frame — a colour,
// a text run, a box that moves its sibling, a scroll offset — with and without the retained
// ranges, and compares the composited frames: every changed box must have been walked, every
// unchanged one replayed, and the pixels must be the same either way.
//
// A snapshot step ends the run, so each picture is its own run, stepped to the same frame; the
// page reads the frame's timestamp rather than counting its calls, so a run that stops at a frame
// shows what a longer run showed at that frame.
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

const rows = Array.from({ length: 30 }, (_, i) =>
  `<div class="row"><span>row ${i}</span><span>one</span><span>two</span></div>`).join("");
const srows = Array.from({ length: 40 }, (_, i) => `<div class="srow">line ${i}</div>`).join("");
const dir = mkdtempSync(join(tmpdir(), "native-paint-retain-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=240">
<style>
body { margin: 0; background: #101014; color: #d8d8dc; font: 12px/1.4 monospace; }
#list { position: absolute; left: 6px; top: 6px; width: 170px; height: 228px; overflow: hidden; }
#a { position: absolute; left: 190px; top: 6px; width: 60px; height: 40px; background: #2a7cff; }
#t { position: absolute; left: 190px; top: 54px; width: 120px; height: 16px; }
#flow { position: absolute; left: 190px; top: 78px; width: 120px; height: 20px; white-space: nowrap; }
#c { display: inline-block; width: 20px; height: 20px; background: #6dffb0; }
#d { display: inline-block; width: 20px; height: 20px; background: #ffd166; }
#s { position: absolute; left: 190px; top: 108px; width: 120px; height: 126px; overflow: auto; }
</style></head><body>
<div id="list">${rows}</div>
<div id="a"></div><div id="t"></div>
<div id="flow"><div id="c"></div><div id="d"></div></div>
<div id="s">${srows}</div>
<script type="module" src="app.ts"></script>
</body></html>`);
// Every frame moves one box's paint, one run of text, one sibling's place and one scroll offset,
// all from the frame's own timestamp so any run stopping at frame N shows the same page.
writeFileSync(join(dir, "app.ts"), `const a = document.getElementById("a")!;
const c = document.getElementById("c")!;
const t = document.getElementById("t")!;
const s = document.getElementById("s")!;
function tick(time: number): void {
  const n = Math.floor(time / 3);
  a.style.background = n % 2 === 0 ? "#2a7cff" : "#ff3b30";
  c.style.marginLeft = n % 3 === 0 ? "16px" : "0px";
  t.textContent = "step " + n;
  s.scrollTop = (n % 5) * 9;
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

function run(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_FRAME_TIMES: "1", ...extra },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return r.stderr;
}

/** How many boxes the run replayed and how many commands it appended, over the whole run. */
function replayCounts(err: string): [number, number, number] {
  let boxes = 0, cmds = 0, frames = 0;
  for (const line of err.split("\n")) {
    const b = / replayed=(\d+)/.exec(line);
    const c = / replaycmds=(\d+)/.exec(line);
    if (b !== null) boxes += Number(b[1]);
    if (c !== null) cmds += Number(c[1]);
    if (line.startsWith("native: frame ")) frames++;
  }
  return [boxes, cmds, frames];
}

function diff(a: Image, b: Image): number {
  let differing = 0;
  const n = Math.min(a.rgba.length, b.rgba.length);
  for (let i = 0; i < n; i += 4) {
    const d = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
      Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
    );
    if (d > 1) differing++;
  }
  return differing;
}

// The frames each picture is taken at, and the steps that reach it as a run longer than it went.
const shots: Array<[string, string]> = [
  ["3", "frame 3"],
  ["6", "frame 3 | frame 6"],
  ["9", "frame 3 | frame 6 | frame 9"],
];
for (const mode of ["damage", "whole"]) {
  const damage: Record<string, string> = mode === "whole" ? { NATIVE_DAMAGE: "0" } : {};
  const pictures: Record<string, [Image, Image]> = {};
  let plainBoxes = 0, boxes = 0, cmds = 0, frames = 0;
  for (const [tag, steps] of shots) {
    const plainPng = join(dir, `plain-${mode}-${tag}.png`);
    const retainPng = join(dir, `retain-${mode}-${tag}.png`);
    const plainErr = run({ ...damage, NATIVE_RETAIN: "0", NATIVE_STEPS: `${steps} | snapshotcomposited ${plainPng}` });
    const retainErr = run({ ...damage, NATIVE_STEPS: `${steps} | snapshotcomposited ${retainPng}` });
    plainBoxes += replayCounts(plainErr)[0];
    const [b, c, f] = replayCounts(retainErr);
    boxes += b;
    cmds += c;
    frames += f;
    pictures[tag] = [decodePng(plainPng), decodePng(retainPng)];
  }
  ok(`${mode}: the runs without retained ranges replay nothing`, plainBoxes === 0, `${plainBoxes} boxes`);
  if (mode === "whole") {
    // Every frame here is a full paint, so the frames after the first have clean boxes to append.
    ok(`${mode}: the runs with retained ranges replayed boxes`, boxes > 0,
      `${boxes} boxes, ${cmds} commands, ${frames} frames`);
  }
  for (const [tag] of shots) {
    const [p, r] = pictures[tag];
    ok(`${mode}: frame ${tag} is the same with and without retained ranges`,
      p.w === r.w && p.h === r.h && diff(p, r) === 0,
      `${p.w}x${p.h} vs ${r.w}x${r.h}, ${diff(p, r)} pixels differ`);
  }
  // The page really moved: a first and last picture that matched each other would make the
  // comparisons above pass for nothing.
  ok(`${mode}: the page changed between the first and last picture`, diff(pictures["3"][0], pictures["9"][0]) > 100,
    `${diff(pictures["3"][0], pictures["9"][0])} pixels differ`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
