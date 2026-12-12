// Gradient stops outside sRGB interpolate from their exact coordinates. CSS Color 4 section 12
// converts each colour directly into the interpolation space, with no intermediate gamut
// clipping, mixes premultiplied, and maps only the result into the output's gamut; CSS Images 4
// section 3.1.1 paints gradient stops that way. Tailwind v4 writes its gradients with oklch()
// stops and `in oklab`, so clipping the stops to 8-bit sRGB first would move every midpoint.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";
import { gradientImage } from "../shared/css/gradients.ts";

let failed = 0;
function check(name: string, bad: string | null): void {
  if (bad !== null) failed++;
  console.log(`${bad === null ? "ok  " : "FAIL"} ${name}${bad === null ? "" : ` — ${bad}`}`);
}

// --- The encoding ------------------------------------------------------------

function encoded(css: string): string {
  const r = gradientImage(css);
  return r === null || "error" in r ? `(${r === null ? "not a gradient" : r.error})` : r.encoded;
}

const wide = encoded("linear-gradient(to right in oklab, oklch(0.6 0.4 140), oklch(0.6 0.4 320))");
const wideStops = wide.split("|").slice(4);
check("a stop outside sRGB keeps its exact coordinates",
  wideStops.length === 2 && wideStops.every((s) => s.split(":")[0].split("/").length === 5) ? null : wide);
// oklch(0.6 0.4 140) is far outside sRGB: its linear red and blue are negative.
const coords = wideStops[0] === undefined ? [] : wideStops[0].split(":")[0].split("/").slice(1).map(Number);
check("the coordinates are unclipped linear-light sRGB",
  coords.length === 4 && coords[0] < 0 && coords[2] < 0 && coords[3] === 1 ? null : wideStops[0] ?? wide);
const legacy = encoded("linear-gradient(to right in oklab, #ff0000, oklch(0.5 0.1 30))");
check("sRGB stops keep their packed form alone",
  legacy === "L|90|2|0|4278190335::0|2487959807::0" ? null : legacy);
const p3 = encoded("linear-gradient(color(display-p3 1 0 0) 10%, red 90%)");
check("a color() stop outside sRGB keeps its coordinates and its position",
  /^L\|180\|0\|0\|\d+\/[^|]+:10:\d+\|4278190335:90:\d+$/.test(p3) ? null : p3);

// --- Pixels ------------------------------------------------------------------

// #a: oklab between opposite oklch hues at equal lightness and chroma. Unclipped, the a and b
// axes cancel at the midpoint and leave the neutral grey of L = 0.6; clipped stops first, it is
// a pinkish grey near rgb(153, 134, 162). #b: oklch's hue arc from two stops outside sRGB. #c:
// lab, the same cancellation in CIE Lab. #d: display-p3 primaries in the default sRGB space,
// mixed through sRGB's extended transfer function. #e: a stop outside sRGB with an sRGB one.
// #f: a colour hint at the midpoint, which samples the same mix. #g: the stops written through
// custom properties, as Tailwind's gradient utilities compose them.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=240"><style>
body { margin: 0; background: #ffffff; }
div { position: absolute; left: 0; width: 100px; height: 20px; }
#a { top: 0; background-image: linear-gradient(to right in oklab, oklch(0.6 0.4 140), oklch(0.6 0.4 320)); }
#b { top: 30px; background-image: linear-gradient(to right in oklch, oklch(0.7 0.3 30), oklch(0.7 0.3 250)); }
#c { top: 60px; background-image: linear-gradient(to right in lab, lab(50 120 -60), lab(50 -120 60)); }
#d { top: 90px; background-image: linear-gradient(to right, color(display-p3 0 1 0), color(display-p3 0 0 1)); }
#e { top: 120px; background-image: linear-gradient(to right in oklab, oklab(0.6 0.3 0.1), #ffffff); }
#f { top: 150px; background-image: linear-gradient(to right in oklab, oklch(0.6 0.4 140), 50%, oklch(0.6 0.4 320)); }
#g { top: 180px; --pos: to right in oklab; --from: oklch(0.6 0.4 140); --to: oklch(0.6 0.4 320);
     --stops: var(--pos), var(--from) 0%, var(--to) 100%;
     background-image: linear-gradient(var(--stops)); }
</style></head><body>
<div id="a"></div><div id="b"></div><div id="c"></div><div id="d"></div><div id="e"></div>
<div id="f"></div><div id="g"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `console.log("READY");\n`;

function near(img: Image, cx: number, cy: number, want: number[], tol = 4): string | null {
  const o = (cy * 2 * img.w + cx * 2) * 4;
  const got = [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
  const ok = got.every((g, i) => Math.abs(g - want[i]) <= tol);
  return ok ? null : `got ${got.join(",")}, want about ${want.join(",")}`;
}

const dir = mkdtempSync(join(tmpdir(), "native-gradient-wide-gamut-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);

check("oklab midpoint of opposite hues is neutral grey", near(img, 50, 10, [128, 128, 128]));
check("oklch midpoint follows the hue arc of the exact stops", near(img, 50, 40, [234, 58, 255]));
check("lab midpoint of opposite hues is neutral grey", near(img, 50, 70, [119, 119, 119]));
check("display-p3 stops mix through sRGB's extended transfer", near(img, 50, 100, [0, 130, 93]));
check("a stop outside sRGB mixes with an sRGB stop", near(img, 50, 130, [255, 144, 150]));
check("a colour hint mixes from the exact stops", near(img, 50, 160, [128, 128, 128]));
check("a gradient written through var() mixes from the exact stops", near(img, 50, 190, [128, 128, 128]));
// The ends are the stops mapped into sRGB, the colour a solid fill of them paints.
check("the gradient starts at its first stop, mapped into sRGB", near(img, 0, 10, [0, 171, 0], 8));
check("the gradient ends at its last stop, mapped into sRGB", near(img, 99, 10, [220, 0, 255], 8));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
