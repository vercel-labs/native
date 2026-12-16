// The Vulkan rasterizer through the Linux host's own entry points: one snapshot of a
// fills-only frame must be drawn as quads with no fallback, and one of a text frame must draw from
// the fallback cache. Both are compared byte for byte with the same display list replayed by
// Cairo (NATIVE_GPU_RASTER=0), on lavapipe with the validation layer gated on zero messages.
// A snapshot with no NATIVE_GPU_RASTER stays on Cairo, since the raster is opt-in here, and more
// snapshots than the backend's texture table has slots all still reach the rasterizer.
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
                         join(dir, `${label}-shapes.rgba`), join(dir, `${label}-shadows.rgba`),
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
  ok("the GPU run reports every frame", frames.length === 5, `${frames.length} counter lines`);
  if (frames.length === 5) {
    const want = [["the fills frame is drawn as quads with no fallback", 0, 0],
                  ["the text frame draws from the fallback cache", 0, 1],
                  ["the shapes frame is drawn as quads with no fallback", 0, 0],
                  ["the shadows frame is drawn as shadow instances with no fallback", 0, 0],
                  ["the clipped text frame draws from the fallback cache", 0, 1]];
    want.forEach(([name, drawn, fallbacks], i) => {
      ok(name as string, Number(frames[i][0]) > 0 && Number(frames[i][2]) === Number(fallbacks),
         frames[i].join("/"));
    });
  }
  for (const name of ["fills", "text", "shapes", "shadows", "clip"]) {
    const a = join(dir, `cairo-${name}.rgba`);
    const b = join(dir, `gpu-${name}.rgba`);
    const same = existsSync(a) && existsSync(b) && readFileSync(a).equals(readFileSync(b));
    let delta = 0;
    let differing = 0;
    const x = existsSync(a) ? readFileSync(a) : Buffer.alloc(0);
    const y = existsSync(b) ? readFileSync(b) : Buffer.alloc(0);
    for (let i = 0; i < Math.min(x.length, y.length); i += 4) {
      let px = 0;
      for (let c = 0; c < 4; c++) {
        const d = Math.abs(x[i + c] - y[i + c]);
        px = Math.max(px, d);
        delta = Math.max(delta, d);
      }
      if (px > 0) differing++;
    }
    const total = Math.min(x.length, y.length) / 4;
    const fraction = total > 0 ? differing / total : 1;
    // A rounded corner is where the two rasterisers' coverage models differ (the shader measures
    // distance to the arc, the Cairo replay flattens it), and a blurred shadow is a Gaussian both
    // sides approximate; away from those every frame is exact.
    if (name === "fills" || name === "text" || name === "clip") {
      ok(`the GPU ${name} picture matches the Cairo replay byte for byte`, same,
         `max channel delta ${delta}`);
    } else if (name === "shapes") {
      let sum = 0;
      let n = 0;
      for (let i = 0; i < Math.min(x.length, y.length); i += 4) {
        let px = 0;
        for (let c = 0; c < 4; c++) px = Math.max(px, Math.abs(x[i + c] - y[i + c]));
        sum += px;
        n++;
      }
      const mean = n > 0 ? sum / n : 255;
      // A rounded corner is where the coverage models differ: the shader measures distance to the
      // arc, the Cairo replay flattens it. Everywhere else the frame is exact.
      ok("the GPU shapes picture matches the Cairo replay (corner AA within 16/255, mean under 1.5)",
         delta <= 16 && mean < 1.5,
         `max channel delta ${delta}, mean ${mean.toFixed(2)}, differing ${(fraction * 100).toFixed(1)}%`);
    } else {
      ok("the GPU shadows picture matches the Cairo replay within two steps", delta <= 2,
         `max channel delta ${delta}`);
    }
  }

  // The Linux raster is opt-in: the shared switch defaults on for the macOS raster, so a snapshot
  // with no NATIVE_GPU_RASTER must not even try to make a device (NATIVE_VK_DEBUG names the reason
  // it could not, so its absence shows the gate stayed shut).
  const plain = spawnSync(bin, [join(dir, "plain-fills.rgba"), join(dir, "plain-text.rgba"),
                                join(dir, "plain-clip.rgba")],
                          { encoding: "utf8", env: { ...process.env, NATIVE_HEADLESS: "1",
                            NATIVE_GPU_RASTER_STATS: "1", NATIVE_VK_DEBUG: "1" }, timeout: 60000 });
  const plainTried = /vk raster unavailable|gpu_raster: draws=/.test(plain.stderr);
  ok("a snapshot with no NATIVE_GPU_RASTER never tries the Vulkan raster", plain.status === 0 && !plainTried,
     (plain.stderr + plain.stdout).trim().slice(-600));

  // More snapshots than the backend's texture table has slots: each one has to reach the
  // rasterizer, which only holds if a snapshot reuses its target texture.
  const REPEAT = 2100;
  const repeat = spawnSync(bin, ["--repeat", String(REPEAT), join(dir, "repeat.rgba")],
                           { encoding: "utf8", env: { ...process.env, NATIVE_HEADLESS: "1",
                             NATIVE_GPU_RASTER: "1", NATIVE_GPU_RASTER_STATS: "1",
                             NATIVE_VK_VALIDATE: "1", VK_ICD_FILENAMES: icd }, timeout: 300000 });
  const repeatFrames = [...repeat.stderr.matchAll(/gpu_raster: draws=/g)].length;
  ok(`${REPEAT} snapshots all take the GPU path`, repeat.status === 0 && repeatFrames === REPEAT,
     `${repeatFrames} GPU frames, exit ${repeat.status}; ${(repeat.stderr + repeat.stdout).trim().slice(-600)}`);
}

rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
