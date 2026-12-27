// The Vulkan rasterizer's first-pixels check: the shared scene builder lowers a display list of
// solid fills, the Vulkan device draws them, the pixels read back match the colours the list
// named, a text chunk reaches the host's raster and is served from the fallback cache, and a
// primitive the encoder cannot draw makes it decline instead of painting a partial frame. Runs on
// Mesa lavapipe with the validation layer gated on zero messages. Skips without Vulkan headers or
// lavapipe.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const hasHeaders =
  existsSync("/usr/include/vulkan/vulkan.h") ||
  (process.env.VULKAN_SDK !== undefined && existsSync(join(process.env.VULKAN_SDK, "include", "vulkan", "vulkan.h")));
const icdDir = "/usr/share/vulkan/icd.d";
const icdName = existsSync(icdDir)
  ? readdirSync(icdDir).find((f) => f.startsWith("lvp_icd"))
  : undefined;
if (!hasHeaders || icdName === undefined) {
  ok("skipped: no Vulkan headers or Mesa lavapipe (install libvulkan-dev mesa-vulkan-drivers)", true);
  console.log("\nall passed");
  process.exit(0);
}
const icd = join(icdDir, icdName);

const dir = mkdtempSync(join(tmpdir(), "native-vk-raster-seam-"));
const exe = join(dir, "vk-raster-seam");
const build = spawnSync("cc", [
  "-std=gnu11", "-O1", "-Wall", "-Wextra", "-Wno-unused-function", "-Wno-misleading-indentation",
  "-I", "host", "-I", "host/compositor", "-o", exe,
  "tests/vk-raster-seam.c",
  "host/compositor/compositor.c", "host/compositor/layers.c", "host/compositor/tiles.c",
  "host/compositor/chunks.c", "host/compositor/vulkan.c", "host/compositor/gpu_vulkan.c",
  "-ldl", "-lm",
], { encoding: "utf8" });
ok("the Vulkan raster harness builds", build.status === 0, build.stderr.trim().slice(-1200));

if (build.status === 0) {
  const run = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_GPU_RASTER: "1", NATIVE_VK_VALIDATE: "1", VK_ICD_FILENAMES: icd },
  });
  const output = run.stdout + run.stderr;
  ok("the raster harness passes", run.status === 0, output.trim().slice(-800));
  ok("the harness reports every pixel check", run.stdout.includes("all passed"),
     run.stdout.trim().slice(-500));
  ok("the validation layer reports nothing", !/VUID-|Validation Error|Validation Warning/.test(output),
     output.trim().slice(-800));
}

rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
