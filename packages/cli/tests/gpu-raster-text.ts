// Stage D's standalone text test: compiles tests/gpu-raster-text.m with the atlas and CoreText
// glyph source, builds the compositor's shaders (which now carry the glyph pipelines), and runs
// the harness. The harness paints each case through today's CoreGraphics replay and through the
// GPU glyph atlas, and fails when a case is outside the design's per-category tolerance.
//   node tests/gpu-raster-text.ts
//
// macOS only: CoreText and Metal are the reference and the target.

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareMetalShaders } from "../compiler/native-host.ts";
import { spawnClang } from "./mac-compiler.ts";

if (process.platform !== "darwin") {
  console.log("ok   text through the glyph atlas is macOS only (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const here = import.meta.dirname;
const host = join(here, "..", "host");
const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-text-"));
const shaders = prepareMetalShaders(host, dir);
if (shaders === null || !shaders.precompiled) {
  console.log(`note the compositor's shaders are not precompiled: ${shaders?.note ?? "no header"}`);
}

const exe = join(dir, "gpu-raster-text");
const build = spawnClang([
  "-fobjc-arc", "-O2", "-Wall", "-Wno-unused-function",
  "-I", join(host, "compositor"),
  "-I", dir,
  "-o", exe,
  join(here, "gpu-raster-text.m"),
  join(host, "compositor", "gpu_atlas.c"),
  join(host, "compositor", "gpu_text_mac.m"),
  "-framework", "Metal",
  "-framework", "QuartzCore",
  "-framework", "Foundation",
  "-framework", "CoreText",
  "-framework", "CoreGraphics",
], { encoding: "utf8", stdio: "inherit" });
if (build.status !== 0) {
  console.error("native: could not build the glyph-atlas text harness");
  process.exit(1);
}

// A dump directory keeps every case's two pictures as PPM for a look; the suite ignores it.
const dump = process.env.GPU_TEXT_DUMP;
const args = ["--font", join(here, "fonts", "Geist-Variable-Subset.ttf")];
if (dump !== undefined) args.push("--dump", dump);
if (process.env.GPU_TEXT_TUNE !== undefined) args.push("--tune", process.env.GPU_TEXT_TUNE);

const run = spawnSync(exe, args, { stdio: "inherit" });
process.exit(run.status === 0 ? 0 : 1);
