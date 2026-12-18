// Damage-limited painting across frames: a box grows (one damaged frame), then shrinks back to the
// place and size the last full paint recorded (another damaged frame). The boxes after it move
// again, and the ones the growth painted where the shrink no longer draws hold stale pixels unless
// the shrink frame's damage reaches them.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
html, body { margin: 0; background: #ffffff; }
/* A fixed-size panel: the growth inside it must not relayout the page, so the frames can stay
   damage-limited instead of falling back to a full layout. */
#panel { position: absolute; left: 10px; top: 10px; width: 200px; height: 380px; background: #ffffff; }
/* The growth is the nested box's; the padding under it carries #after down with it. */
#inner { width: 200px; padding-bottom: 40px; }
#grow { width: 200px; height: 30px; background: #ff0000; }
#after { width: 200px; height: 30px; background: #00aa00; }
</style></head><body>
<div id="panel"><div id="inner"><div id="grow"></div></div><div id="after"></div></div>
<script src="app.ts"></script>
</body></html>`;

// #grow grows by 40px on frame 2 — #inner grows with it and #after moves down to y 119..149 —
// and shrinks back on frame 4, so #after returns to y 79..109 and everything below that, down to
// where the growth left it, keeps the growth frame's pixels until something repaints it.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  const grow = document.getElementById("grow") as HTMLElement;
  if (n === 2) grow.style.height = "70px";
  if (n === 4) grow.style.height = "30px";
  if (n < 8) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-nested-resize-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const steps = "frame 16 | frame 33 | frame 50 | frame 67 | frame 84 | frame 100 | frame 116 | frame 132";
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_INCREMENTAL_LAYOUT: "1",
    NATIVE_DAMAGE_STATS: "1",
  },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const frames: number[][][] = [];
for (const line of r.stderr.split("\n")) {
  const m = /^native: damage rects (.+)$/.exec(line);
  if (m === null) continue;
  frames.push(m[1].split(";").map((rect) => rect.split(",").map(Number)));
}

function covers(rect: number[], x: number, y: number): boolean {
  return x >= rect[0] && x <= rect[0] + rect[2] && y >= rect[1] && y <= rect[1] + rect[3];
}

// The growth painted #after at y 119..149; after the shrink it is at y 79..109, and the strip the
// growth left behind (y 130..149) holds nothing but old pixels now. That strip is past the
// grown box's own damage (which reaches 24px below it, to y 133), so only the box that grew and
// shrank — #inner — can carry it into the damage.
const stale = [110, 145];
const last = frames[frames.length - 1] ?? [];
check("the growth and the shrink stayed damage-limited", frames.length >= 2,
  `${frames.length} damaged frames`);
check("the shrink's damage reaches what the growth painted below the box",
  last.some((rect) => covers(rect, stale[0], stale[1])),
  `damage ${JSON.stringify(frames)}, stale strip at ${JSON.stringify(stale)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
