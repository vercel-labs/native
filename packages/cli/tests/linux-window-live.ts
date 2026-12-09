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
if (probe.error !== undefined || probe.status !== 0) {
  ok("skipped: weston is not installed", true);
  console.log("\nall passed");
  process.exit(0);
}

const host = join(import.meta.dirname, "..", "host");
const dir = mkdtempSync(join(tmpdir(), "native-weston-"));
const socket = "native-test";
const runtime = join(dir, "runtime");
mkdirSync(runtime, { mode: 0o700 });
const bin = join(dir, "linux-window-live");
const weston = spawn("weston", ["--backend=headless", `--socket=${socket}`, "--idle-time=0"],
  { env: { ...process.env, XDG_RUNTIME_DIR: runtime }, stdio: "ignore" });
try {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 100 && !existsSync(join(runtime, socket)); i++) Atomics.wait(wait, 0, 0, 30);
  ok("headless weston starts", existsSync(join(runtime, socket)));
  if (existsSync(join(runtime, socket))) {
    const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-std=gnu11", "-I", host,
      join(import.meta.dirname, "linux-window-live.c"), join(host, "linux_window.c"),
      join(host, "linux_wayland.c"), join(host, "vendor", "wayland", "wayland_dyn.c"),
      ...["wayland-client-protocol", "xdg-shell-client-protocol",
        "xdg-decoration-unstable-v1-client-protocol", "fractional-scale-v1-client-protocol",
        "viewporter-client-protocol", "presentation-time-client-protocol",
        "text-input-unstable-v3-client-protocol", "cursor-shape-v1-client-protocol",
        "tablet-v2-client-protocol"].map((name) => join(host, "vendor", "wayland", `${name}.c`)),
      "-o", bin, "-ldl", "-lm"], { encoding: "utf8" });
    ok("the live harness builds", build.status === 0, build.stderr.trim().slice(-800));
    if (build.status === 0) {
      const run = spawnSync(bin, [], {
        encoding: "utf8",
        env: { ...process.env, XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: socket },
        timeout: 15000,
      });
      ok("the window opens and configures on a live compositor", run.status === 0,
         (run.stderr + run.stdout).trim().slice(-800));
      ok("the live harness reports every check", run.stdout.includes("all passed"), run.stdout.trim().slice(-400));
    }
  }
} finally {
  weston.kill("SIGTERM");
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
