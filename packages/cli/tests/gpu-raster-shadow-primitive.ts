// The box-shadow primitive on the GPU: each case is drawn by today's CoreGraphics path, by the
// ui_shadow Metal shader and by Chrome, and the three are compared. Interiors, axis-aligned edges
// and straight edges are exact against Chrome and CoreGraphics; a blurred shadow's profile is
// held to 3/255 against Chrome. Anti-aliased curved and rotated edges are recorded against both
// (Chrome quantizes its curve coverage; CoreGraphics's replay clears a shadow's punch while a
// zero shadow is still set, so it clears the punch edge twice); the WPT reftests carry the
// tolerance for those edges.
//   npm test
//
// The Chrome references in gpu-raster/shadows/chrome are Chrome for Testing 158.0.8127.107 at
// 2x. To make them again, build the harness as below, run it with `pages DIR` to write one HTML
// page per case, screenshot each page in a 280x220 CSS window at device scale 2 (the top-left
// 280x220 device pixels are the 140x110 CSS viewport at 2x), and save the PNGs under those names.

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnClang } from "./mac-compiler.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the box-shadow primitive parity test is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-shadow-primitive-"));
const exe = join(dir, "gpu-raster-shadows");
const build = spawnClang([
  "-fobjc-arc", "-O2", "-Wall",
  "-I", "host/compositor",
  "-o", exe,
  "tests/gpu-raster-shadow-primitive.m",
  "-framework", "Metal",
  "-framework", "QuartzCore",
  "-framework", "Foundation",
  "-framework", "CoreGraphics",
  "-framework", "ImageIO",
], { stdio: "inherit" });
if (build.status !== 0) {
  console.error("native: could not build the box-shadow primitive parity test");
  process.exit(1);
}

const run = spawnSync(exe, [
  "host/compositor/gpu_types.h",
  "host/compositor/shaders.metal",
  "chrome", "tests/gpu-raster/shadows/chrome",
], { stdio: "inherit" });
process.exit(run.status === 0 ? 0 : 1);
