// The ui_image shader's 180-degree mirror: a media chunk under a 180-degree turn draws its box
// with GPU_IMAGE_FLIP_X | GPU_IMAGE_FLIP_Y, and the mirror is inside the source rectangle. The
// harness draws a sliced quad (a border image's part) with a colour per source texel and compares
// every pixel with the slice reversed in place, in both the linear and the nearest sample paths.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnClang } from "./mac/clang.ts";

if (process.platform !== "darwin") {
  console.log("ok   skipped: the image flip harness is macOS only");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-image-flip-"));
const exe = join(dir, "gpu-raster-image-flip");
const build = spawnClang([
  "-fobjc-arc", "-O2", "-Wall",
  "-I", "host/compositor",
  "-o", exe,
  "tests/gpu-raster-image-flip.m",
  "-framework", "Metal",
  "-framework", "Foundation",
], { stdio: "inherit" });
if (build.status !== 0) {
  console.error("native: could not build the image flip test");
  process.exit(1);
}

const run = spawnSync(exe, [
  "host/compositor/gpu_types.h",
  "host/compositor/gpu_media_flags.h",
  "host/compositor/shaders.metal",
], { stdio: "inherit" });
if (run.status === 0) console.log("all passed");
process.exit(run.status === 0 ? 0 : 1);
