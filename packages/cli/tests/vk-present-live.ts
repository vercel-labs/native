// Runs the window presenter harness against a private Xvfb and a private headless weston, both on
// Mesa lavapipe with the validation layer. The X11 run reads the window back and checks the
// colours; the Wayland run checks the frame counts. Both must print no validation message.
// Skips when Xvfb, weston, the Vulkan headers or lavapipe are missing.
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

const hasHeaders =
  existsSync("/usr/include/vulkan/vulkan.h") ||
  (process.env.VULKAN_SDK !== undefined && existsSync(join(process.env.VULKAN_SDK, "include", "vulkan", "vulkan.h")));
const icdDir = "/usr/share/vulkan/icd.d";
const icdName = existsSync(icdDir)
  ? readdirSync(icdDir).find((f) => f.startsWith("lvp_icd"))
  : undefined;
const hasXvfb = spawnSync("sh", ["-c", "command -v Xvfb"], { stdio: "ignore" }).status === 0;
const hasWeston = spawnSync("sh", ["-c", "command -v weston"], { stdio: "ignore" }).status === 0;
if (!hasHeaders || icdName === undefined || !hasXvfb || !hasWeston) {
  ok("skipped: Vulkan headers, lavapipe, Xvfb and weston are not all installed", true);
  console.log("\nall passed");
  process.exit(0);
}
const icd = join(icdDir, icdName);

const host = join(import.meta.dirname, "..", "host");
const dir = mkdtempSync(join(tmpdir(), "native-vk-present-"));
const runtime = join(dir, "runtime");
mkdirSync(runtime, { mode: 0o700 });
const bin = join(dir, "vk-present-live");
const wait = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms: number): void => { Atomics.wait(wait, 0, 0, ms); };

const waylandProtocols = ["wayland-client-protocol", "xdg-shell-client-protocol",
  "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
  "viewporter-client-protocol", "presentation-time-client-protocol",
  "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
  "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`));

// The harness runs under AddressSanitizer where the machine has it, and plainly where it does not.
const sanitize = spawnSync("cc", ["-print-file-name=libasan.so"], { encoding: "utf8" }).stdout.trim().startsWith("/");
const sanitizerFlags = sanitize ? ["-fsanitize=address", "-fno-omit-frame-pointer"] : [];
const asanEnv: NodeJS.ProcessEnv = sanitize
  ? { ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1:verify_asan_link_order=0" }
  : {};
if (!sanitize) console.log("note AddressSanitizer is not installed; running the live checks without it");
const build = spawnSync("cc", ["-O1", "-g", ...sanitizerFlags, "-Wall", "-Wextra", "-std=gnu11",
  "-DNATIVE_WINDOW_TEST", "-I", host, "-I", join(host, "vendor", "xcb"),
  "-I", join(host, "vendor", "xkbcommon"),
  join(import.meta.dirname, "vk-present-live.c"),
  join(host, "linux_window.c"), join(host, "linux_window_backend.c"),
  join(host, "linux_window_x11.c"), join(host, "linux_wayland.c"),
  join(host, "clipboard_transfer.c"), join(host, "compositor", "compositor.c"),
  join(host, "compositor", "vulkan.c"),
  join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
  ...waylandProtocols, "-o", bin, "-ldl", "-lpthread", "-lm",
  ...(sanitize ? ["-fsanitize=address"] : [])], { encoding: "utf8" });
ok("the presenter harness builds", build.status === 0, build.stderr.trim().slice(-1200));

/** A child run's output must carry the harness's checks and no validation message. */
function expectClean(label: string, result: { status: number | null; stdout: string; stderr: string }): void {
  const output = result.stdout + result.stderr;
  const validation = /VUID-|Validation Error|Validation Warning/.test(output);
  ok(`${label}: the harness passes`, result.status === 0, output.trim().slice(-800));
  ok(`${label}: the harness reports every check`, result.stdout.includes("all passed"),
     result.stdout.trim().slice(-500));
  ok(`${label}: the validation layer reports nothing`, !validation, output.slice(-800));
}

try {
  if (build.status === 0) {
    // X11: the window shows the picture, and a resize follows.
    const display = `:${60 + (process.pid % 100)}`;
    const xvfb = spawn("Xvfb", [display, "-screen", "0", "1024x768x24"], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100 && !existsSync(join("/tmp/.X11-unix", "X" + display.slice(1))); i++) sleep(30);
      ok("Xvfb starts", existsSync(join("/tmp/.X11-unix", "X" + display.slice(1))));
      if (existsSync(join("/tmp/.X11-unix", "X" + display.slice(1)))) {
        const env: NodeJS.ProcessEnv = { ...process.env, DISPLAY: display, XDG_RUNTIME_DIR: runtime,
          NATIVE_GPU_RASTER: "1", NATIVE_VK_VALIDATE: "1", VK_ICD_FILENAMES: icd,
          ...asanEnv };
        delete env.WAYLAND_DISPLAY;
        const run = spawnSync(bin, [], { encoding: "utf8", env, timeout: 60000 });
        expectClean("X11", run);
      }
    } finally {
      xvfb.kill("SIGTERM");
    }

    // Wayland: headless weston, the same frames, no readback outside the compositor.
    const socket = "native-vk-present";
    const weston = spawn("weston", ["--backend=headless", `--socket=${socket}`, "--width=800",
      "--height=600", "--idle-time=0"], {
      env: { ...process.env, XDG_RUNTIME_DIR: runtime }, stdio: "ignore" });
    try {
      for (let i = 0; i < 100 && !existsSync(join(runtime, socket)); i++) sleep(30);
      ok("weston starts headless", existsSync(join(runtime, socket)));
      if (existsSync(join(runtime, socket))) {
        const env: NodeJS.ProcessEnv = { ...process.env, WAYLAND_DISPLAY: socket,
          XDG_RUNTIME_DIR: runtime, NATIVE_GPU_RASTER: "1", NATIVE_VK_VALIDATE: "1",
          VK_ICD_FILENAMES: icd, ...asanEnv };
        delete env.DISPLAY;
        const run = spawnSync(bin, [], { encoding: "utf8", env, timeout: 60000 });
        expectClean("Wayland", run);
      }
    } finally {
      weston.kill("SIGTERM");
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
