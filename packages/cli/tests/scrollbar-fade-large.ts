// A scroll container that fills most of the window must not turn scroll damage or a fading
// scrollbar into a page repaint. The bar's fade, and the scrollport a scroll paints when the
// retained list can't be composited, are regions the frame names itself: the painter clips them
// and walks past the boxes outside them. Treating a region covering more than 60% of the window
// as "paint the whole page" walked every offscreen box of a long list — a page of 3,000 boxes
// took about a second per frame. The frames below must stay damage-limited.
//   node tests/scrollbar-fade-large.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-fade-large-"));
// The pane takes 90% of an 800x600 window: well past the area a changed-box damage may spread
// to before the painter used to record the whole page instead.
const rows = Array.from({ length: 300 }, (_, i) => `<div class="row" id="row${i + 1}">Row ${i + 1}</div>`).join("");
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>fade-large</title>
<style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 system-ui; }
#pane { position: absolute; left: 0; top: 0; width: 100%; height: 90%; overflow-y: auto; }
.row { height: 20px; padding: 0 6px; }
.row:hover { background: #eeeeee; }
</style>
</head><body>
<div id="pane">${rows}</div>
<script type="module" src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), "");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

// Scroll, let the bar fade on the wall clock, then hover a row (a damage-limited paint whose list
// can't be composited) before a second scroll: that scroll paints its scrollport as a region.
const steps = "frame 16 | wheel #pane 300 | frame 16 | wait 1200 | frame 16 | hover #row20 | frame 16 | wheel #pane 300 | frame 16";
const run = spawnSync(exe, [], {
  encoding: "utf8",
  // No compositor: a headless run has no retained picture to patch, so a region-only frame would
  // fall back to a full paint whatever this change does. The damage decisions are the subject.
  // #1050 paints the page whole on a host with no picture to patch a damaged list into, so the
  // stats name the whole paint. What these check is the damage decision, which
  // NATIVE_VERIFY_DAMAGE still records and reports (paintRootDamage).
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_INCREMENTAL_LAYOUT: "1", NATIVE_COMPOSITOR: "0", NATIVE_VERIFY_DAMAGE: "1", NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" },
});
if (run.status !== 0) {
  console.error(run.stderr);
  process.exit(1);
}

const stderr = String(run.stderr);
ok("no frame repainted the whole page", !/reason=too-big/.test(stderr),
  (stderr.split("\n").find((l) => l.includes("reason=too-big")) ?? "").trim());

// Damage lines follow their frame line; area=0 is an idle frame that painted nothing.
const painted = stderr.split("\n").filter((l) => /^native: damage /.test(l) && !/ area=0$/.test(l));
const limited = painted.filter((l) => / limited=1 /.test(l));
const areas = limited.map((l) => Number(/ area=(\d+)/.exec(l)?.[1] ?? "0"));
ok("the scroll and the fade painted", painted.length >= 2, `${painted.length} painted frame(s)`);
ok("at least the fade and the region scroll were damage-limited", limited.length >= 2, `${limited.length} limited`);
// The bar's strip is a few pixels wide; a fade that damages the box would name a region the
// size of the pane, and the old code escalated that to a whole-page paint.
ok("the fade damaged only the bar's strip", areas.some((a) => a > 0 && a < 10000), areas.join(","));
// The pane is 90% of the window: a scroll that can't composite names a region that large, and it
// has to stay damage-limited instead of turning into a full paint (the frame the bug was in).
ok("a window-sized scroll region stayed damage-limited", areas.some((a) => a >= 100000), areas.join(","));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
