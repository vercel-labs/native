// Text alignment inside a text field: `text-align` places an input's line in its content box
// the way it places a block's line, and the alignment follows `direction` for `start` and `end`.
// The rows are what Chrome 158 draws for the same page: the field's content box runs from x 24
// to 136, and the value is 46 px wide in 16 px DejaVu Sans Mono.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=260, height=380"><style>
body { margin: 0; background: #ffffff; }
input { position: absolute; left: 20px; width: 120px; height: 30px; border: 0; margin: 0;
  padding: 0 4px; box-sizing: border-box; background: #ffffff; color: #000000;
  font: 16px/30px 'DejaVu Sans Mono'; }
#ph-right::placeholder { color: #cc0000; letter-spacing: 2px; }
#ph-center::placeholder { color: #0000cc; word-spacing: 8px; }
</style></head><body>
<input id="left" style="top: 0px" readonly value="+0.35">
<input id="center" style="top: 40px; text-align: center" readonly value="+0.35">
<input id="right" style="top: 80px; text-align: right" readonly value="+0.35">
<input id="rtl" style="top: 120px" dir="rtl" readonly value="+0.35">
<input id="end" style="top: 160px; text-align: end" readonly value="+0.35">
<input id="placeholder" style="top: 200px; text-align: right" placeholder="+0.35">
<input id="explicit-left" style="top: 240px; text-align: left" readonly value="+0.35">
<input id="ph-right" style="top: 280px; text-align: right" placeholder="abc">
<input id="ph-center" style="top: 320px; text-align: center" placeholder="a b">
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-input-text-align-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img: Image = decodePng(png);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/**
 * The ink a row draws, in CSS pixels, as [min, max] across the field at `top`, or null when the
 * row is empty. The snapshot is 2 device pixels per CSS pixel. `limit` is the brightest channel
 * value still counted as ink, so a half-transparent placeholder counts too.
 */
function ink(top: number, limit: number): number[] | null {
  let min = Infinity;
  let max = -Infinity;
  for (let y = top * 2; y < (top + 30) * 2 && y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * 4;
      if (img.rgba[o] < limit && img.rgba[o + 1] < limit && img.rgba[o + 2] < limit) {
        const cx = x / 2;
        if (cx < min) min = cx;
        if (cx > max) max = cx;
      }
    }
  }
  return min <= max ? [min, max] : null;
}
/** The same, for ink of any colour: a pixel is ink when it is not the white page. */
function inkAny(top: number): number[] | null {
  let min = Infinity;
  let max = -Infinity;
  for (let y = top * 2; y < (top + 30) * 2 && y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * 4;
      if (img.rgba[o] < 245 || img.rgba[o + 1] < 245 || img.rgba[o + 2] < 245) {
        const cx = x / 2;
        if (cx < min) min = cx;
        if (cx > max) max = cx;
      }
    }
  }
  return min <= max ? [min, max] : null;
}
const show = (span: number[] | null): string => span === null ? "nothing" : `${span[0]}..${span[1]}`;
const near = (value: number, low: number, high: number): boolean => value >= low && value <= high;

const left = ink(0, 128);
check("start: the value sits at the content box's left edge", left !== null && near(left[0], 24, 27) && left[1] < 80,
  `ink ${show(left)}`);
const center = ink(40, 128);
check("center: it sits in the middle of the box", center !== null && near((center[0] + center[1]) / 2, 78, 82),
  `ink ${show(center)}`);
const right = ink(80, 128);
check("right: its right edge is the content box's right edge", right !== null && near(right[1], 132, 136) && right[0] > 80,
  `ink ${show(right)}`);
const rtl = ink(120, 128);
check("dir=rtl: the default start alignment puts it on the right", rtl !== null && near(rtl[1], 132, 136) && rtl[0] > 80,
  `ink ${show(rtl)}`);
const end = ink(160, 128);
check("end: it lines up with the right in ltr", end !== null && near(end[1], 132, 136) && end[0] > 80,
  `ink ${show(end)}`);
const placeholder = ink(200, 216);
check("a placeholder takes the field's alignment too", placeholder !== null && near(placeholder[1], 132, 136) &&
  placeholder[0] > 80, `ink ${show(placeholder)}`);
const explicitLeft = ink(240, 128);
check("left: it stays at the left edge", explicitLeft !== null && near(explicitLeft[0], 24, 27) && explicitLeft[1] < 80,
  `ink ${show(explicitLeft)}`);
// A ::placeholder's own letter and word spacing are measured and drawn the same way, so a
// right-aligned placeholder still ends on the box's right edge and a centred one is still centred.
const phRight = inkAny(280);
check("right: a spaced ::placeholder still ends on the right edge", phRight !== null &&
  near(phRight[1], 132, 136) && phRight[0] > 80, `ink ${show(phRight)}`);
const phCenter = inkAny(320);
check("center: a word-spaced ::placeholder is still centred", phCenter !== null &&
  near((phCenter[0] + phCenter[1]) / 2, 78, 82), `ink ${show(phCenter)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
