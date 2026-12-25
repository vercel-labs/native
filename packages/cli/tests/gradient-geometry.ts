// Gradient geometry the box decides, checked against the picture Chrome draws:
//  - a stop may sit outside the line. CSS Images 3 keeps stop positions unclamped, so `-50%` and
//    `150%` leave the ends of the line part way through the mix instead of being pulled in to 0 and
//    1, and a repeating pattern with a negative first stop tiles from where that stop is.
//  - the size keywords measure from the centre to the box's sides and corners, and a centre outside
//    the box still has a distance to each side: the unsigned one, which also keeps a corner
//    ellipse's radii positive.
//  - a corner keyword sizes an ellipse with the aspect ratio the matching side keyword would give
//    it, not the box's own.
//  - a stop outside the line still decides the arc a polar space takes: clipping the list to the
//    line before it is sampled would leave the interior of an `in hsl longer hue` ramp on the wrong
//    side of the wheel.
//  - a repeating pattern whose stops sit far outside the line, close enough together that the
//    copies' indices pass 2^53, is drawn as one colour: no double can step from one copy to the
//    next out there, so the tiling counts its copies instead and gives up on the pattern.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";

interface Image {
  w: number;
  h: number;
  rgba: Uint8Array;
}

function decodePng(path: string): Image {
  const b = readFileSync(path);
  let i = 8;
  let w = 0;
  let h = 0;
  const idat: Buffer[] = [];
  while (i < b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString("ascii", i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    }
    if (type === "IDAT") idat.push(data);
    i += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = w * bpp + 1;
  const out = new Uint8Array(w * h * bpp);
  let prev = new Uint8Array(w * bpp);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * stride];
    const line = raw.subarray(y * stride + 1, y * stride + 1 + w * bpp);
    const cur = new Uint8Array(w * bpp);
    for (let x = 0; x < w * bpp; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur[x] = v & 255;
    }
    out.set(cur, y * w * bpp);
    prev = cur;
  }
  return { w, h, rgba: out };
}

// #a: a ramp that starts at -50% and ends at 150%, so the line's ends are a quarter into the mix.
// #b: the same span as a pattern, repeating every 25% of the line either side of 0.
// #c: `closest-corner` from a centre 20px left of a 120x100 box: the side distances (20px across,
// 50px down) are the aspect its ellipse takes, and being unsigned keeps its radii positive.
// #d: `farthest-corner` on a wide box from a centre that is not in the middle: the ellipse takes
// the aspect ratio of `farthest-side` (350/50 = 7), so its radii are √2 times those.
// #e: `closest-corner` from the same centre, sized from `closest-side` (50/50 = 1).
// #f: the ramp of #a in `hsl longer hue`, whose arc runs red → green → blue: the stops outside the
// line still shape the mix inside it, so the interior stays on that arc.
// #g: a pattern whose two stops sit 2^53 lines' worth outside the box, one unit apart. Its copies
// are addressed by indices no double can count up from, so the tile is the pattern's average
// colour, as a period too fine for the stop budget already is.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=480, height=400"><style>
body { margin: 0; background: #ffffff; }
div { position: absolute; left: 0; }
#a { top: 0; width: 100px; height: 20px;
     background-image: linear-gradient(to right, #ff0000 -50%, #0000ff 150%); }
#b { top: 30px; width: 100px; height: 20px;
     background-image: repeating-linear-gradient(to right, #ff0000 -25%, #0000ff 25%); }
#c { top: 60px; width: 120px; height: 100px;
     background-image: radial-gradient(ellipse closest-corner at -20px 50px, #ff0000, #0000ff); }
#d { top: 200px; width: 400px; height: 100px;
     background-image: radial-gradient(ellipse farthest-corner at 50px 50px, #ff0000, #0000ff); }
#e { top: 310px; width: 400px; height: 100px;
     background-image: radial-gradient(ellipse closest-corner at 50px 50px, #ff0000, #0000ff); }
#f { top: 170px; width: 100px; height: 20px;
     background-image: linear-gradient(to right in hsl longer hue, #ff0000 -50%, #0000ff 150%); }
#g { top: 200px; left: 400px; width: 60px; height: 100px;
     background-image: repeating-linear-gradient(to right, #ff0000 -900719925474099200%, #0000ff -900719925474099100%); }
</style></head><body>
<div id="a"></div><div id="b"></div><div id="c"></div><div id="d"></div><div id="e"></div>
<div id="f"></div><div id="g"></div>
</body></html>`;

// A pixel is close enough when each channel is within `tol`: the rasterizer samples a device pixel
// off centre, and the host may round an interpolated stop.
function near(img: Image, cx: number, cy: number, want: number[], tol = 6): string | null {
  const o = (cy * 2 * img.w + cx * 2) * 4;
  const got = [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
  const ok = got.every((g, i) => Math.abs(g - want[i]) <= tol);
  return ok ? null : `got ${got.join(",")}, want about ${want.join(",")}`;
}

const dir = mkdtempSync(join(tmpdir(), "native-gradient-geometry-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
// The render is bounded: a tiling loop that cannot end would otherwise hold this test, and the
// suite that runs it, for as long as the machine stays up.
const r = spawnSync(exe, [], { encoding: "utf8", timeout: 120000, env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed${r.error === undefined ? "" : ` (${r.error.message})`}\n${r.stderr}`);
const img = decodePng(png);

let failed = 0;
function check(name: string, bad: string | null): void {
  if (bad !== null) failed++;
  console.log(`${bad === null ? "ok  " : "FAIL"} ${name}${bad === null ? "" : ` — ${bad}`}`);
}

// The line runs 0..100px between stops at -50px and 150px, so the mix is 2px of line per 1% of it.
check("a stop before the line starts the mix part way in", near(img, 1, 10, [190, 0, 65]));
check("a stop past the line still mixes at the middle", near(img, 50, 10, [128, 0, 128], 4));
check("a stop past the line ends the mix before the edge", near(img, 98, 10, [66, 0, 189]));
// A 50px period from -25px: 12px into the box is 37px into the pattern, which is three quarters of
// the way from red to blue, and 37px into the box is a quarter of the way.
check("a repeating pattern starts at its negative first stop", near(img, 12, 40, [65, 0, 190]));
check("a repeating pattern wraps to the same point in its period", near(img, 37, 40, [192, 0, 62]));
// The corner ellipse is 28.28 by 70.71 (the closest corner at 20px by 50px, aspect 0.4), so the
// box's left edge is 71% of the way through the ramp, and 20px higher it is 77%.
check("closest-corner measures to the side behind the box", near(img, 0, 110, [72, 0, 183]));
check("closest-corner takes the closest-side aspect", near(img, 4, 110, [37, 0, 218]));
check("closest-corner keeps its vertical radius", near(img, 0, 90, [59, 0, 196]));
// farthest-side radii 350x50, so the ellipse is 494.97 by 70.71: 1px from the right edge the ramp
// is 70.6% of the way through.
check("farthest-corner takes the farthest-side aspect", near(img, 399, 250, [75, 0, 180]));
// closest-side radii 50x50, so the corner ellipse is a circle of radius 50√2 = 70.71.
check("farthest-corner's neighbour is a circle when the sides are square", near(img, 50, 315, [93, 0, 162]));
// The same 200px span in `hsl longer hue`: a quarter of the way into the mix is hue 60, half is 120
// (green) and three quarters is 180, so the line's ends and its middle all lie on that one arc.
check("a longer hue arc runs unbroken through the line's ends", near(img, 50, 180, [0, 255, 0]));
check("a longer hue arc keeps its quarter point", near(img, 25, 180, [128, 255, 0]));
// The 60px pattern of #g repeats 2^53 copies away from the box, where a double can no longer add
// one to an index: the tile is the pattern's average colour, and the same at both ends of the box.
check("a pattern past the indices a double counts tiles as one colour", near(img, 405, 250, [128, 0, 128]));
check("a pattern past the indices a double counts stays flat", near(img, 455, 250, [128, 0, 128]));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
