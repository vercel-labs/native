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
import { CS_HSL, CS_HWB, CS_OKLCH, HUE_SHORTER, interpolateWide, packWide, parseColor, wideColor, wideOfPacked } from "../shared/css/colors.ts";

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

// --- The mix ----------------------------------------------------------------

// CSS Color 4 section 12.3 premultiplies a colour's components but leaves a polar space's hue to
// follow the interpolation parameter itself, so the hue of a half mix is the halfway hue whatever
// the stops' alphas are. This midpoint is oklch(65% 0.35 90) before the output gamut maps it.
const quarter = wideColor("oklch(65% 0.35 30 / 0.25)")!;
const solid = wideColor("oklch(65% 0.35 150)")!;
const halfway = interpolateWide(quarter, solid, 0.5, CS_OKLCH, HUE_SHORTER);
const hue90 = wideColor("oklch(65% 0.35 90)")!;
check("a polar hue interpolates with t, not the alpha-weighted parameter",
  halfway.slice(0, 3).every((x, i) => Math.abs(x - hue90[i]) < 1e-6) && Math.abs(halfway[3] - 0.625) < 1e-9
    ? null : `got ${halfway.map((x) => x.toFixed(6)).join(", ")}, want oklch(65% 0.35 90) at alpha 0.625`);

// hsl() and hwb() are conversions of sRGB, which CSS Color 4 section 12 runs over its extended
// range: a display-p3 stop (color(srgb 1.0930 -0.2267 -0.1501), section 11.1) mixes from those
// unclipped, unquantized values. The half mix with #ff8000 has a green channel of 35 in hsl() and
// 37 in hwb(); clipping the stop to rgb(255 0 0) and quantizing the pair first would make it 64.
const p3Red = wideColor("color(display-p3 1 0 0)")!;
const orange = wideOfPacked(parseColor("#ff8000")!);
const rgbOf = (c: number): number[] => [(c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255];
const hslHalf = rgbOf(packWide(interpolateWide(p3Red, orange, 0.5, CS_HSL, HUE_SHORTER)));
const hwbHalf = rgbOf(packWide(interpolateWide(p3Red, orange, 0.5, CS_HWB, HUE_SHORTER)));
check("in hsl mixes a display-p3 stop's extended sRGB",
  hslHalf[0] === 255 && Math.abs(hslHalf[1] - 35) <= 1 && hslHalf[2] === 0 ? null : `got rgb(${hslHalf.join(", ")})`);
check("in hwb mixes a display-p3 stop's extended sRGB",
  hwbHalf[0] === 255 && Math.abs(hwbHalf[1] - 37) <= 1 && hwbHalf[2] === 0 ? null : `got rgb(${hwbHalf.join(", ")})`);

// --- The computed text -------------------------------------------------------

// CSSOM hands a gradient back as text, and a page that reapplies that text must paint the same
// colours. A stop's colour therefore serializes in the space it was written in, the way every
// other computed <color> does (CSS Color 4 section 15): a wide stop written as rgb() would be
// clipped to sRGB, and the coordinates its gradient interpolates from would be gone.
function sourceOf(css: string): string {
  const r = gradientImage(css);
  return r === null || "error" in r ? `(${r === null ? "not a gradient" : r.error})` : r.source ?? "(none)";
}

/** Null when reapplying a gradient's computed text encodes the same gradient, else why not. */
function roundTrip(css: string): string | null {
  const first = gradientImage(css);
  if (first === null || "error" in first) return `(${first === null ? "not a gradient" : first.error})`;
  const text = first.source ?? "";
  const again = gradientImage(text);
  if (again === null || "error" in again) return `reapplying '${text}' is not a gradient`;
  if (again.encoded !== first.encoded) return `reapplying '${text}' encodes ${again.encoded}, not ${first.encoded}`;
  if (again.source !== text) return `reading that back again gives '${again.source}', not '${text}'`;
  return null;
}

const wideText = sourceOf("linear-gradient(to right in oklab, oklch(0.6 0.4 140), oklch(0.6 0.4 320))");
check("an oklch stop reads back in oklch()",
  wideText === "linear-gradient(to right in oklab, oklch(0.6 0.4 140), oklch(0.6 0.4 320))" ? null : wideText);
const pctText = sourceOf("linear-gradient(oklch(60% 0.4 140) 10%, red)");
check("a percentage stop reads back with its numbers resolved",
  pctText === "linear-gradient(oklch(0.6 0.4 140) 10%, rgb(255, 0, 0))" ? null : pctText);
const p3Text = sourceOf("radial-gradient(circle, color(display-p3 1 0 0), color(display-p3 0 0 1))");
check("a color() stop reads back in its own space",
  p3Text === "radial-gradient(circle, color(display-p3 1 0 0), color(display-p3 0 0 1))" ? null : p3Text);
const labText = sourceOf("linear-gradient(lab(50% 40 -30), oklch(0.5 0.1 30))");
check("a lab() stop keeps its space",
  labText === "linear-gradient(lab(50 40 -30), oklch(0.5 0.1 30))" ? null : labText);
const legacyText = sourceOf("linear-gradient(#ff0000, hsl(240 100% 50% / 50%))");
check("a legacy stop still reads back as rgb()",
  legacyText === "linear-gradient(rgb(255, 0, 0), rgba(0, 0, 255, 0.502))" ? null : legacyText);
check("an oklch gradient survives a computed-text round trip",
  roundTrip("linear-gradient(to right in oklab, oklch(0.6 0.4 140), oklch(0.6 0.4 320))"));
check("a wide color() gradient survives a computed-text round trip",
  roundTrip("radial-gradient(circle at 40% 60%, color(display-p3 1 0 0), oklch(0.7 0.35 200) 80%)"));
check("a repeating wide gradient survives a computed-text round trip",
  roundTrip("repeating-linear-gradient(45deg in oklch longer hue, oklch(0.6 0.4 140), oklch(0.6 0.4 320) 20px)"));
check("a legacy gradient survives a computed-text round trip",
  roundTrip("linear-gradient(to bottom right, #ff0000 10%, rgba(0, 0, 255, 0.25) 90%)"));

// --- Pixels ------------------------------------------------------------------

// #a: oklab between opposite oklch hues at equal lightness and chroma. Unclipped, the a and b
// axes cancel at the midpoint and leave the neutral grey of L = 0.6; clipped stops first, it is
// a pinkish grey near rgb(153, 134, 162). #b: oklch's hue arc from two stops outside sRGB. #c:
// lab, the same cancellation in CIE Lab. #d: display-p3 primaries in the default sRGB space,
// mixed through sRGB's extended transfer function. #e: a stop outside sRGB with an sRGB one.
// #f: a colour hint at the midpoint, which samples the same mix. #g: the stops written through
// custom properties, as Tailwind's gradient utilities compose them. #j and #k: a display-p3 stop
// in hsl() and hwb(), which mix its extended sRGB coordinates rather than the clipped ones.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=340"><style>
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
#h { top: 210px; background-image: linear-gradient(to right in oklab, oklch(0.6 0.4 140), oklch(0.6 0.4 320)); }
#i { top: 240px; }
#j { top: 270px; background-image: linear-gradient(to right in hsl, color(display-p3 1 0 0), #ff8000); }
#k { top: 300px; background-image: linear-gradient(to right in hwb, color(display-p3 1 0 0), #ff8000); }
</style></head><body>
<div id="a"></div><div id="b"></div><div id="c"></div><div id="d"></div><div id="e"></div>
<div id="f"></div><div id="g"></div><div id="h"></div><div id="i"></div><div id="j"></div><div id="k"></div>
<script src="app.ts"></script>
</body></html>`;

// #i takes #h's computed text and reapplies it, the read-and-write a page does with
// getComputedStyle(). A wide stop that serialized as clipped rgb() would put #i's midpoint at the
// pinkish grey of sRGB-clipped stops instead of the neutral grey the exact coordinates mix to.
const SCRIPT = `const byId = (id: string): HTMLElement => document.getElementById(id)!;
byId("i").style.backgroundImage = getComputedStyle(byId("h")).backgroundImage;
console.log("READY");
`;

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
// #i's gradient is #h's computed text with the wide stops still in oklch().
check("reapplying a gradient's computed text keeps its stops' coordinates", near(img, 50, 250, [128, 128, 128]));
// #j and #k mix the display-p3 stop from its extended sRGB coordinates: their green channel is
// 35 and 37, where clipping the stop to rgb(255 0 0) first would give 64.
check("in hsl mixes a display-p3 stop from its extended sRGB", near(img, 50, 280, [255, 35, 0]));
check("in hwb mixes a display-p3 stop from its extended sRGB", near(img, 50, 310, [255, 37, 0]));
// The ends are the stops mapped into sRGB, the colour a solid fill of them paints.
check("the gradient starts at its first stop, mapped into sRGB", near(img, 0, 10, [0, 171, 0], 8));
check("the gradient ends at its last stop, mapped into sRGB", near(img, 99, 10, [220, 0, 255], 8));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
