// Runs the X11 window backend against a private Xvfb. Skips when Xvfb is not installed; the pure
// helper test covers the selection rules everywhere.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const probe = spawnSync("Xvfb", ["-help"], { encoding: "utf8" });
if (probe.error !== undefined) {
  ok("skipped: Xvfb is not installed", true);
  console.log("\nall passed");
  process.exit(0);
}

const display = `:${90 + (process.pid % 100)}`;
const dir = mkdtempSync(join(tmpdir(), "native-xvfb-"));
const socket = join("/tmp/.X11-unix", "X" + display.slice(1));
const bin = join(dir, "linux-window-x11-live");
const host = join(import.meta.dirname, "..", "host");
const xvfb = spawn("Xvfb", [display, "-screen", "0", "1024x768x24"], { stdio: "ignore" });
try {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 100 && !existsSync(socket); i++) Atomics.wait(wait, 0, 0, 30);
  ok("Xvfb starts", existsSync(socket));
  if (existsSync(socket)) {
    const sources = [
      join(import.meta.dirname, "linux-window-x11-live.c"),
      join(host, "linux_window.c"), join(host, "linux_window_backend.c"),
      join(host, "linux_window_x11.c"), join(host, "linux_wayland.c"),
      join(host, "clipboard_transfer.c"),
      join(host, "vendor", "xcb", "xcb_dyn.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
      ...["wayland-client-protocol", "xdg-shell-client-protocol",
        "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
        "viewporter-client-protocol", "presentation-time-client-protocol",
        "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
        "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`)),
    ];
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-std=gnu11", "-DNATIVE_WINDOW_TEST", "-I", host,
      "-I", join(host, "vendor", "xcb"), "-I", join(host, "vendor", "xkbcommon"),
      ...sources, "-o", bin, "-ldl", "-lm"], { encoding: "utf8" });
    ok("the X11 live harness builds", build.status === 0, build.stderr.trim().slice(-800));
    if (build.status === 0) {
      const env = { ...process.env, DISPLAY: display } as NodeJS.ProcessEnv;
      delete env.WAYLAND_DISPLAY;
      const run = spawnSync(bin, [], { encoding: "utf8", env, timeout: 15000 });
      ok("the window opens, resizes and closes on Xvfb", run.status === 0,
         (run.stderr + run.stdout).trim().slice(-800));
      ok("the live harness reports every check", run.stdout.includes("PASS"), run.stdout.trim().slice(-400));
    }
  }
} finally {
  xvfb.kill("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
