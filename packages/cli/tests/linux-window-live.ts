// Runs the live Wayland window harness against a private headless weston. Skips when weston is not
// installed, which is the case on most CI machines; the pure helper test still runs there.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const probe = spawnSync("weston", ["--version"], { encoding: "utf8" });
const xprobe = spawnSync("Xvfb", ["-help"], { encoding: "utf8" });
if (probe.error !== undefined || probe.status !== 0 || xprobe.error !== undefined) {
  ok("skipped: weston and Xvfb are not both installed", true);
  console.log("\nall passed");
  process.exit(0);
}

const host = join(import.meta.dirname, "..", "host");
const dir = mkdtempSync(join(tmpdir(), "native-weston-"));
const socket = "native-test";
const runtime = join(dir, "runtime");
mkdirSync(runtime, { mode: 0o700 });
const bin = join(dir, "linux-window-live");
const display = `:${90 + (process.pid % 100)}`;
const xvfb = spawn("Xvfb", [display, "-screen", "0", "1024x768x24"], { stdio: "ignore" });
const wait = new Int32Array(new SharedArrayBuffer(4));
for (let i = 0; i < 100 && !existsSync(join("/tmp/.X11-unix", "X" + display.slice(1))); i++) Atomics.wait(wait, 0, 0, 30);
// The X11 backend gives weston a seat with input devices, which a headless backend has not.
const weston = spawn("weston", ["--backend=x11", `--socket=${socket}`, "--width=800", "--height=600",
  "--idle-time=0"], { env: { ...process.env, XDG_RUNTIME_DIR: runtime, DISPLAY: display }, stdio: "ignore" });
try {
  for (let i = 0; i < 100 && !existsSync(join(runtime, socket)); i++) Atomics.wait(wait, 0, 0, 30);
  ok("weston starts with a seat", existsSync(join(runtime, socket)));
  if (existsSync(join(runtime, socket))) {
    // The live harness runs under AddressSanitizer where the machine has it, and plainly where it
    // does not (the checks are the same; the sanitizer only adds the memory-error gate).
    const sanitize = spawnSync("cc", ["-print-file-name=libasan.so"], { encoding: "utf8" }).stdout.trim().startsWith("/");
    const sanitizerFlags = sanitize ? ["-fsanitize=address", "-fno-omit-frame-pointer"] : [];
    if (!sanitize) console.log("note AddressSanitizer is not installed; running the live checks without it");
    const build = spawnSync("cc", ["-O1", "-g", ...sanitizerFlags, "-Wall", "-Wextra", "-std=gnu11", "-DNATIVE_WINDOW_TEST", "-I", host,
      "-I", join(host, "vendor", "xcb"), "-I", join(host, "vendor", "xkbcommon"),
      join(import.meta.dirname, "linux-window-live.c"), join(host, "linux_window.c"),
      join(host, "linux_window_backend.c"), join(host, "linux_window_x11.c"),
      join(host, "linux_wayland.c"), join(host, "clipboard_transfer.c"),
      join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
      ...["wayland-client-protocol", "xdg-shell-client-protocol",
        "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
        "viewporter-client-protocol", "presentation-time-client-protocol",
        "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
        "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`)),
      "-o", bin, "-ldl", "-lm", ...(sanitize ? ["-fsanitize=address"] : [])], { encoding: "utf8" });
    ok("the live harness builds", build.status === 0, build.stderr.trim().slice(-800));
    if (build.status === 0) {
      const run = spawnSync(bin, [], {
        encoding: "utf8",
        env: { ...process.env, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: socket,
               ...(sanitize ? { ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1" } : {}) },
        timeout: 40000,
      });
      ok("the window opens and configures on a live compositor", run.status === 0,
         (run.stderr + run.stdout).trim().slice(-800));
      ok("the live harness reports every check", run.stdout.includes("all passed"), run.stdout.trim().slice(-400));

      // An older libwayland has no wl_proxy_get_interface; the shim's recall table must carry the
      // same protocol path without it.
      const older = spawnSync(bin, [], {
        encoding: "utf8",
        env: { ...process.env, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: socket,
               NATIVE_WAYLAND_NO_GET_INTERFACE: "1",
               ...(sanitize ? { ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1" } : {}) },
        timeout: 40000,
      });
      ok("the fallback for an older libwayland still opens the window", older.status === 0,
         (older.stderr + older.stdout).trim().slice(-800));
    }
  }
} finally {
  weston.kill("SIGTERM");
  xvfb.kill("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
