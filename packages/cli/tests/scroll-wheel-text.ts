// A wheel scroll of a scroller the compositor can move must show the text that scrolls into view.
// A full paint of such a scroller records every row its scroll can reveal, so the wheel step moves
// the recorded list and the move shows the newly exposed rows. Positioned boxes are painted
// outside the scroll transform, so they scrolled correctly and hid the case. Chrome paints the
// text.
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

const dir = mkdtempSync(join(tmpdir(), "native-scroll-wheel-text-"));
const ROWS = Array.from({ length: 9 }, (_, i) => `<div class="row">ROW ${i}</div>`).join("");
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=600">
<style>
html, body { margin: 0; background: #ffffff; }
/* A positioned panel, as a sidebar or chat list is: its content transform is the one the
   compositor edits. overflow-y: scroll keeps the bar drawn, so the wheel step composites instead
   of painting for the bar to appear. */
#sc { position: absolute; left: 0; top: 0; width: 300px; height: 200px; overflow-y: scroll;
  background: #ffffff; }
.row { height: 100px; box-sizing: border-box; border-bottom: 1px solid #cccccc; background: #eeeeee;
  font: 20px/100px monospace; color: #000000; }
/* The sixth row is positioned: its box and text are painted outside the scroll transform, so it
   shows whether the scroll moved and painted everything else. */
#sc > div:nth-child(6) { position: relative; }
</style></head><body>
<div id="sc">${ROWS}</div>
</body></html>`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(extra: NodeJS.ProcessEnv, steps: string[], snapshot?: string): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: steps.join(" | "), ...(snapshot === undefined ? {} : { NATIVE_SNAPSHOT: snapshot }), ...extra },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return String(r.stdout) + String(r.stderr);
}

// The same steps twice: the flat snapshot is a full paint of the page they leave, and the
// composited snapshot is the picture the frames themselves left, with no paint in front of it.
const steps = ["frame 16", "wheel #sc 400"];
const flat = join(dir, "flat.png");
const composited = join(dir, "composited.png");
run({}, steps, flat);
const stderr = run({ NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" }, [...steps, `snapshotcomposited ${composited}`]);

const a = decodePng(flat);
const b = decodePng(composited);
ok("both pictures have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
const scale = a.w / 400;

/** Whether a pixel is a row's dark text rather than its grey background. */
function isInk(img: { rgba: Uint8Array; w: number }, x: number, y: number): boolean {
  const o = (y * img.w + x) * 4;
  return img.rgba[o] < 96 && img.rgba[o + 1] < 96 && img.rgba[o + 2] < 96;
}

/** How many dark pixels the glyphs of one row draw in its band. */
function textInk(img: { rgba: Uint8Array; w: number }, top: number): number {
  let n = 0;
  for (let y = Math.round((top + 30) * scale); y < Math.round((top + 70) * scale); y++) {
    for (let x = Math.round(5 * scale); x < Math.round(150 * scale); x++) if (isInk(img, x, y)) n++;
  }
  return n;
}

// The wheel leaves rows 4 (unpositioned) and 5 (positioned) in the scrollport. Both were outside
// it when the page painted first; Chrome paints both, and the flat paint of the same page holds
// both. A composited scroll frame that skips the paint leaves the unpositioned row's text blank.
const flatInk = textInk(a, 0);
const flatPositionedInk = textInk(a, 100);
ok("the reference paints the first visible row's text", flatInk > 80, `${flatInk} dark pixels`);
ok("the reference paints the positioned row's text", flatPositionedInk > 80, `${flatPositionedInk} dark pixels`);
const compInk = textInk(b, 0);
ok("a wheel scroll shows the text that scrolled into view", compInk > flatInk * 0.9,
  `${compInk} dark pixels against the reference's ${flatInk}`);
const compPositionedInk = textInk(b, 100);
ok("the positioned row keeps its text", compPositionedInk > flatPositionedInk * 0.9,
  `${compPositionedInk} dark pixels against the reference's ${flatPositionedInk}`);

// The content must come out the same too, not just the glyphs. A composited frame may round an
// antialiased edge by one step, so a pixel within two of the reference's is equal. The host draws
// the scrollbar itself, with its own rounding of the thumb's ends, so the bar is compared apart
// from the content: its thumb has to sit at the scrolled position in both pictures.
let differing = 0;
let worst = 0;
for (let y = 0; y < Math.round(200 * scale); y++) {
  for (let x = 0; x < Math.round(288 * scale); x++) {
    const o = (y * a.w + x) * 4;
    const d = Math.max(
      Math.abs(a.rgba[o] - b.rgba[o]),
      Math.abs(a.rgba[o + 1] - b.rgba[o + 1]),
      Math.abs(a.rgba[o + 2] - b.rgba[o + 2]),
    );
    if (d > 2) differing++;
    if (d > worst) worst = d;
  }
}
ok("the composited scrollport matches the flat paint", differing === 0, `${differing} pixels differ, worst ${worst}`);

// A column inside the bar, below the track and clear of the text, finds the thumb's first row.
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

// The wheel step moves the recorded list instead of painting the scrollport: a full paint of a
// scroller whose scroll composites keeps the rows the move can reveal. The opening frame paints
// the page, so a later frame that walks boxes would be a paint this page no longer needs.
let paintedAfterOpen = 0;
{
  let seen = 0;
  for (const line of stderr.split("\n")) {
    const m = /native: frame \d+ t=[\d.]+ .* painted=(\d+)/.exec(line);
    if (m === null || Number(m[1]) === 0) continue;
    seen++;
    if (seen > 1) paintedAfterOpen++;
  }
}
ok("the wheel moves the recorded list instead of painting it", paintedAfterOpen === 0,
  `${paintedAfterOpen} frames after the opening one painted boxes`);

// A list the paint recorded whole still scrolls with the compositor: the step only stops moving
// a list with holes in it. Painting every box (NATIVE_PAINT_CULL=0) leaves no hole.
const stats = run({ NATIVE_PAINT_CULL: "0" }, ["frame 16", "wheel #sc 400", "paintstats"]);
const frames = /composited (\d+)/.exec(stats);
ok("a complete list still scrolls with the compositor", frames !== null && Number(frames[1]) > 0,
  stats.trim().split("\n").slice(-2).join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
