// A fallback font's palette overrides are part of the run the glyphs are drawn with: the same
// missing primary family with two different @font-palette-values rules on a COLR fallback must
// paint red and blue, not both the first run's colour. The reference is Chrome's screenshot of the
// same page; the two runs used to share one host run id and both came out red.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   the fallback palette test renders through the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const here = import.meta.dirname;
const dir = mkdtempSync(join(tmpdir(), "native-font-palette-"));
copyFileSync(join(here, "font-palette", "fallback.html"), join(dir, "index.html"));
copyFileSync(join(here, "fonts", "COLR-palettes-test-font.ttf"), join(dir, "colr.ttf"));
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

const out = join(dir, "native.png");
const run = spawnSync(exe, [], { encoding: "utf8", env: {
  ...process.env, NATIVE_SNAPSHOT_COMPOSITED: out, NATIVE_COMPOSITOR_LIVE: "1",
} });
ok("the app snapshots", run.status === 0 && existsSync(out), (run.stderr ?? "").slice(-800));
if (run.status !== 0 || !existsSync(out)) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
const native = decodePng(out);
const chrome = decodePng(join(here, "font-palette", "chrome", "fallback.png"));
ok("the snapshot is the Chrome size", native.w === chrome.w && native.h === chrome.h,
   `${native.w}x${native.h} vs ${chrome.w}x${chrome.h}`);

/** The most common colour that is not the white page in a horizontal band, in device pixels. */
function dominant(img: Image, y0: number, y1: number): { color: [number, number, number]; count: number } {
  const counts = new Map<string, number>();
  for (let y = y0; y < Math.min(y1, img.h); y++) {
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * 4;
      const r = img.rgba[o], g = img.rgba[o + 1], b = img.rgba[o + 2];
      if (r > 245 && g > 245 && b > 245) continue;
      const key = `${r},${g},${b}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  let best = "0,0,0", bestCount = 0;
  for (const [key, count] of counts) if (count > bestCount) { best = key; bestCount = count; }
  const [r, g, b] = best.split(",").map(Number);
  return { color: [r, g, b], count: bestCount };
}

const RED = (c: [number, number, number]): boolean => c[0] > 180 && c[1] < 90 && c[2] < 90;
const BLUE = (c: [number, number, number]): boolean => c[2] > 180 && c[0] < 90 && c[1] < 90;

// The two line boxes: #a is at 6 CSS px and #b at 82, in a 160 px window, at 2x.
const chromeA = dominant(chrome, 12, 140), chromeB = dominant(chrome, 164, 300);
ok("the Chrome reference is red then blue", RED(chromeA.color) && BLUE(chromeB.color),
   `${chromeA.color} / ${chromeB.color}`);

const nativeA = dominant(native, 12, 140), nativeB = dominant(native, 164, 300);
ok("the first override paints red", RED(nativeA.color), `${nativeA.color} (${nativeA.count} px)`);
ok("the second override paints blue", BLUE(nativeB.color), `${nativeB.color} (${nativeB.count} px)`);
ok("the two lines are not the same run's colour",
   nativeA.color.join() !== nativeB.color.join(), `${nativeA.color} / ${nativeB.color}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
