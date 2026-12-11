// The Vulkan compositor backend's smoke test, built and run on a headless host with Mesa
// lavapipe. The C harness draws into its own offscreen target and reads the pixels back; this
// wrapper also requires the validation layer's zero-error gate (NATIVE_VK_VALIDATE=1) and checks
// the designed fallback: without NATIVE_GPU_RASTER a CPU device is not selected, so the backend
// answers NULL and the host keeps Cairo.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const cli = join(import.meta.dirname, "..");
const host = join(cli, "host");
const compositor = join(host, "compositor");
const harness = join(import.meta.dirname, "vk-backend-smoke.c");
const hasHeaders =
  existsSync("/usr/include/vulkan/vulkan.h") ||
  (process.env.VULKAN_SDK !== undefined && existsSync(join(process.env.VULKAN_SDK, "include", "vulkan", "vulkan.h")));

if (!hasHeaders) {
  ok("skipped: no Vulkan headers (install libvulkan-dev to run the GPU backend smoke)", true);
  console.log("\nall passed");
  process.exit(0);
}

// The software ICD lavapipe writes, under either the x86_64-suffixed or plain name.
const icdDir = "/usr/share/vulkan/icd.d";
const icdName = existsSync(icdDir)
  ? readdirSync(icdDir).find((f) => f.startsWith("lvp_icd"))
  : undefined;
if (icdName === undefined) {
  ok("skipped: Mesa lavapipe is not installed (install mesa-vulkan-drivers)", true);
  console.log("\nall passed");
  process.exit(0);
}
const icd = join(icdDir, icdName);

const dir = mkdtempSync(join(tmpdir(), "native-vk-smoke-"));
const bin = join(dir, "vk-backend-smoke");
try {
  const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-std=gnu11", "-I", host, harness,
    join(compositor, "vulkan.c"), join(compositor, "compositor.c"), "-o", bin, "-ldl", "-lm"],
    { encoding: "utf8" });
  ok("the Vulkan backend test builds", build.status === 0, build.stderr.trim().slice(-800));
  if (build.status === 0) {
    const run = spawnSync(bin, [], {
      encoding: "utf8",
      env: { ...process.env, NATIVE_GPU_RASTER: "1", NATIVE_VK_VALIDATE: "1", VK_ICD_FILENAMES: icd },
    });
    // The validation layer may write to stdout or stderr depending on the loader build: check
    // both so a message cannot slip past the gate.
    const output = run.stdout + run.stderr;
    const validation = /VUID-|Validation Error|Validation Warning/.test(output);
    ok("the backend draws and reads back on lavapipe", run.status === 0, run.stderr.trim().slice(-800));
    ok("the validation layer reports no error or warning", !validation, output.slice(-800));
    ok("the harness reports every pixel check", run.stdout.includes("all passed"), run.stdout.trim().slice(-500));

    // The designed default: a CPU device is not admitted without NATIVE_GPU_RASTER.
    const fallbackEnv: NodeJS.ProcessEnv = { ...process.env, VK_ICD_FILENAMES: icd };
    delete fallbackEnv.NATIVE_GPU_RASTER;
    delete fallbackEnv.NATIVE_GPU_SOFTWARE;
    const fallback = spawnSync(bin, [], { encoding: "utf8", env: fallbackEnv });
    ok("without NATIVE_GPU_RASTER a CPU device is not selected",
       fallback.status === 0 && fallback.stdout.includes("skip: no hardware Vulkan device"),
       fallback.stdout.trim().slice(-300));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
