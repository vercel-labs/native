// Damage-limited painting: a float grows inside a wrapper that keeps its own box, so the block
// after the wrapper stays where it was and the sibling that clears the float moves. The walk up
// from the change has to look past the first following box to the last one, or the cleared
// sibling keeps its old pixels.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=320"><style>
html, body { margin: 0; background: #ffffff; }
/* A fixed-size panel: the change inside it must not relayout the page, so the frame can stay
   damage-limited instead of falling back to a full layout. */
#panel { position: absolute; left: 10px; top: 10px; width: 200px; height: 300px; background: #ffffff; }
/* No border, padding or flow root: the float under it overflows the wrapper, so the wrapper's own
   box stays empty and the block after it does not move. */
#wrapper { width: 200px; }
#grow { float: left; width: 40px; height: 30px; background: #ff0000; }
/* The first following block: beside the float, so growing it leaves this box alone. */
#a { width: 200px; height: 20px; background: #0000ff; }
/* The later sibling that clears the float, so it moves down when the float grows. */
#b { clear: both; width: 200px; height: 20px; background: #00aa00; }
</style></head><body>
<div id="panel"><div id="wrapper"><div id="grow"></div></div><div id="a"></div><div id="b"></div></div>
<script src="app.ts"></script>
</body></html>`;

// On the second frame the float grows by 100px. #wrapper and #a keep their boxes; #b clears the
// float, so it moves from y 40..60 to y 140..160.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  if (n === 2) {
    const grow = document.getElementById("grow") as HTMLElement;
    grow.style.height = "130px";
  }
  if (n < 6) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-clear-float-"));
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

function covers(rect: number[], x: number, y: number): boolean {
  return x >= rect[0] && x <= rect[0] + rect[2] && y >= rect[1] && y <= rect[1] + rect[3];
}

// The float's own damage covers x 9..41, and #b spans x 10..210 at y 140..160: only the box that
// holds the moved sibling can cover its new place and the strip it left behind.
const last = frames[frames.length - 1] ?? [];
const bNew = [150, 150];
const bOld = [150, 50];
check("the float's growth stayed damage-limited", frames.length > 0, `${frames.length} damaged frames`);
check("the damage reaches the sibling the float's growth cleared",
  last.some((rect) => covers(rect, bNew[0], bNew[1])),
  `damage ${JSON.stringify(last)}, #b at ${JSON.stringify(bNew)}`);
check("the damage reaches the strip the cleared sibling left behind",
  last.some((rect) => covers(rect, bOld[0], bOld[1])),
  `damage ${JSON.stringify(last)}, old #b at ${JSON.stringify(bOld)}`);
check("the verify pass ran", verify.length > 0, `${verify.length} verifications`);
check("damaged frames match the full repaint", verify.every((v) => v.bad === 0),
  JSON.stringify(verify.filter((v) => v.bad > 0).slice(0, 5)));
check("nothing outside the damage is left stale", verify.every((v) => v.frame === 0),
  JSON.stringify(verify.filter((v) => v.frame > 0).slice(0, 5)));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
