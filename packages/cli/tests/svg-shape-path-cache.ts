// The parsed-path cache has to treat an attribute that is present and empty as different from one
// that is absent: an empty rx is auto, and the path builder reads the two differently. A rect with
// ry alone draws rounded corners; setting rx="" must square them on the next paint, and removing
// rx entirely must bring the rounding back. Each toggled page is compared, pixel for pixel, with
// the same final attributes painted in one go.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const STEPS = "frame 0 | frame 16 | frame 32 | frame 48 | frame 64";

const page = (rect: string): string => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=200, height=160">
<style>
body { margin: 0; background: #ffffff; }
svg { position: absolute; left: 0; top: 0; width: 200px; height: 160px; }
</style></head><body>
<svg viewBox="0 0 200 160"><rect id="r" x="20" y="20" width="60" height="50" fill="#2563eb" ${rect}/></svg>
<script src="app.ts"></script>
</body></html>`;

const app = (change: string): string => `const r = document.getElementById("r")!;
let n = 0;
function tick(): void {
  n++;
  if (n === 2) { ${change} }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

function shot(html: string, script: string, tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "native-shape-cache-" + tag + "-"));
  writeFileSync(join(dir, "index.html"), html);
  writeFileSync(join(dir, "app.ts"), script);
  const exe = join(dir, "app");
  const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (built.status !== 0) {
    console.error(built.stdout + built.stderr);
    process.exit(1);
  }
  const out = join(dir, "shot.png");
  const run = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env as Record<string, string>, NATIVE_STEPS: STEPS, NATIVE_SNAPSHOT: out },
  });
  if (run.status !== 0) {
    console.error(run.stdout + run.stderr);
    process.exit(1);
  }
  return out;
}

const idle = `function tick(): void { requestAnimationFrame(tick); }\nrequestAnimationFrame(tick);`;

// The same final attributes, painted in one pass: the reference.
const roundPng = shot(page(`ry="8"`), idle, "round");
const squarePng = shot(page(`ry="8" rx=""`), idle, "square");

function diff(aPng: string, bPng: string): { n: number; worst: number; first: string } {
  const a = decodePng(aPng), b = decodePng(bPng);
  if (a.w !== b.w || a.h !== b.h) return { n: -1, worst: -1, first: `${a.w}x${a.h} vs ${b.w}x${b.h}` };
  let n = 0, worst = 0, first = "";
  for (let i = 0; i < a.rgba.length; i++) {
    const d = Math.abs(a.rgba[i] - b.rgba[i]);
    if (d > 0) {
      if (first === "") first = `${(i >> 2) % a.w},${Math.floor((i >> 2) / a.w)}`;
      n++;
      if (d > worst) worst = d;
    }
  }
  return { n, worst, first };
}

/** The pixel at a CSS position, composited over white. */
function at(png: string, x: number, y: number): number[] {
  const img = decodePng(png);
  const dpr = img.w / 200;
  const i = (Math.round(y * dpr) * img.w + Math.round(x * dpr)) * 4;
  const a = img.rgba[i + 3];
  return [0, 1, 2].map((c) => Math.round((img.rgba[i + c] * a + 255 * (255 - a)) / 255));
}

// The case has to be worth testing: the rounded corner shows the background, the square one the fill.
ok("the rounded reference leaves the corner to the background", at(roundPng, 21, 21)[2] > 240, at(roundPng, 21, 21).join(","));
const sq = at(squarePng, 21, 21);
ok("the empty-rx reference fills the corner", sq[2] > 200 && sq[0] < 120, sq.join(","));

const squareAgain = shot(page(`ry="8"`), app(`r.setAttribute("rx", "");`), "to-empty");
const d1 = diff(squareAgain, squarePng);
ok("an empty rx added after a paint squares the corners", d1.n === 0, `${d1.n} channels differ, worst ${d1.worst}, first at ${d1.first}`);

const roundAgain = shot(page(`ry="8" rx=""`), app(`r.removeAttribute("rx");`), "to-absent");
const d2 = diff(roundAgain, roundPng);
ok("rx removed after a paint rounds the corners again", d2.n === 0, `${d2.n} channels differ, worst ${d2.worst}, first at ${d2.first}`);

if (failed > 0) process.exit(1);
