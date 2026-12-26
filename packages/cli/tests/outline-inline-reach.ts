// A ring that reaches past the box it rings (CSS UI 4, the outline properties), on an inline box:
// a damaged frame repaints the outline's own reach past the containing block, and a line the
// viewport misses still paints the outline that reaches into it.
//   npm test
//
// Both slip past the 24px a paint keeps for slack around a box: the damage rectangle around a
// changed box grew only by the block's own outline, and a line's clip test used the line's band.
// An inline box's ring is drawn around its piece, outside the block's box and outside the line's
// band, so it was left stale, or never painted.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=480, height=300"><style>
html, body { margin: 0; background: #ffffff; font: 16px/18px monospace; }
/* #dmg: a one-line block whose inline box gets a 40px ring on the second frame. The ring's top
   band lies above the block's own border box, and its top 24px are past the slack a damage
   rectangle keeps around the block, so a rectangle drawn around the block alone leaves them
   unpainted. */
#dmg { position: absolute; left: 20px; top: 40px; width: 200px; }
#dsp { outline: 2px solid #00ff00; color: #000000; }
/* #cull: the block sits above the viewport, its line band ending at -40 — further out than the
   slack a clip test keeps — while its 60px ring reaches down into the viewport. It is far to the
   right of the damage above, so a damaged frame never repaints it. */
#cull { position: absolute; left: 400px; top: -80px; width: 40px; line-height: 40px; }
#csp { outline: 60px solid #00ff00; color: #000000; }
</style></head><body>
<div id="dmg"><span id="dsp">wide</span></div>
<div id="cull"><span id="csp">above</span></div>
<script src="app.ts"></script>
</body></html>`;

// The second frame widens #dsp's ring; the frames after it change nothing, so the damaged frame
// carries the damage from that change alone.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  if (n === 2) (document.getElementById("dsp") as HTMLElement).style.outlineWidth = "40px";
  if (n < 6) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-outline-inline-reach-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

function run(env: NodeJS.ProcessEnv, label: string): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1", ...env },
  });
  if (r.status !== 0) {
    console.error(`${label} failed\n${r.stderr}`);
    process.exit(1);
  }
  return r.stderr ?? "";
}

type Image = { rgba: Uint8Array; w: number; h: number };
const steps = ["frame 16", "frame 33", "frame 50", "frame 67", "frame 84"];
const flatPng = join(dir, "flat.png");
run({ NATIVE_STEPS: steps.join(" | "), NATIVE_SNAPSHOT: flatPng }, "flat");
const nowPng = join(dir, "now.png");
const stats = run({ NATIVE_STEPS: [...steps, `snapshotnow ${nowPng}`].join(" | ") }, "now");

const flat = decodePng(flatPng);
const now = decodePng(nowPng);
// The snapshot is 2 device px per CSS px.
const scale = flat.w / 480;
/** How many pixels of the [x0, y0]-[x1, y1] CSS box are the outline's green. */
function greenIn(img: Image, x0: number, y0: number, x1: number, y1: number): number {
  let n = 0;
  for (let y = Math.floor(y0 * scale); y < Math.floor(y1 * scale); y++) {
    for (let x = Math.floor(x0 * scale); x < Math.floor(x1 * scale); x++) {
      const o = (y * img.w + x) * 4;
      if (img.rgba[o] === 0 && img.rgba[o + 1] === 255 && img.rgba[o + 2] === 0) n++;
    }
  }
  return n;
}

// The change has to stay damage-limited, or nothing below is a damaged frame's work.
check("the widened ring painted a damaged frame", stats.includes("limited=1"),
  stats.split("\n").filter((l) => l.includes("damage")).join(" / "));

// The wide ring's top band, above y=16: #dmg's border box starts at y=40, and the slack alone
// reaches up to y=16 only. The damaged frame has to paint these rows itself.
const changedRows = (img: Image): number => greenIn(img, 0, 0, 19, 15);
check("the reference frame paints the ring past the block", changedRows(flat) > 0, `${changedRows(flat)} px`);
check("the damaged frame paints the ring past the block", changedRows(now) > 0, `${changedRows(now)} px`);

// A damaged frame is the picture the last frame left, patched: it must match the whole page
// painted afresh, or the ring's reach past the block stayed behind as stale pixels.
let differ = -2;
if (flat.w !== now.w || flat.h !== now.h) differ = -1;
else {
  differ = 0;
  for (let i = 0; i < flat.rgba.length; i++) if (flat.rgba[i] !== now.rgba[i]) differ++;
}
check("the damaged frame matches the whole frame", differ === 0,
  differ === -1 ? `${flat.w}x${flat.h} vs ${now.w}x${now.h}` : `${differ} channels differ (in ${dir})`);

// #cull's line lies above the viewport, its band further out than the slack the clip test keeps,
// while the ring's bottom band reaches down to about y=9. A clip test on the band alone culls the
// line before its boxes are gathered, so no part of the ring is painted.
const reachIn = (img: Image): number => greenIn(img, 350, 1, 470, 8);
check("a line above the viewport paints the ring that reaches in", reachIn(flat) > 0, `${reachIn(flat)} px`);
// And the ring stops at its outer edge: no ring, no text, nothing below it.
const belowRing = (img: Image): number => greenIn(img, 350, 14, 470, 40);
check("nothing is painted past the ring's edge", belowRing(flat) === 0, `${belowRing(flat)} px`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
