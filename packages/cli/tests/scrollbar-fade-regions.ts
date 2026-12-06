// Where a scrollbar's fade/show presents pixels. Four cases the damage rectangles have to get
// right, each checked against Chrome's overlay-scrollbar behaviour:
//
//  - a scaled scroll container shows its bar where the transform puts it, so its strip is the
//    rendered thumb's, not the untransformed layout box's;
//  - the viewport scrollbar sits at the window's edge even when the root element has a border;
//  - `overflow: scroll` keeps its bar permanently, so a scroll's fade must not hide it;
//  - after a bar painted visible fades through the compositor, a later composited scroll shows it
//    again (the recorded state has to follow the pixels).
//
// The frame-timing damage line carries the rectangles (`region=x,y,w,h;…`), so the test reads the
// regions the runtime actually names instead of guessing pixels.
//   node tests/scrollbar-fade-regions.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-fade-regions-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>fade regions</title>
<style>
html { border: 16px solid #2277ff; }
body { margin: 0; background: #ffffff; font: 13px/1.4 system-ui; height: 2400px; }
#scaled { position: fixed; left: 40px; top: 40px; width: 160px; height: 200px;
  transform: scale(1.5); transform-origin: 0 0; overflow-y: auto; }
#always { position: fixed; left: 300px; top: 40px; width: 160px; height: 200px; overflow: scroll; }
#plain { position: fixed; left: 520px; top: 40px; width: 160px; height: 200px; overflow-y: auto; }
#filler { position: fixed; left: 700px; top: 40px; width: 60px; height: 200px; }
.row { height: 20px; }
</style>
</head><body>
<div id="scaled"></div><div id="always"></div><div id="plain"></div><div id="filler"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `for (const id of ["scaled", "always", "plain"]) {
  const el = document.getElementById(id)!;
  for (let i = 0; i < 100; i++) {
    const row = document.createElement("div");
    row.className = "row";
    row.textContent = id + " " + String(i + 1);
    el.appendChild(row);
  }
}
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

interface Rect { x: number; y: number; w: number; h: number }

function run(steps: string): Rect[] {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    // #1050 paints the page whole on a host with no picture to patch a damaged list into, so the
  // stats name the whole paint. What these check is the damage decision, which
  // NATIVE_VERIFY_DAMAGE still records and reports (paintRootDamage).
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_VERIFY_DAMAGE: "1", NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  const rects: Rect[] = [];
  for (const line of String(r.stderr).split("\n")) {
    const m = / region=([^ ]+)$/.exec(line);
    if (m === null) continue;
    for (const part of m[1].split(";")) {
      const v = part.split(",").map(Number);
      if (v.length === 4) rects.push({ x: v[0], y: v[1], w: v[2], h: v[3] });
    }
  }
  return rects;
}

/** Rects shaped like an overlay bar's strip: the given width, and an x inside the range. */
function strips(rects: Rect[], minX: number, maxX: number, minW: number, maxW: number): Rect[] {
  return rects.filter((r) => r.x >= minX && r.x <= maxX && r.w >= minW && r.w <= maxW);
}

// 1. Transformed scroller: bar at 40px + 151px * 1.5 = 266.5px (9px wide at 1.5x), never at the
//    untransformed 191px.
const scaled = run("wheel #scaled 200 | frame 16 | frame 16");
ok("a scaled scroller's bar strip follows its transform",
  strips(scaled, 250, 290, 12, 40).length > 0 && strips(scaled, 180, 205, 4, 8).length === 0,
  scaled.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join(" | "));

// 2. Bordered root: the viewport bar is at 800 - 9 = 791px, not 800 - 16 - 9 = 775px. The
//    wheel paints the viewport (its list culled rows), so the strip is named by the fade after it.
const bordered = run("wheel #filler 300 | frame 16 | wait 1200 | frame 16 | frame 16");
ok("the bordered root's scrollbar strip is at the window edge",
  strips(bordered, 785, 795, 5, 7).length > 0 && strips(bordered, 770, 780, 5, 7).length === 0,
  bordered.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join(" | "));

// 3. overflow: scroll: the bar never fades, so no strip is ever named for it.
const always = run("wheel #always 200 | frame 16 | wait 1200 | frame 16 | frame 16");
ok("an overflow: scroll bar is never faded", strips(always, 445, 460, 4, 8).length === 0,
  always.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join(" | "));

// 4. Fade then scroll: the fade names its strip, and a later scroll shows the bar again. A scroll
//    of a list the paint culled rows from paints its scrollport (#1039, noteScrollCulled), so the
//    wheel's own damage is the box; the fade that follows must still be the bar's strip.
const plain = run("wheel #plain 200 | frame 16 | wait 1200 | frame 16 | wheel #plain 200 | frame 16 | frame 16");
const plainRects = plain.map((r) => `${r.x},${r.y},${r.w},${r.h}`);
ok("a bar shown again after a composited fade names its strip",
  strips(plain, 665, 685, 4, 8).length >= 1 && !plain.some((r) => r.w >= 780 && r.h >= 580),
  plainRects.join(" | "));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
