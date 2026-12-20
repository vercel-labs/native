// A scrolled frame must snap its content where the flat paint does. A scroll translation is not
// a transform for snapping: it moves content but every edge keeps the page-space grid it was
// painted on. When a chunk carried the scroll in its transform count, the composited frame
// snapped the scrolled content in device space and fractional edges moved against the replay.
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

const dir = mkdtempSync(join(tmpdir(), "native-compositor-scroll-snap-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300">
<style>
html, body { margin: 0; background: #ffffff; }
/* overflow-y: scroll keeps the bar drawn, so the scroll composites instead of painting. */
#sc { position: absolute; left: 0; top: 0; width: 300px; height: 200px; overflow-y: scroll;
  background: #ffffff; }
.row { height: 100px; box-sizing: border-box; border-bottom: 1px solid #cccccc; background: #eeeeee; }
/* Fractional edges: a device-space snap moves them by half a pixel, the page-space one leaves
   them where the paint put them. */
#frac { position: absolute; left: 10.3px; top: 10.3px; width: 50.3px; height: 30.3px;
  border: 1.3px solid #224466; background: #88aacc; box-sizing: border-box; }
#frac2 { position: absolute; left: 20.7px; top: 150.9px; width: 40.1px; height: 20.7px;
  border-left: 2.7px solid #662244; background: #ccaa88; box-sizing: border-box; }
</style></head><body>
<div id="sc">
  <div class="row"></div>
  <div class="row"><div id="frac"></div></div>
  <div class="row"></div>
  <div class="row"><div id="frac2"></div></div>
  <div class="row"></div>
</div>
</body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(extra: NodeJS.ProcessEnv, steps: string[], snapshot?: string): void {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: steps.join(" | "), ...(snapshot === undefined ? {} : { NATIVE_SNAPSHOT: snapshot }), ...extra },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
}

const steps = ["frame 16", "scrolltop #sc 37", "frame 4"];
const flat = join(dir, "flat.png");
const composited = join(dir, "composited.png");
run({}, steps, flat);
run({}, [...steps, `snapshotcomposited ${composited}`]);

const a = decodePng(flat);
const b = decodePng(composited);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
const scale = a.w / 400;

// The content is compared pixel for pixel; the host draws the scrollbar itself, with its own
// rounding of the thumb's ends, and that is the scrollbar test's subject, not this one's.
let differing = 0;
let worst = 0;
let first = "";
for (let y = 0; y < Math.round(200 * scale); y++) {
  for (let x = 0; x < Math.round(288 * scale); x++) {
    const o = (y * a.w + x) * 4;
    const d = Math.max(
      Math.abs(a.rgba[o] - b.rgba[o]),
      Math.abs(a.rgba[o + 1] - b.rgba[o + 1]),
      Math.abs(a.rgba[o + 2] - b.rgba[o + 2]),
    );
    if (d > 0) {
      differing++;
      if (first === "") first = `${x},${y}`;
    }
    if (d > worst) worst = d;
  }
}
ok("the scrolled scrollport is the flat paint, fractional edges included", differing === 0,
  `${differing} pixels differ, worst ${worst}${first === "" ? "" : `, first at ${first}`}`);

// The thumb still has to sit where the scroll put it in both pictures.
const barX = Math.round(294 * scale);
function thumbTop(img: { rgba: Uint8Array; w: number }): number {
  for (let y = 0; y < Math.round(200 * scale); y++) {
    const o = (y * img.w + barX) * 4;
    if (img.rgba[o] < 200 && img.rgba[o + 1] < 200 && img.rgba[o + 2] < 200) return y;
  }
  return -1;
}
const flatTop = thumbTop(a);
const compTop = thumbTop(b);
ok("the scrollbar thumb sits at the scrolled position in both pictures",
  flatTop >= 0 && Math.abs(compTop - flatTop) <= Math.round(scale),
  `flat ${flatTop}, composited ${compTop}`);

// The scroll happened: the paint of the page at that offset shows the second row's box.
let ink = 0;
for (let y = 0; y < Math.round(200 * scale); y++) {
  for (let x = 0; x < Math.round(300 * scale); x++) {
    const o = (y * a.w + x) * 4;
    if (a.rgba[o + 2] > 150 && a.rgba[o] < 200) ink++;
  }
}
ok("the scrolled content is in the picture", ink > 100, `${ink} blue pixels`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
