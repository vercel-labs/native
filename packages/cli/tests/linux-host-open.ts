// The app host's own window path (host_open), not the window layer's in isolation: the host must
// open through the backend dispatcher, so a Wayland-only session gets a Wayland window and an
// X11-only session gets an X11 one. tests/linux-host-open.c drives host_open and checks what each
// backend reports back; this builds it with the host's own sources and libraries and runs it once
// under Xvfb alone and once under a headless Weston with no DISPLAY.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

if (process.platform !== "linux") {
  console.log("ok   the Linux host window path is Linux's (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const cli = join(import.meta.dirname, "..");
const host = join(cli, "host");
const dir = mkdtempSync(join(tmpdir(), "native-host-open-"));
const bin = join(dir, "linux-host-open");

// The same sources and libraries an app links for its Linux host (minus the FFmpeg prefix and the
// runtime), so this exercises the shipped host entry point.
const cflags = spawnSync("pkg-config", ["--cflags", "cairo", "freetype2", "fontconfig", "harfbuzz",
  "libpng", "libjpeg", "libgif", "dbus-1", "alsa", "sqlite3", "egl", "gl"], { encoding: "utf8" });
const libs = spawnSync("pkg-config", ["--libs", "cairo", "freetype2", "fontconfig", "harfbuzz",
  "libpng", "libjpeg", "libgif", "dbus-1", "alsa", "sqlite3", "egl", "gl"], { encoding: "utf8" });
ok("the host's pkg-config flags are available", cflags.status === 0 && libs.status === 0,
   (cflags.stderr + libs.stderr).trim().slice(-600));

if (cflags.status === 0 && libs.status === 0) {
  const wayland = ["wayland-client-protocol", "xdg-shell-client-protocol",
    "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
    "viewporter-client-protocol", "presentation-time-client-protocol",
    "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
    "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`));
  const build = spawnSync("cc", ["-O1", "-g", "-Wall", "-std=gnu11", "-DNATIVE_NO_FFMPEG",
    "-DNATIVE_WINDOW_TEST", "-I", host, "-I", join(host, "vendor", "xcb"),
    "-I", join(host, "vendor", "xkbcommon"), ...cflags.stdout.trim().split(/\s+/),
    join(import.meta.dirname, "linux-host-open.c"),
    join(host, "linux.c"), join(host, "audio.c"), join(host, "audio-decode.c"),
    join(host, "stb_vorbis_impl.c"), join(host, "svg-filter.c"),
    ...["linux_window.c", "linux_window_backend.c", "linux_window_x11.c", "linux_wayland.c",
      "clipboard_transfer.c", "compositor/vulkan.c", "compositor/gpu_vulkan.c"].map((name) => join(host, name)),
    join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
    ...wayland, ...libs.stdout.trim().split(/\s+/), "-ldl", "-lpthread", "-lm", "-o", bin],
    { encoding: "utf8" });
  ok("the host-path harness builds", build.status === 0, (build.stderr ?? "").slice(-1400));

  // A build without Vulkan headers at all: the compositor's Vulkan source is an empty translation
  // unit and the host keeps its Cairo window path. This is what a machine without libvulkan-dev
  // builds, and what the CI lanes without the GPU packages exercise.
  const binNoVk = join(dir, "linux-host-open-novk");
  const buildNoVk = spawnSync("cc", ["-O1", "-g", "-Wall", "-std=gnu11", "-DNATIVE_NO_FFMPEG",
    "-DNATIVE_NO_VULKAN", "-DNATIVE_WINDOW_TEST", "-I", host, "-I", join(host, "vendor", "xcb"),
    "-I", join(host, "vendor", "xkbcommon"), ...cflags.stdout.trim().split(/\s+/),
    join(import.meta.dirname, "linux-host-open.c"),
    join(host, "linux.c"), join(host, "audio.c"), join(host, "audio-decode.c"),
    join(host, "stb_vorbis_impl.c"), join(host, "svg-filter.c"),
    ...["linux_window.c", "linux_window_backend.c", "linux_window_x11.c", "linux_wayland.c",
      "clipboard_transfer.c", "compositor/vulkan.c", "compositor/gpu_vulkan.c"].map((name) => join(host, name)),
    join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
    ...wayland, ...libs.stdout.trim().split(/\s+/), "-ldl", "-lpthread", "-lm", "-o", binNoVk],
    { encoding: "utf8" });
  ok("the host builds without Vulkan headers", buildNoVk.status === 0,
     (buildNoVk.stderr ?? "").slice(-1400));

  const has = (command: string): boolean =>
    spawnSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" }).status === 0;

  if (build.status === 0 && has("Xvfb")) {
    const display = `:${60 + (process.pid % 100)}`;
    const xvfb = spawn("Xvfb", [display, "-screen", "0", "1024x768x24"], { stdio: "ignore" });
    try {
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 100 && !existsSync(join("/tmp/.X11-unix", "X" + display.slice(1))); i++) {
        Atomics.wait(wait, 0, 0, 30);
      }
      ok("Xvfb starts", existsSync(join("/tmp/.X11-unix", "X" + display.slice(1))));
      if (existsSync(join("/tmp/.X11-unix", "X" + display.slice(1)))) {
        const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: display, NATIVE_SCALE: "2.5" };
        delete env.WAYLAND_DISPLAY;
        delete env.XDG_RUNTIME_DIR;
        // With lavapipe the host's own present path runs through the Vulkan window presenter, so
        // the frame and the teardown are exercised for real; the validation layer is the gate.
        const icdDir = "/usr/share/vulkan/icd.d";
        const icdName = existsSync(icdDir) ? readdirSync(icdDir).find((f) => f.startsWith("lvp_icd")) : undefined;
        if (icdName !== undefined && existsSync("/usr/include/vulkan/vulkan.h")) {
          env.NATIVE_GPU_RASTER = "1";
          env.NATIVE_VK_VALIDATE = "1";
          env.NATIVE_VK_DEBUG = "1";
          env.VK_ICD_FILENAMES = join(icdDir, icdName);
        }
        const snap = join(dir, "damage.rgba");
        const plain = join(dir, "damage-plain.rgba");
        const r = spawnSync(bin, ["x11", snap, plain], { encoding: "utf8", env, timeout: 20000 });
        if (buildNoVk.status === 0) {
          const envNoVk: NodeJS.ProcessEnv = { ...env };
          delete envNoVk.NATIVE_GPU_RASTER;
          delete envNoVk.NATIVE_VK_VALIDATE;
          delete envNoVk.NATIVE_VK_DEBUG;
          delete envNoVk.VK_ICD_FILENAMES;
          const rn = spawnSync(binNoVk, ["x11"], { encoding: "utf8", env: envNoVk, timeout: 20000 });
          // A machine without the X11 libraries the host opens at run time says so and passes:
          // the host's own probe is what decides, and a missing library is no failure of the build
          // this check is about.
          const rnOut = `${rn.stdout ?? ""}${rn.stderr ?? ""}`;
          const rnSkipped = (rn.stdout ?? "").includes("SKIP host-open x11");
          if (rnSkipped) console.log("ok   X11-only: the X11 libraries are not installed (skipped)");
          ok("X11-only: a host built without Vulkan opens the window",
             rn.status === 0 && ((rn.stdout ?? "").includes("PASS host-open x11") || rnSkipped),
             rnOut.trim().slice(-600));
        }
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        const passed = (r.stdout ?? "").includes("PASS host-open x11");
        const skipped = (r.stdout ?? "").includes("SKIP host-open x11");
        if (skipped) console.log("ok   X11-only: the X11 libraries are not installed (skipped)");
        ok("X11-only: host_open opens an X11 window", r.status === 0 && (passed || skipped),
           out.trim().slice(-800));
        // The presenter checks read the frame the X11 run presented, so a run that skipped (no
        // X11 libraries) has none to check.
        if (env.NATIVE_GPU_RASTER !== undefined && !skipped) {
          ok("X11-only: the host creates the window presenter",
             out.includes("vk backend created (presenting)"), out.trim().slice(-800));
          ok("X11-only: the host's presenter frame is validation-clean",
             !/VUID-|Validation Error|Validation Warning/.test(out), out.trim().slice(-800));
        }
      }
    } finally {
      xvfb.kill("SIGTERM");
    }
  } else if (build.status === 0) {
    console.log("ok   Xvfb is not installed on this machine (skipped)");
  }

  if (build.status === 0 && has("weston")) {
    const runtime = join(dir, "wayland-runtime");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    const socket = "host-open";
    // The headless backend needs no X server, so this session is Wayland-only.
    const weston = spawn("weston", ["--backend=headless", `--socket=${socket}`, "--width=800",
      "--height=600", "--idle-time=0"], {
      env: { ...process.env, XDG_RUNTIME_DIR: runtime } as NodeJS.ProcessEnv, stdio: "ignore",
    });
    try {
      const wait = new Int32Array(new SharedArrayBuffer(4));
      for (let i = 0; i < 100 && !existsSync(join(runtime, socket)); i++) Atomics.wait(wait, 0, 0, 30);
      ok("weston starts headless", existsSync(join(runtime, socket)));
      if (existsSync(join(runtime, socket))) {
        const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: socket };
        delete env.DISPLAY;
        delete env.NATIVE_SCALE;
        const r = spawnSync(bin, ["wayland"], { encoding: "utf8", env, timeout: 20000 });
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        ok("Wayland-only: host_open opens a Wayland window", r.status === 0 && (r.stdout ?? "").includes("PASS host-open wayland"),
           out.trim().slice(-800));
      }
    } finally {
      weston.kill("SIGTERM");
    }
  } else if (build.status === 0) {
    console.log("ok   weston is not installed on this machine (skipped)");
  }
}

rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
