// A bold line stays synthetically bold while a full repaint churns 600 other sizes of the same
// face (past the 256-entry font bound, so the bold line's font is evicted and re-resolved many
// times). Chrome's screenshot of the same page is the reference.
//
// Measured on the head before the cache change (9c02a325), with the host's font resolutions,
// evictions and synthesis-flag reads traced: 2404 resolutions and 2148 evictions, including the
// bold line's own key (64/70700 evicted once, resolved once), and no draw found the flag
// missing. The replay's text draw calls font_for at the top of every run, so a draw re-resolves —
// and re-registers the flag for — any font the churn evicted; the flag can only be missing if
// another thread evicts it between that call and the flag read, which four raster workers did not
// reproduce. So this test passes on both heads: it pins the visible behaviour, and the review
// claim that an evicted flag makes a cached line draw regular is not reproducible through the
// paint path.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "darwin") {
  console.log("ok   the synthetic-bold eviction test renders through the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const here = import.meta.dirname;
const dir = mkdtempSync(join(tmpdir(), "native-font-synth-"));
copyFileSync(join(here, "font-synth", "bold.html"), join(dir, "index.html"));
copyFileSync(join(here, "fixtures", "inter-regular.ttf"), join(dir, "inter.ttf"));
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-800));
if (build.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

const out = join(dir, "native.png");
// Frames run in order with their timers, so the churn (at 50 ms) lands after the first paint and
// the line is painted again from its cached shape on later frames.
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
const chrome = decodePng(join(here, "font-synth", "chrome", "bold.png"));
ok("the snapshot is the Chrome size", native.w === chrome.w && native.h === chrome.h,
   `${native.w}x${native.h} vs ${chrome.w}x${chrome.h}`);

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

// #regular is at 6 CSS px and #bold at 82, in a 160 px window, at 2x.
const chromeRegular = ink(chrome, 12, 152), chromeBold = ink(chrome, 164, 304);
const nativeRegular = ink(native, 12, 152), nativeBold = ink(native, 164, 304);
const chromeRatio = chromeBold / chromeRegular;
console.log(`# ink: chrome ${chromeRegular}/${chromeBold} (${chromeRatio.toFixed(2)}), ` +
            `native ${nativeRegular}/${nativeBold} (${(nativeBold / nativeRegular).toFixed(2)})`);
ok("the Chrome reference's bold line is heavier", chromeRatio > 1.15, chromeRatio.toFixed(2));

ok("the regular line paints", nativeRegular > 1000, `${nativeRegular} px`);
ok("the bold line keeps its synthetic bold after eviction",
   nativeBold > nativeRegular * 1.15, `${nativeRegular} / ${nativeBold}`);
ok("the bold line's weight is close to Chrome's",
   Math.abs(nativeBold / nativeRegular - chromeRatio) < 0.35,
   `native ${(nativeBold / nativeRegular).toFixed(2)}, chrome ${chromeRatio.toFixed(2)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
