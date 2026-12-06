// The GPU rasterizer's shape primitives: rounded fills, borders, rings and polygons, drawn with
// NATIVE_GPU_RASTER=1 and compared against the same page drawn the way it is today (the
// CoreGraphics tile compositor, flag off). Decoration lines are not on this page: a line shares
// its chunk with the text it decorates, so it is exercised by the Stage B parity harness rather
// than by a whole-frame snapshot until text is lowered.
//
// Axis-aligned fills, lines and the straight edges of a mitered border must match exactly. On a
// corner the two rasterisers use different coverage models: the GPU measures distance to the path,
// CoreGraphics flattens it into chords, and the chord sits inside the curve. The gate below holds
// the strict rule (mean <= 0.05/255, at most 1% of edge pixels over 16) everywhere except a
// two-pixel-wide band along each corner arc, where it allows up to 40/255. A one-pixel move of a
// corner changes the arc's half-coverage crossing, which the geometry check catches.
//
// The stats line is checked too: the shapes have to be lowered to GpuQuads/GpuPolys, with no
// CoreGraphics fallback span, or a silent fallback would pass as parity.
//
//   npm test
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the GPU raster statistics are macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=240, height=640"><style>
body { margin: 0; background: #fff; }
.box { position: absolute; left: 10px; }
#solid { top: 0; width: 60px; height: 30px; background: #e02020; }
#round { top: 40px; width: 100px; height: 60px; background: #2255aa; border-radius: 24px; }
#ell { top: 110px; width: 100px; height: 60px; background: #cc3366;
       border-radius: 30px 20px 10px 0 / 20px 30px 40px 0; }
#ring { top: 180px; width: 100px; height: 60px; background: #fff;
        border: 6px solid #118844; border-radius: 20px; box-sizing: border-box; }
#ring2 { top: 250px; width: 100px; height: 60px; background: #fff;
         border: 5px solid #884411; box-sizing: border-box;
         border-radius: 24px 10px 30px 0 / 18px 30px 20px 0; }
#frame { top: 320px; width: 100px; height: 60px; background: #fff;
         border: 7px solid #2266cc; box-sizing: border-box; }
#multi { top: 390px; width: 100px; height: 60px; background: #fff; box-sizing: border-box;
         border-style: solid; border-width: 10px 6px 4px 8px;
         border-color: #ff0000 #00aa00 #0000ff #aa00aa; }
#frac { top: 460px; width: 60.4px; height: 30.7px; background: #228844; left: 10.6px; }
#big { top: 530px; width: 100px; height: 60px; background: #774422; border-radius: 100px 0 0 0; }
#big2 { top: 600px; width: 100px; height: 60px; background: #774422;
  border-radius: 90px 30px 0 0 / 40px 30px 0 0; }
</style></head><body>
<div class="box" id="solid"></div>
<div class="box" id="round"></div>
<div class="box" id="ell"></div>
<div class="box" id="ring"></div>
<div class="box" id="ring2"></div>
<div class="box" id="frame"></div>
<div class="box" id="multi"></div>
<div class="box" id="frac"></div>
<div class="box" id="big"></div>
<div class="box" id="big2"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `console.log("ready");`;
const S = 2; // snapshot device pixels per CSS px

interface Shot { image: Image; stderr: string; }

function build(): string {
  const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-borders-"));
  writeFileSync(join(dir, "index.html"), PAGE);
  writeFileSync(join(dir, "app.ts"), SCRIPT);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr.slice(-2000)}`);
  return exe;
}

function shot(exe: string, dir: string, name: string, gpu: boolean): Shot {
  const png = join(dir, `${name}.png`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env, NATIVE_COMPOSITOR_LIVE: "1", NATIVE_SNAPSHOT_COMPOSITED: png,
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
  } });
  if (r.status !== 0) throw new Error(`${name} did not render\n${r.stderr.slice(-2000)}`);
  return { image: decodePng(png), stderr: `${r.stdout}${r.stderr}` };
}

/** [tlx, tly, trx, trY, brx, bry, blx, bly] in CSS px, as the paint functions take them. */
type Radii = [number, number, number, number, number, number, number, number];

interface Region {
  name: string;
  x: number; y: number; w: number; h: number;
  /** Empty for a square-cornered shape. */
  radii: Radii | null;
  /** The green channel of the paint at the outer edge; the crossing is taken halfway to white. */
  fillG: number;
  /** For a square-cornered shape, the largest channel step allowed over the whole region. */
  maxTol?: number;
}

// Boxes in CSS px. The radii are the computed CSS values; `scaledRadii` applies the paint side's
// overlap rule before the corner centres are worked out.
const REGIONS: Region[] = [
  { name: "solid rect", x: 10, y: 0, w: 61, h: 31, radii: null, fillG: 32 },
  { name: "rounded fill", x: 10, y: 40, w: 100, h: 60,
    radii: [24, 24, 24, 24, 24, 24, 24, 24], fillG: 85 },
  { name: "elliptical fill", x: 10, y: 110, w: 100, h: 60,
    radii: [30, 20, 20, 30, 10, 40, 0, 0], fillG: 51 },
  { name: "rounded ring", x: 10, y: 180, w: 100, h: 60,
    radii: [20, 20, 20, 20, 20, 20, 20, 20], fillG: 136 },
  { name: "per-corner ring", x: 10, y: 250, w: 100, h: 60,
    radii: [24, 18, 10, 30, 30, 20, 0, 0], fillG: 68 },
  { name: "square border frame", x: 10, y: 320, w: 100, h: 60, radii: null, fillG: 102 },
  { name: "four-colour border", x: 10, y: 390, w: 100, h: 60, radii: null, fillG: 0,
    maxTol: 2 },
  { name: "fractional fill", x: 10, y: 460, w: 61, h: 31, radii: null, fillG: 136 },
  // One corner takes the whole box height, so its ellipse reaches past the box's midpoint.
  { name: "large corner", x: 10, y: 530, w: 100, h: 60, radii: [60, 60, 0, 0, 0, 0, 0, 0],
    fillG: 68 },
  // The top side's radii overflow it, so CSS scales them down; the top-left centre then sits
  // right of the box's midpoint, where the corner a pixel belongs to is not the one its midpoint
  // falls towards.
  { name: "scaled large corners", x: 10, y: 600, w: 100, h: 60,
    radii: [90, 40, 30, 30, 0, 0, 0, 0], fillG: 68 },
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The radii the paint side actually uses: a corner with either radius zero is square, then the
 *  opposite corners' sums scale the whole set down (radius.ts's borderRadii). */
function scaledRadii(r: Radii, w: number, h: number): Radii {
  const out = r.slice() as Radii;
  for (let i = 0; i < 8; i += 2) if (!(out[i] > 0) || !(out[i + 1] > 0)) out[i] = out[i + 1] = 0;
  const fit = (sum: number, size: number): number => (sum > 0 ? Math.max(0, size) / sum : 1);
  const f = Math.min(1, fit(out[0] + out[2], w), fit(out[6] + out[4], w),
                     fit(out[1] + out[7], h), fit(out[3] + out[5], h));
  if (f < 1) for (let i = 0; i < 8; i++) out[i] *= f;
  return out;
}

interface Corner { cx: number; cy: number; rx: number; ry: number; sideX: -1 | 1; sideY: -1 | 1; }

/** The rounded corners of a region, in CSS px: centre, radii, and which quadrant they occupy. */
function corners(r: Region): Corner[] {
  if (r.radii === null) return [];
  const q = scaledRadii(r.radii, r.w, r.h);
  const all: Corner[] = [
    { cx: r.x + q[0], cy: r.y + q[1], rx: q[0], ry: q[1], sideX: -1, sideY: -1 },
    { cx: r.x + r.w - q[2], cy: r.y + q[3], rx: q[2], ry: q[3], sideX: 1, sideY: -1 },
    { cx: r.x + r.w - q[4], cy: r.y + r.h - q[5], rx: q[4], ry: q[5], sideX: 1, sideY: 1 },
    { cx: r.x + q[6], cy: r.y + r.h - q[7], rx: q[6], ry: q[7], sideX: -1, sideY: 1 },
  ];
  return all.filter((c) => c.rx > 0 && c.ry > 0);
}

/** Points along a corner's arc, in device px, from one end of the quarter arc to the other. */
function arcPoints(c: Corner, n = 16): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const th = (Math.PI / 2) * (i / n);
    out.push([(c.cx + c.sideX * c.rx * Math.cos(th)) * S,
              (c.cy + c.sideY * c.ry * Math.sin(th)) * S]);
  }
  return out;
}

function segmentDistance(px: number, py: number, a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / l2));
  return Math.hypot(px - (a[0] + dx * t), py - (a[1] + dy * t));
}

// The accepted AA-model delta applies to a band this many CSS px wide along each corner arc: the
// curved edge is where CoreGraphics' flattened chord and the analytic curve part company. Straight
// edges stay strict.
const CORNER_BAND_CSS = 2;
const CORNER_MAX = 40;

const arcCache = new Map<Region, [number, number][][]>();
function cornerArcs(region: Region): [number, number][][] {
  let arcs = arcCache.get(region);
  if (arcs === undefined) {
    arcs = corners(region).map((c) => arcPoints(c));
    arcCache.set(region, arcs);
  }
  return arcs;
}

function inCornerWindow(region: Region, xDev: number, yDev: number): boolean {
  const band = CORNER_BAND_CSS * S;
  for (const pts of cornerArcs(region)) {
    for (let i = 0; i + 1 < pts.length; i++) {
      if (segmentDistance(xDev, yDev, pts[i], pts[i + 1]) <= band) return true;
    }
  }
  return false;
}

function pixelDiff(a: Image, b: Image, x: number, y: number): number {
  const o = (y * a.w + x) * 4;
  let d = 0;
  for (let ch = 0; ch < 3; ch++) d = Math.max(d, Math.abs(a.rgba[o + ch] - b.rgba[o + ch]));
  return d;
}

interface RegionDiff {
  max: number; mean: number; over16: number; edge: number;
  cornerMax: number; cornerPixels: number;
}

function diffRegion(a: Image, b: Image, r: Region): RegionDiff {
  const x0 = Math.round(r.x * S), y0 = Math.round(r.y * S);
  const x1 = Math.round((r.x + r.w) * S), y1 = Math.round((r.y + r.h) * S);
  let max = 0, sum = 0, n = 0, over16 = 0, cornerMax = 0, cornerPixels = 0;
  for (let y = y0; y < y1 && y < a.h; y++) {
    for (let x = x0; x < x1 && x < a.w; x++) {
      const d = pixelDiff(a, b, x, y);
      if (inCornerWindow(r, x, y)) {
        cornerPixels++;
        if (d > cornerMax) cornerMax = d;
        continue;
      }
      if (d > max) max = d;
      if (d > 16) over16++;
      for (let ch = 0; ch < 3; ch++) {
        const o = (y * a.w + x) * 4;
        sum += Math.abs(a.rgba[o + ch] - b.rgba[o + ch]);
        n++;
      }
    }
  }
  // An antialiased edge pixel in the CPU reference differs from a 4-neighbour: a shape's interior
  // is uniform. The gate is stated over edge pixels, not the shape's whole face.
  let edge = 0;
  for (let y = y0; y < y1 && y < a.h; y++) {
    for (let x = x0; x < x1 && x < a.w; x++) {
      if (inCornerWindow(r, x, y)) continue;
      const o = (y * a.w + x) * 4;
      let isEdge = false;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= a.w || ny >= a.h) continue;
        const p = (ny * a.w + nx) * 4;
        if (Math.abs(a.rgba[o] - a.rgba[p]) > 2 || Math.abs(a.rgba[o + 1] - a.rgba[p + 1]) > 2 ||
            Math.abs(a.rgba[o + 2] - a.rgba[p + 2]) > 2) isEdge = true;
      }
      if (isEdge) edge++;
    }
  }
  return { max, mean: n > 0 ? sum / n : 0, over16, edge, cornerMax, cornerPixels };
}

/** Where, along a row, the paint's green channel crosses halfway to white. `fromRight` scans the
 *  outer edge of a right-hand corner inward; the result is a device-pixel position. */
function crossing(img: Image, yDev: number, r: Region, c: Corner, fromRight: boolean): number | null {
  const th = (255 + r.fillG) / 2;
  const xa = Math.round((c.cx - c.rx - 4) * S);
  const xb = Math.round((c.cx + c.rx + 4) * S);
  const step = fromRight ? -1 : 1;
  let x = fromRight ? xb : xa;
  const end = fromRight ? xa : xb;
  if (x < 0 || x >= img.w || yDev < 0 || yDev >= img.h) return null;
  let prevG = img.rgba[(yDev * img.w + x) * 4 + 1];
  for (x += step; step > 0 ? x <= end : x >= end; x += step) {
    if (x < 0 || x >= img.w) break;
    const g = img.rgba[(yDev * img.w + x) * 4 + 1];
    if ((prevG - th) * (g - th) <= 0 && prevG !== g) {
      const frac = (th - prevG) / (g - prevG);
      return (x - step) + step * frac;
    }
    prevG = g;
  }
  return null;
}

/** Sample rows across a corner's arc, in device px. */
function arcRows(c: Corner): number[] {
  const out: number[] = [];
  for (const f of [0.3, 0.5, 0.7]) {
    const y = c.sideY < 0 ? (c.cy - c.ry) + f * c.ry : (c.cy + c.ry) - f * c.ry;
    out.push(Math.round(y * S));
  }
  return out;
}

/** The largest half-coverage-crossing difference between two renders at any corner sample. */
function maxCrossingDelta(a: Image, b: Image, regions: Region[]): number {
  let worst = 0;
  for (const r of regions) {
    for (const c of corners(r)) {
      for (const y of arcRows(c)) {
        const ca = crossing(a, y, r, c, c.sideX > 0);
        const cb = crossing(b, y, r, c, c.sideX > 0);
        if (ca === null || cb === null) return 99;
        worst = Math.max(worst, Math.abs(ca - cb));
      }
    }
  }
  return worst;
}

/** A copy of `img` with one corner's outer edge pushed one device pixel inward, for the
 *  sensitivity check: the geometry guard has to reject it. */
function nudgeCorner(img: Image, r: Region, c: Corner): Image {
  const rgba = new Uint8Array(img.rgba);
  const xa = Math.round((c.cx - c.rx - 4) * S);
  const xb = Math.round((c.cx + c.rx + 4) * S);
  const step = c.sideX > 0 ? -1 : 1; // push the outer edge inward
  for (const y of arcRows(c)) {
    if (y < 0 || y >= img.h) continue;
    for (let x = step > 0 ? xa : xb; step > 0 ? x <= xb : x >= xa; x += step) {
      const sx = x + step;
      if (sx < 0 || sx >= img.w) continue;
      const o = (y * img.w + x) * 4, s = (y * img.w + sx) * 4;
      for (let ch = 0; ch < 3; ch++) rgba[o + ch] = img.rgba[s + ch];
    }
  }
  return { w: img.w, h: img.h, rgba };
}

const exe = build();
const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-borders-out-"));
const off = shot(exe, dir, "off", false);
const on = shot(exe, dir, "on", true);

const draws = Number(/gpu_raster: draws=(\d+)/.exec(on.stderr)?.[1] ?? "-1");
const fallbacks = Number(/fallbacks=(\d+)/.exec(on.stderr)?.[1] ?? "-1");
check("the rasterizer drew the shapes on the GPU", draws > 0, `draws=${draws}`);
check("no shape fell back to CoreGraphics", fallbacks === 0, `fallbacks=${fallbacks}`);

for (const r of REGIONS) {
  const d = diffRegion(off.image, on.image, r);
  const pct = d.edge > 0 ? (100 * d.over16) / d.edge : 0;
  if (r.radii === null) {
    check(`${r.name} matches the CoreGraphics render`, d.max <= (r.maxTol ?? 1),
          `max ${d.max}, mean ${d.mean.toFixed(3)}`);
    continue;
  }
  // Strict away from the corner diagonals; the accepted AA-model delta in their windows.
  const ok = d.mean <= 0.05 && pct <= 1 && d.cornerPixels > 0 && d.cornerMax <= CORNER_MAX;
  check(`${r.name} matches the CoreGraphics render`, ok,
        `strict max ${d.max}, mean ${d.mean.toFixed(3)}, edge ${d.edge}, over16 ${d.over16} ` +
        `(${pct.toFixed(2)}%), corner max ${d.cornerMax} over ${d.cornerPixels} px`);
}

// The curves have to be the same curve, not merely covered within a window: both renders' outer
// edge must cross half coverage at the same x within a fraction of a device pixel.
const delta = maxCrossingDelta(off.image, on.image, REGIONS);
check("the rounded corners are the same arc in both renders", delta <= 0.35,
      `worst crossing delta ${delta.toFixed(2)} device px`);

// Prove that guard is not vacuous: nudging one corner's edge by a single device pixel must fail it.
const rounded = REGIONS.find((r) => r.name === "rounded fill")!;
const first = corners(rounded)[0];
const nudged = nudgeCorner(on.image, rounded, first);
const nudgedDelta = maxCrossingDelta(off.image, nudged, [rounded]);
check("the arc check catches a one-pixel corner move", nudgedDelta > 0.35,
      `nudged crossing delta ${nudgedDelta.toFixed(2)} device px`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
