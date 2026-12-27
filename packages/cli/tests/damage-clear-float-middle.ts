// Damage-limited painting: a growing float moves the sibling that clears it, while the last
// sibling, which clears a taller float beside it, stays where it was. The first and last following
// boxes both stay, so a walk that reads only those two sees nothing move and leaves the box
// between them with its old pixels.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=320"><style>
html, body { margin: 0; background: #ffffff; }
/* A fixed-size panel: the change inside it must not relayout the page, so the frame can stay
   damage-limited instead of falling back to a full layout. */
#panel { position: absolute; left: 10px; top: 10px; width: 200px; height: 300px; background: #ffffff; }
/* The float #mid does not clear. It is taller than #grow grows here, so it holds the top of the
   last sibling where it is whatever #grow does. */
#tall { float: right; width: 40px; height: 200px; background: #00ffff; }
/* No border, padding or flow root: the float under it overflows the wrapper, so the wrapper's own
   box stays empty and the block after it does not move. */
#wrapper { width: 200px; }
#grow { float: left; width: 40px; height: 40px; background: #ff0000; }
/* The first following block: beside the float, so growing it leaves this box alone. */
#a { width: 200px; height: 20px; background: #0000ff; }
/* The box between two that stay: it clears the growing float, so it moves down. */
#mid { clear: left; width: 200px; height: 20px; background: #00aa00; }
/* The last following box: it clears both floats, and the taller one keeps it where it was. */
#last { clear: both; width: 200px; height: 20px; background: #ffaa00; }
</style></head><body>
<div id="panel"><div id="tall"></div><div id="wrapper"><div id="grow"></div></div><div id="a"></div><div id="mid"></div><div id="last"></div></div>
<script src="app.ts"></script>
</body></html>`;

// On the second frame the float grows by 100px. #wrapper, #a and #last keep their boxes; #mid
// clears the float, so it moves from y 50..70 to y 150..170.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  if (n === 2) {
    const grow = document.getElementById("grow") as HTMLElement;
    grow.style.height = "140px";
  }
  if (n < 6) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-clear-float-middle-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const steps = "frame 16 | frame 33 | frame 50 | frame 67 | frame 84 | frame 100";
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_INCREMENTAL_LAYOUT: "1",
    NATIVE_DAMAGE_STATS: "1",
    NATIVE_VERIFY_DAMAGE: "1",
  },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const frames: number[][][] = [];
const verify: { bad: number; rects: number; frame: number }[] = [];
for (const line of r.stderr.split("\n")) {
  const m = /^native: damage rects (.+)$/.exec(line);
  if (m !== null) frames.push(m[1].split(";").map((rect) => rect.split(",").map(Number)));
  const v = /^native: damage verify mismatched=(\d+) rects=(\d+) frame=(\d+)$/.exec(line);
  if (v !== null) verify.push({ bad: Number(v[1]), rects: Number(v[2]), frame: Number(v[3]) });
}

// The same build draws the page once whole, for the boxes' places after the change: the damage
// above says what was repainted, this says what the page holds. Neither the frame's damage nor the
// verify pass reads the page's layout, so the shape this test describes is read here.
const png = join(dir, "page.png");
const s = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_INCREMENTAL_LAYOUT: "1", NATIVE_SNAPSHOT: png },
});
if (s.status !== 0) throw new Error(`snapshot failed\n${s.stderr}`);
const img = decodePng(png);
const scale = img.w / 400;
function colorAt(x: number, y: number): [number, number, number] {
  const i = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
}
function isColor(x: number, y: number, want: [number, number, number]): boolean {
  const got = colorAt(x, y);
  return Math.abs(got[0] - want[0]) <= 2 && Math.abs(got[1] - want[1]) <= 2 && Math.abs(got[2] - want[2]) <= 2;
}

// Row by row, at x 150: #a 10..30, the strip #mid left 50..70, #mid now 150..170, #last 210..230.
check("the page holds #a where it was", isColor(150, 20, [0x00, 0x00, 0xff]), `${colorAt(150, 20)}`);
check("the middle sibling cleared the grown float", isColor(150, 160, [0x00, 0xaa, 0x00]), `${colorAt(150, 160)}`);
check("the strip the middle sibling left is clear", isColor(150, 60, [0xff, 0xff, 0xff]), `${colorAt(150, 60)}`);
check("the last sibling stayed where the taller float holds it", isColor(150, 220, [0xff, 0xaa, 0x00]), `${colorAt(150, 220)}`);

function covers(rect: number[], x: number, y: number): boolean {
  return x >= rect[0] && x <= rect[0] + rect[2] && y >= rect[1] && y <= rect[1] + rect[3];
}

// The float's own damage covers x 0..74 and y 0..174 with its slack: only the box that holds the
// moved sibling can cover its new place and the strip it left behind.
const last = frames[frames.length - 1] ?? [];
const midNew = [150, 160];
const midOld = [150, 60];
check("the float's growth stayed damage-limited", frames.length > 0, `${frames.length} damaged frames`);
check("the damage reaches the sibling the float's growth cleared",
  last.some((rect) => covers(rect, midNew[0], midNew[1])),
  `damage ${JSON.stringify(last)}, #mid at ${JSON.stringify(midNew)}`);
check("the damage reaches the strip the cleared sibling left behind",
  last.some((rect) => covers(rect, midOld[0], midOld[1])),
  `damage ${JSON.stringify(last)}, old #mid at ${JSON.stringify(midOld)}`);
check("the verify pass ran", verify.length > 0, `${verify.length} verifications`);
check("damaged frames match the full repaint", verify.every((v) => v.bad === 0),
  JSON.stringify(verify.filter((v) => v.bad > 0).slice(0, 5)));
check("nothing outside the damage is left stale", verify.every((v) => v.frame === 0),
  JSON.stringify(verify.filter((v) => v.frame > 0).slice(0, 5)));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
