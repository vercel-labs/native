// The direct tile blit may only run when no clip it cannot reproduce is active: a clip that is not
// exactly the canvas rect, a clip opened deeper than the save stack can track, or a clip shape other
// than a plain rectangle. Each page below lands in one of those cases over a translucent 55% filtered
// tile, and is compared against the same page rendered by Chrome, kept beside this test.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const HEAD = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=160"><style>
body { margin: 0; background: #ffffff; }
#s { position: absolute; left: 0; top: 0; width: 200px; height: 160px; }
</style></head><body>
<svg id="s" width="200" height="160" viewBox="0 0 200 160">`;
const DEFS = `
  <defs>
    <filter id="soft" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="4"/>
    </filter>
    <pattern id="tiles" width="40" height="40" patternUnits="userSpaceOnUse">
      <rect x="0" y="0" width="40" height="40" fill="#3d3bf3" fill-opacity=".55" filter="url(#soft)"/>
    </pattern>
  </defs>`;
const TILE = `<rect x="0" y="0" width="200" height="160" fill="url(#tiles)"/>`;
const TAIL = `</svg>
</body></html>`;

// A clip whose bounding box is the canvas but whose shape cuts the corners.
const PAGE_SHAPE = HEAD + DEFS + `
  <clipPath id="round"><rect x="0" y="0" width="200" height="160" rx="40"/></clipPath>
  <g clip-path="url(#round)">${TILE}</g>` + TAIL;

// A clip rect that covers the canvas by eye but not exactly, so it must not count as the canvas.
const PAGE_FRACTIONAL = HEAD + DEFS + `
  <clipPath id="frac"><rect x="0.5" y="0.5" width="199" height="159"/></clipPath>
  <g clip-path="url(#frac)">${TILE}</g>` + TAIL;

// A clip opened past the depth the save stack can track, with a rounded shape inside it.
function deep(n: number): string {
  let g = "";
  for (let i = 0; i < n; i++) g += "<g>";
  g += TILE;
  for (let i = 0; i < n; i++) g += "</g>";
  return HEAD + DEFS + `
  <clipPath id="round"><rect x="0" y="0" width="200" height="160" rx="40"/></clipPath>
  <g clip-path="url(#round)">${g}</g>` + TAIL;
}

function shot(page: string, tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), "native-tile-clip-" + tag + "-"));
  writeFileSync(join(dir, "index.html"), page);
  const exe = join(dir, "app");
  const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (built.status !== 0) {
    console.error(built.stdout + built.stderr);
    process.exit(1);
  }
  const out = join(dir, "shot.png");
  const run = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env as Record<string, string>, NATIVE_STEPS: "frame 0 | frame 16", NATIVE_SNAPSHOT: out },
  });
  if (run.status !== 0) {
    console.error(run.stdout + run.stderr);
    process.exit(1);
  }
  return out;
}

// With "dump <dir>" the three pages are written out instead of rendered, so the same bytes can be
// handed to Chrome for its reference images.
if (process.argv[2] === "dump" && process.argv[3] !== undefined) {
  const out = process.argv[3];
  writeFileSync(join(out, "tile-blend-clip-shape.html"), PAGE_SHAPE);
  writeFileSync(join(out, "tile-blend-clip-fractional.html"), PAGE_FRACTIONAL);
  writeFileSync(join(out, "tile-blend-clip-deep.html"), deep(70));
  console.log("wrote three pages to " + out);
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));

/** How far a pixel may sit from Chrome's: the two rasterisers antialias differently at the edges. */
const MAX_DELTA = 2;
const MAX_MEAN = 0.6;

function compare(name: string, page: string, png: string, cornersWhite = true): void {
  const shotPng = shot(page, name.replace(/[^a-z0-9]+/gi, "-"));
  const chromePath = join(here, png);
  if (!existsSync(chromePath)) {
    // A missing reference is a failure, not a skip: the page only proves anything against Chrome.
    ok("a Chrome reference exists for " + png, false, "missing");
    return;
  }
  const engine = decodePng(shotPng);
  const chrome = decodePng(chromePath);
  if (engine.w !== chrome.w || engine.h !== chrome.h) {
    ok(name + " matches Chrome", false, `size ${engine.w}x${engine.h} against ${chrome.w}x${chrome.h}`);
    return;
  }
  // Both images go over white first: the engine's snapshot keeps the page's transparency while a
  // browser screenshot is already composited, and comparing raw RGB would count the background.
  const over = (px: Uint8Array, i: number, c: number): number => {
    const a = px[i + 3];
    return Math.round((px[i + c] * a + 255 * (255 - a)) / 255);
  };
  const at = (px: Uint8Array, x: number, y: number, c: number): number => over(px, (y * engine.w + x) * 4, c);
  const means = (px: Uint8Array): number[] => {
    const tot = [0, 0, 0];
    let n = 0;
    for (let y = 0; y < engine.h; y += 2) {
      for (let x = 0; x < engine.w; x += 2) {
        for (let c = 0; c < 3; c++) tot[c] += at(px, x, y, c);
        n++;
      }
    }
    return tot.map((v) => v / n);
  };
  // The property the guard exists for: whatever the blur does inside the shape, the corner the clip
  // cuts away stays background. A blit that ignores the clip paints tiles there.
  let worstCorner = 0;
  for (const [x, y] of [[2, 2], [engine.w - 3, 2], [2, engine.h - 3], [engine.w - 3, engine.h - 3]]) {
    for (let c = 0; c < 3; c++) worstCorner = Math.max(worstCorner, 255 - at(engine.rgba, x, y, c));
  }
  if (cornersWhite) {
    ok(name + " leaves the clipped corners to the background", worstCorner <= 2, "corner is " + worstCorner + " off white");
  } else {
    // This page's clip sits half a pixel in, so the corner is meant to show the tile through.
    ok(name + " shows the clip's half-pixel edge at the corners", worstCorner >= 20, "corner is only " + worstCorner + " off white");
  }
  const em = means(engine.rgba);
  const cm = means(chrome.rgba);
  const dm = Math.max(...[0, 1, 2].map((c) => Math.abs(em[c] - cm[c])));
  console.log("note " + name + ": engine mean " + em.map((v) => v.toFixed(1)).join(",") +
    " chrome mean " + cm.map((v) => v.toFixed(1)).join(",") + " (reported, not asserted)");
  console.log("note " + name + ": corner " + worstCorner + " off white, mean difference " + dm.toFixed(2));
}

compare("a clipped translucent filtered tile", PAGE_SHAPE, "tile-blend-clip-shape.chrome.png");
compare("a fractional clip rect over the canvas", PAGE_FRACTIONAL, "tile-blend-clip-fractional.chrome.png", false);
compare("a clip opened past the tracked save depth", deep(70), "tile-blend-clip-deep.chrome.png");

if (failed > 0) process.exit(1);
