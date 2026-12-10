// A cancelled GPU frame must drop the canvas readers it registered. The harness draws a scene
// whose second draw fails the encode after the tracked canvas has been encoded, so the frame's
// command buffer is never committed, then cancels the frame and asserts the reader table is
// empty. Without the cancel dropping uncommitted readers the entry survives (readers=1).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareMetalShaders } from "../compiler/native-host.ts";
import { spawnClang } from "./mac-compiler.ts";

if (process.platform !== "darwin") {
  console.log("ok   the reader-table harness runs the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-reader-cancel-"));
const shaders = prepareMetalShaders("host", dir);
if (shaders === null) {
  console.error("native: could not prepare the compositor's shaders");
  process.exit(1);
}
if (!shaders.precompiled) {
  console.log(`note the compositor's shaders are not precompiled: ${shaders.note}`);
}

const frameworks = ["AppKit", "CoreText", "CoreGraphics", "ImageIO", "Foundation", "OpenGL",
  "IOSurface", "CoreImage", "Metal", "QuartzCore", "AudioToolbox", "AudioUnit", "CoreAudio",
  "AVFoundation", "CoreVideo", "CoreMedia"].flatMap((f) => ["-framework", f]);

// The host translation unit includes the compositor, and its CoreGraphics canvas path calls the
// SVG filter and audio helpers, so those compile alongside it.
const objs = [join(dir, "reader-cancel.o")];
const build = spawnClang([
  "-fobjc-arc", "-O2", "-Wall", "-c",
  "-I", "host", "-I", dir,
  "tests/gpu-raster-reader-cancel.m", "-o", objs[0],
], { encoding: "utf8" });
if (build.status !== 0) {
  console.error("native: could not build the reader-table harness");
  console.error((build.stderr ?? "").slice(-4000));
  process.exit(1);
}
for (const source of ["audio.c", "audio-decode.c", "stb_vorbis_impl.c", "svg-filter.c"]) {
  const obj = join(dir, `${source}.o`);
  const made = spawnSync("cc", ["-c", "-O2", "-Wall", "-std=gnu11", "-I", "host",
    join("host", source), "-o", obj], { encoding: "utf8" });
  if (made.status !== 0) {
    console.error(`native: could not build ${source}`);
    console.error((made.stderr ?? "").slice(-4000));
    process.exit(1);
  }
  objs.push(obj);
}
const exe = join(dir, "gpu-raster-reader-cancel");
const link = spawnClang([...objs, ...frameworks, "-lsqlite3", "-o", exe], { encoding: "utf8" });
if (link.status !== 0) {
  console.error("native: could not link the reader-table harness");
  console.error((link.stderr ?? "").slice(-4000));
  process.exit(1);
}

const run = spawnSync(exe, [], { encoding: "utf8", timeout: 300000 });
const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
for (const line of log.split("\n")) {
  if (line.startsWith("gpu-raster-reader-cancel:")) console.log(`# ${line}`);
}
if (run.status !== 0) {
  console.error("native: the reader-table harness failed");
  console.error(log.slice(-4000));
  process.exit(1);
}
console.log("ok   a cancelled frame leaves no canvas reader behind");
console.log("\nall passed");
