// A damaged frame paints only the runs the damage reaches. A page of static text beside a column
// that changes every frame must not re-hand the untouched column's runs to the host, and the
// damaged frame must still be pixel-exact against a full paint of the same page (NATIVE_VERIFY_DAMAGE
// has the host compare them).
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const rows = Array.from({ length: 30 }, (_, i) =>
  `<div class="row">${Array.from({ length: 20 }, (_, j) => `<span>w${(i * 7 + j) % 10}</span>`).join("")}</div>`).join("");
const dir = mkdtempSync(join(tmpdir(), "native-paint-damage-runs-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=640, height=420">
<style>
body { margin: 0; background: #101014; color: #d8d8dc; font: 12px/1.4 monospace; }
#left { position: absolute; left: 8px; top: 8px; width: 400px; height: 400px; overflow: hidden; }
#right { position: absolute; left: 424px; top: 8px; width: 200px; height: 400px; }
#n { font-size: 18px; }
#sc { position: absolute; left: 424px; top: 200px; width: 200px; height: 140px; overflow: auto; }
.srow { height: 20px; white-space: pre; }
</style></head><body>
<div id="left">${rows}</div>
<div id="right"><div id="n">0</div></div>
<div id="sc">${Array.from({ length: 30 }, (_, i) => i === 6 ? `<div class="srow" id="cs">sc 0</div>` : `<div class="srow">scrolled row ${i}</div>`).join("")}</div>
<script type="module" src="app.ts"></script>
</body></html>`);
// The right column and a row inside a scrolled container change every frame; the rows around them
// and the left column never do. The scrolled row sits 80 px below its painted place, so a run test
// that forgets the container's scroll skips the rows beside the damage and the damage fill erases
// them.
writeFileSync(join(dir, "app.ts"), `const n = document.getElementById("n")!;
const sc = document.getElementById("sc")!;
const cs = document.getElementById("cs")!;
sc.scrollTop = 80;
let k = 0;
function tick(): void {
  n.textContent = "frame " + String(k);
  cs.textContent = "sc " + String(k++);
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

/** Runs the app for `ms` milliseconds and answers what it printed. The page animates on its own
 *  clock, so the run is real time, as a window's would be. */
function run(extra: Record<string, string>, ms: number, tag: string): string {
  const log = join(dir, `log-${tag}`);
  const fd = openSync(log, "w");
  const child = spawn(exe, [], {
    stdio: ["ignore", fd, fd],
    env: { ...process.env, NATIVE_FRAME_TIMES: "1", ...extra },
  });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  child.kill("SIGKILL");
  return readFileSync(log, "utf8");
}

/** The commands each painted frame's list held, from the frame lines ("cmds=N"). */
function frameCommands(err: string): number[] {
  const out: number[] = [];
  for (const line of err.split("\n")) {
    const m = /native: frame \d+ .* cmds=(\d+)/.exec(line);
    if (m !== null && Number(m[1]) > 0) out.push(Number(m[1]));
  }
  return out;
}

const damaged = run({ NATIVE_VERIFY_DAMAGE: "1" }, 6000, "damaged");
const whole = run({ NATIVE_DAMAGE: "0" }, 6000, "whole");

// The host compares every damaged paint with a full paint of the same frame, inside the damaged
// rectangles: not one pixel may differ.
const verify = damaged.split("\n").filter((l) => l.includes("native: damage verify mismatched="));
const bad = verify.filter((l) => !l.includes("mismatched=0 rects="));
ok("the host verified damaged frames against full paints", verify.length > 0, `${verify.length} verified`);
ok("no damaged frame differs from its full paint", bad.length === 0, bad.slice(0, 2).join(" | "));

// The static column's runs stay out of the damaged list: its frames carry far fewer commands than
// a full frame of the same page.
const dCmds = frameCommands(damaged).sort((a, b) => a - b);
const wCmds = frameCommands(whole).sort((a, b) => a - b);
const dMedian = dCmds[Math.floor(dCmds.length / 2)] ?? 0;
const wMedian = wCmds[Math.floor(wCmds.length / 2)] ?? 0;
ok("the damaged frames record fewer commands than full frames", dMedian * 2 < wMedian,
  `damaged ${dMedian} (${dCmds.length} frames) vs full ${wMedian} (${wCmds.length} frames)`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
