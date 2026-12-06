// The group texture pool is bounded by bytes: a page of oversized group layers must not add a
// frame's worth of new textures to the pool on every repaint. The harness draws 64 blurred-group
// layers for 40 frames and asserts the pool never passes 64 MB; without the byte bound the reuse
// path is uncharged and the pool grows by about 64 MB a frame.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareMetalShaders } from "../compiler/native-host.ts";

if (process.platform !== "darwin") {
  console.log("ok   the group-pool harness runs the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-raster-group-pool-"));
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
const objs = [join(dir, "group-pool.o")];
const build = spawnSync("clang", [
  "-fobjc-arc", "-O2", "-Wall", "-c",
  "-I", "host", "-I", dir,
  "tests/gpu-raster-group-pool.m", "-o", objs[0],
], { encoding: "utf8" });
if (build.status !== 0) {
  console.error("native: could not build the group-pool harness");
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
const exe = join(dir, "gpu-raster-group-pool");
const link = spawnSync("clang", [...objs, ...frameworks, "-lsqlite3", "-o", exe], { encoding: "utf8" });
if (link.status !== 0) {
  console.error("native: could not link the group-pool harness");
  console.error((link.stderr ?? "").slice(-4000));
  process.exit(1);
}

const run = spawnSync(exe, [], { encoding: "utf8", timeout: 300000 });
const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
const lines = log.split("\n").filter((line) => line.startsWith("gpu-raster-group-pool:"));
for (const line of lines.slice(0, 4)) console.log(`# ${line}`);
if (lines.length > 8) {
  console.log(`# ... ${lines.length - 8} more`);
  for (const line of lines.slice(-4)) console.log(`# ${line}`);
}
if (run.status !== 0) {
  console.error("native: the group-pool harness failed");
  console.error(log.slice(-4000));
  process.exit(1);
}
console.log("ok   the group texture pool stays inside its byte budget");
console.log("\nall passed");
