// The canvas 2D pixel API: getImageData reads the bitmap back as straight RGBA, putImageData
// writes pixels where it is told (whatever the transform and alpha are), and createImageData makes
// a blank one. The console checks read the bitmap back; the snapshot checks that what was written
// is what the page shows.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=60, height=40"><style>
body { margin: 0; background: #ffffff; }
canvas { position: absolute; left: 0; top: 0; }
</style></head><body>
<canvas id="c" width="60" height="40"></canvas>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ctx = (document.getElementById("c") as HTMLCanvasElement).getContext("2d")!;
const at = (data: ImageData, x: number, y: number): string => {
  const i = (y * data.width + x) * 4;
  return data.data[i] + "," + data.data[i + 1] + "," + data.data[i + 2] + "," + data.data[i + 3];
};

ctx.fillStyle = "#ff0000";
ctx.fillRect(0, 0, 20, 10);
const all = ctx.getImageData(0, 0, 60, 40);
console.log("size " + all.width + "x" + all.height + " bytes " + all.data.length);
console.log("inside " + at(all, 5, 5) + " outside " + at(all, 50, 30));

// A half-transparent pixel comes back straight, with its alpha.
ctx.fillStyle = "rgba(0, 0, 255, 0.5)";
ctx.fillRect(20, 0, 10, 10);
console.log("half " + at(ctx.getImageData(22, 2, 1, 1), 0, 0));

// A new image is blank, and putting it back writes the pixels it holds.
const patch = ctx.createImageData(4, 4);
console.log("patch " + patch.data.length + " " + at(patch, 3, 3));
for (let i = 0; i < patch.data.length; i += 4) { patch.data[i + 1] = 255; patch.data[i + 3] = 255; }
ctx.putImageData(patch, 40, 20);
const back = ctx.getImageData(40, 20, 4, 4);
console.log("patch back " + at(back, 0, 0) + " " + at(back, 3, 3));

// The dirty rect picks the pixels to write; the rest of the image is left alone.
const block = ctx.createImageData(8, 8);
for (let i = 0; i < block.data.length; i += 4) {
  block.data[i] = 255;
  block.data[i + 1] = 255;
  block.data[i + 2] = 0;
  block.data[i + 3] = 255;
}
ctx.putImageData(block, 44, 28, 2, 2, 4, 4);
const dirty = ctx.getImageData(44, 28, 8, 8);
console.log("dirty " + at(dirty, 0, 0) + " | " + at(dirty, 2, 2) + " " + at(dirty, 5, 5) + " | " + at(dirty, 7, 7));

// A rect that hangs off the bitmap reads transparent outside it, and writes only where it lands.
const off = ctx.getImageData(-5, -5, 10, 10);
console.log("off " + at(off, 0, 0) + " " + at(off, 9, 9));
const corner = ctx.createImageData(6, 6);
for (let i = 0; i < corner.data.length; i += 4) { corner.data[i + 2] = 255; corner.data[i + 3] = 255; }
ctx.putImageData(corner, -2, -2);
console.log("corner " + at(ctx.getImageData(0, 0, 1, 1), 0, 0) + " " + at(ctx.getImageData(1, 1, 1, 1), 0, 0)
  + " " + at(ctx.getImageData(30, 30, 1, 1), 0, 0));

// Chrome rounds a premultiplied byte back to straight through the float pipeline: 1 with alpha
// 6 reads back as 42 (not 43), and 3 with alpha 10 as 77.
const round = ctx.createImageData(2, 1);
round.data[0] = 22; round.data[3] = 6;
round.data[4] = 64; round.data[7] = 10;
ctx.putImageData(round, 0, 20);
const roundBack = ctx.getImageData(0, 20, 2, 1);
console.log("rounding " + at(roundBack, 0, 0) + " " + at(roundBack, 1, 0));

// A negative dirty size turns the rect around its origin, and the image's edges clip it.
const neg = ctx.createImageData(8, 8);
for (let i = 0; i < neg.data.length; i += 4) { neg.data[i + 2] = 255; neg.data[i + 3] = 255; }
ctx.putImageData(neg, 50, 10, 6, 6, -4, -4);
console.log("neg-dirty " + at(ctx.getImageData(51, 11, 1, 1), 0, 0) + " " + at(ctx.getImageData(52, 12, 1, 1), 0, 0)
  + " " + at(ctx.getImageData(56, 16, 1, 1), 0, 0));

// The dirty rect's origin picks the source pixels: every pixel carries its own coordinates, so a
// write that reads from the wrong corner of the image shows.
const grid = ctx.createImageData(8, 8);
for (let gy = 0; gy < 8; gy++) {
  for (let gx = 0; gx < 8; gx++) {
    const gi = (gy * 8 + gx) * 4;
    grid.data[gi] = gx * 10;
    grid.data[gi + 1] = gy * 10;
    grid.data[gi + 2] = 7;
    grid.data[gi + 3] = 255;
  }
}
ctx.putImageData(grid, 0, 25, 2, 3, 2, 2);
const src = ctx.getImageData(2, 28, 2, 2);
console.log("src-rect " + at(src, 0, 0) + " " + at(src, 1, 0) + " " + at(src, 0, 1) + " " + at(src, 1, 1));

// Fractional arguments truncate toward zero, as WebIDL's [EnforceRange] longs do.
ctx.putImageData(neg, 0, 32, 1.9, 1.9, 2.9, 2.9);
console.log("frac-dirty " + at(ctx.getImageData(0, 32, 1, 1), 0, 0) + " " + at(ctx.getImageData(1, 33, 1, 1), 0, 0)
  + " " + at(ctx.getImageData(3, 35, 1, 1), 0, 0));

// A non-finite argument is a TypeError, and an empty read is an IndexSizeError.
let errors = 0;
try { ctx.putImageData(round, Infinity, 0); } catch (e) { errors++; }
try { ctx.putImageData(round, 0, 0, NaN, 0, 1, 1); } catch (e) { errors++; }
try { ctx.getImageData(-Infinity, 0, 1, 1); } catch (e) { errors++; }
try { ctx.getImageData(0, 0, 0, 1); } catch (e) { errors++; }
console.log("errors " + errors);

// A negative size reads the rect turned around its origin.
ctx.fillStyle = "#00ff00";
ctx.fillRect(20, 20, 10, 10);
const negRead = ctx.getImageData(29, 29, -10, -10);
console.log("neg-read " + negRead.width + "x" + negRead.height + " " + at(negRead, 0, 0) + " " + at(negRead, 9, 9));

// getImageData converts into the color space its settings name, and an ImageData in another
// space converts back when put.
ctx.fillStyle = "#ff0000";
ctx.fillRect(0, 36, 1, 1);
const p3 = ctx.getImageData(0, 36, 1, 1, { colorSpace: "display-p3" });
const lin = ctx.getImageData(0, 36, 1, 1, { colorSpace: "srgb-linear" });
const plin = ctx.getImageData(0, 36, 1, 1, { colorSpace: "display-p3-linear" });
console.log("spaces " + p3.colorSpace + " " + at(p3, 0, 0) + " | " + at(lin, 0, 0) + " | " + at(plin, 0, 0));
const p3data = new ImageData(new Uint8ClampedArray([234, 51, 35, 255]), 1, 1, { colorSpace: "display-p3" });
ctx.putImageData(p3data, 2, 36);
console.log("p3-put " + at(ctx.getImageData(2, 36, 1, 1), 0, 0));
let badSpace = "none";
try { new ImageData(1, 1, { colorSpace: "bogus" }); } catch (e) { badSpace = (e as Error).message.split(":")[0]; }
console.log("bad-space " + badSpace + " " + new ImageData(1, 1, { colorSpace: "display-p3" }).colorSpace);
`;

const EXPECTED = [
  "size 60x40 bytes 9600",
  "inside 255,0,0,255 outside 0,0,0,0",
  "half 0,0,255,128",
  "patch 64 0,0,0,0",
  "patch back 0,255,0,255 0,255,0,255",
  "dirty 0,0,0,0 | 255,255,0,255 255,255,0,255 | 0,0,0,0",
  "off 0,0,0,0 255,0,0,255",
  "corner 0,0,255,255 0,0,255,255 0,0,0,0",
  "rounding 42,0,0,6 77,0,0,10",
  "neg-dirty 0,0,0,0 0,0,255,255 0,0,0,0",
  "src-rect 20,30,7,255 30,30,7,255 20,40,7,255 30,40,7,255",
  "frac-dirty 0,0,0,0 0,0,255,255 0,0,0,0",
  "errors 4",
  "neg-read 10x10 0,0,0,0 0,255,0,255",
  "spaces display-p3 234,51,35,255 | 255,0,0,255 | 210,8,4,255",
  "p3-put 255,0,0,255",
  "bad-space TypeError display-p3",
];

const dir = mkdtempSync(join(tmpdir(), "native-canvas-pixels-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
const img: Image = decodePng(png);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${JSON.stringify(got)}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

/** The pixel at CSS coordinates (cx, cy), as "r,g,b"; the snapshot is 2 device px per CSS px. */
function at(cx: number, cy: number): string {
  const o = (cy * 2 * img.w + cx * 2) * 4;
  return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
}

check("the red rect is on the page", at(5, 5) === "255,0,0", `got ${at(5, 5)}`);
check("putImageData's green block is on the page", at(41, 21) === "0,255,0" && at(48, 26) === "255,255,255",
  `got ${at(41, 21)} and ${at(48, 26)}`);
check("the dirty rect left its neighbours alone", at(47, 31) === "255,255,0" && at(45, 29) === "255,255,255",
  `got ${at(47, 31)} and ${at(45, 29)}`);
check("the corner write landed inside the bitmap", at(1, 1) === "0,0,255" && at(8, 8) === "255,0,0",
  `got ${at(1, 1)} and ${at(8, 8)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
