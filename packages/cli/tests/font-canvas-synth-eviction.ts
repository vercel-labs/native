// SVG image text keeps the synthesis its shaped line was made with: a regular and a bold image of one
// face that has no bold file are shaped once, then a full repaint resolves 600 other sizes of the
// same face (past the 256-entry font bound, evicting their font), and the SVG text is drawn again
// from its cached shaped line. The bold run must still be drawn synthetically bold.
//
// The canvas text path the SVG painter uses takes its line from the line cache and reads the
// synthesis flag without re-resolving the font, so an evicted flag is what a later draw sees; the
// page therefore compares the bold run's ink against the regular run's on the same snapshot.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   the SVG synthetic-bold eviction test renders through the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const here = import.meta.dirname;
const dir = mkdtempSync(join(tmpdir(), "native-font-svg-synth-"));
copyFileSync(join(here, "font-svg", "bold.html"), join(dir, "index.html"));
copyFileSync(join(here, "font-svg", "regular.svg"), join(dir, "regular.svg"));
copyFileSync(join(here, "font-svg", "bold.svg"), join(dir, "bold.svg"));
copyFileSync(join(here, "fixtures", "inter-regular.ttf"), join(dir, "inter.ttf"));
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

const out = join(dir, "native.png");
// Frames run in order, so the churn lands after the first paint and the text is drawn again from
// its cached shape on later frames.
const steps = Array.from({ length: 126 }, (_, i) => `frame ${i * 16}`).join(" | ");
const run = spawnSync(exe, [], { encoding: "utf8", env: {
  ...process.env, NATIVE_SNAPSHOT_COMPOSITED: out, NATIVE_COMPOSITOR_LIVE: "1",
  NATIVE_DAMAGE: "0", NATIVE_STEPS: steps,
} });
ok("the app snapshots", run.status === 0 && existsSync(out), (run.stderr ?? "").slice(-800));
if (run.status !== 0 || !existsSync(out)) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
const native = decodePng(out);
ok("the snapshot is the window size", native.w === 840 && native.h === 320,
   `${native.w}x${native.h}`);

/** Dark ink in a horizontal band, in device pixels. */
function ink(img: Image, y0: number, y1: number): number {
  let count = 0;
  for (let y = y0; y < Math.min(y1, img.h); y++) {
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * 4;
      if (img.rgba[o] < 128 && img.rgba[o + 1] < 128 && img.rgba[o + 2] < 128) count++;
    }
  }
  return count;
}

// Two SVG images, one per weight, at 2x: 0..80 and 80..160 CSS px.
const regular = ink(native, 0, 159), bold = ink(native, 161, 320);
console.log(`# ink: regular ${regular}, bold ${bold} (${(bold / Math.max(1, regular)).toFixed(2)})`);
ok("the regular SVG text paints", regular > 1000, `${regular} px`);
ok("the bold SVG text keeps its synthetic bold after the eviction", bold > regular * 1.15,
   `regular ${regular}, bold ${bold}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
