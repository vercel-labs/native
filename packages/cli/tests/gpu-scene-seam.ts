// The GPU scene seam's cross-compile check: the shared scene builder compiles and runs with a
// host made of plain C only, on every OS. If a platform type (Metal, CoreText, CoreGraphics, a
// host display list) creeps back into compositor/gpu_scene.c or compositor/gpu_device.h, this
// fails to build where that platform's headers do not exist — which is the point of the seam.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-gpu-scene-seam-"));
const exe = join(dir, "gpu-scene-seam");

// The compositor's shared C files are what the scene builder needs to link: the chunk walk, the
// work split, the atlas. None of them has a platform header either.
const build = spawnSync("cc", [
  "-std=gnu11", "-O1", "-Wall", "-Wextra",
  "-Wno-unused-function", "-Wno-misleading-indentation",
  "-I", "host",
  "-o", exe,
  "tests/gpu-scene-seam.c",
  "host/compositor/compositor.c",
  "host/compositor/layers.c",
  "host/compositor/tiles.c",
  "host/compositor/chunks.c",
  "-lm",
], { encoding: "utf8" });

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

ok("the shared scene seam builds with no platform code", build.status === 0,
   (build.stderr ?? "").slice(-1600));

if (build.status === 0) {
  const run = spawnSync(exe, [], { encoding: "utf8" });
  ok("the shared scene builder runs", run.status === 0, (run.stderr ?? "").slice(-800));
  if (run.stdout) console.log(run.stdout.trimEnd());
}

rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
