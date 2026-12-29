// Damage-limited painting: a last child's bottom margin collapses out through its wrapper, so the
// boxes after the wrapper move down while the wrapper keeps the box it had. The walk up from the
// changed box has to notice the box that moved — comparing the wrapper's own bounds says nothing
// moved, and the moved sibling keeps stale pixels.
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
/* No padding or border on the bottom edge: #last's bottom margin collapses out through it, so the
   wrapper's own box stays the same size and only the boxes after it move. */
#wrapper { width: 200px; }
#last { width: 200px; height: 30px; background: #ff0000; }
#after { width: 200px; height: 30px; background: #00aa00; }
</style></head><body>
<div id="panel"><div id="wrapper"><div id="last"></div></div><div id="after"></div></div>
<script src="app.ts"></script>
</body></html>`;

// On the second frame #last's bottom margin grows by 40px. It collapses with #wrapper's, so
// #wrapper keeps its 30px box and #after moves from y 40..70 to y 80..110.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  if (n === 2) {
    const last = document.getElementById("last") as HTMLElement;
    last.style.marginBottom = "40px";
  }
  if (n < 6) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-collapsed-margin-"));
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

// #panel is at (10,10) and #last is 30px tall, so #after sits at y 40..70 and, once the margin
// collapses out through #wrapper, at y 80..110. #last's own damage reaches 24px past its box, to
// y 64, so only the box that holds the moved sibling can cover its new place.
const afterNew = [110, 95];
const last = frames[frames.length - 1] ?? [];
check("the collapsed margin stayed damage-limited", frames.length > 0,
  `${frames.length} damaged frames`);
check("the damage reaches the sibling the collapsed margin moved",
  last.some((rect) => covers(rect, afterNew[0], afterNew[1])),
  `damage ${JSON.stringify(last)}, #after at ${JSON.stringify(afterNew)}`);
check("the verify pass ran", verify.length > 0, `${verify.length} verifications`);
check("damaged frames match the full repaint", verify.every((v) => v.bad === 0),
  JSON.stringify(verify.filter((v) => v.bad > 0).slice(0, 5)));
check("nothing outside the damage is left stale", verify.every((v) => v.frame === 0),
  JSON.stringify(verify.filter((v) => v.frame > 0).slice(0, 5)));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
