// The Vulkan rasterizer through the Linux host's own entry points: one snapshot of a
// fills-only frame must be drawn as quads with no fallback, and one of a text frame must draw from
// the fallback cache. Both are compared byte for byte with the same display list replayed by
// Cairo (NATIVE_GPU_RASTER=0), on lavapipe with the validation layer gated on zero messages.
// Skips without Vulkan headers or lavapipe.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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

const host = join(import.meta.dirname, "..", "host");
const dir = mkdtempSync(join(tmpdir(), "native-vk-raster-host-"));
const bin = join(dir, "vk-raster-host");

const cflags = spawnSync("pkg-config", ["--cflags", "cairo", "freetype2", "fontconfig", "harfbuzz",
  "libpng", "libjpeg", "libgif", "dbus-1", "alsa", "sqlite3", "egl", "gl"], { encoding: "utf8" });
const libs = spawnSync("pkg-config", ["--libs", "cairo", "freetype2", "fontconfig", "harfbuzz",
  "libpng", "libjpeg", "libgif", "dbus-1", "alsa", "sqlite3", "egl", "gl"], { encoding: "utf8" });
ok("the host's pkg-config flags are available", cflags.status === 0 && libs.status === 0,
   (cflags.stderr + libs.stderr).trim().slice(-600));

const wayland = ["wayland-client-protocol", "xdg-shell-client-protocol",
  "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
  "viewporter-client-protocol", "presentation-time-client-protocol",
  "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
  "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`));

const build = spawnSync("cc", ["-O1", "-g", "-Wall", "-std=gnu11", "-DNATIVE_NO_FFMPEG",
  "-I", host, "-I", join(host, "vendor", "xcb"), "-I", join(host, "vendor", "xkbcommon"),
  ...cflags.stdout.trim().split(/\s+/),
  join(import.meta.dirname, "vk-raster-host.c"),
  join(host, "linux.c"), join(host, "audio.c"), join(host, "audio-decode.c"),
  join(host, "stb_vorbis_impl.c"), join(host, "svg-filter.c"),
  ...["linux_window.c", "linux_window_backend.c", "linux_window_x11.c", "linux_wayland.c",
    "clipboard_transfer.c", "compositor/vulkan.c", "compositor/gpu_vulkan.c"].map((name) => join(host, name)),
  join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
  ...wayland, ...libs.stdout.trim().split(/\s+/), "-ldl", "-lpthread", "-lm", "-o", bin],
  { encoding: "utf8" });
ok("the host raster harness builds", build.status === 0, build.stderr.trim().slice(-1400));

function run(label: string, gpu: boolean): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_HEADLESS: "1",
    NATIVE_GPU_RASTER: gpu ? "1" : "0", NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0" };
  if (gpu) {
    env.NATIVE_VK_VALIDATE = "1";
    env.VK_ICD_FILENAMES = icd;
  }
  return spawnSync(bin, [join(dir, `${label}-fills.rgba`), join(dir, `${label}-text.rgba`),
                         join(dir, `${label}-clip.rgba`)],
                   { encoding: "utf8", env, timeout: 60000 });
}

if (build.status === 0) {
  const cairo = run("cairo", false);
  ok("the Cairo run writes both snapshots", cairo.status === 0,
     (cairo.stderr + cairo.stdout).trim().slice(-800));
  const gpu = run("gpu", true);
  const output = gpu.stdout + gpu.stderr;
  ok("the GPU run writes both snapshots", gpu.status === 0, output.trim().slice(-800));
  ok("the validation layer reports nothing", !/VUID-|Validation Error|Validation Warning/.test(output),
     output.trim().slice(-800));

  const frames: string[][] = [];
  for (const m of gpu.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
    frames.push([m[1], m[2], m[3]]);
  }
  ok("the GPU run reports every frame", frames.length === 3, `${frames.length} counter lines`);
  if (frames.length === 3) {
    ok("the fills frame is drawn as quads with no fallback",
       Number(frames[0][0]) > 0 && Number(frames[0][2]) === 0, frames[0].join("/"));
    ok("the text frame draws from the fallback cache",
       Number(frames[1][0]) > 0 && Number(frames[1][2]) === 1, frames[1].join("/"));
    ok("the clipped text frame draws from the fallback cache",
       Number(frames[2][0]) > 0 && Number(frames[2][2]) === 1, frames[2].join("/"));
  }
  for (const name of ["fills", "text", "clip"]) {
    const a = join(dir, `cairo-${name}.rgba`);
    const b = join(dir, `gpu-${name}.rgba`);
    const same = existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));
    ok(`the GPU ${name} picture matches the Cairo replay byte for byte`, same, `${a} / ${b}`);
  }
}

rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
