// Builds and runs the Linux window layer's pure-helper harness. No display, compositor or Wayland
// library is involved: this checks the selection and event translation rules the live backend
// uses.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const cli = join(import.meta.dirname, "..");
const host = join(cli, "host");
const dir = mkdtempSync(join(tmpdir(), "native-linux-window-"));
const bin = join(dir, "linux-window");
try {
  const build = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-std=gnu11", "-DNATIVE_WINDOW_TEST",
    "-I", host, "-I", join(host, "vendor", "wayland"),
    join(import.meta.dirname, "linux-window-wayland.c"), join(host, "linux_window.c"),
    join(host, "vendor", "wayland", "wayland_dyn.c"),
    join(host, "vendor", "wayland", "wayland-client-protocol.c"), "-o", bin, "-ldl"],
    { encoding: "utf8" });
  ok("the window helper harness builds", build.status === 0, build.stderr.trim().slice(-800));
  if (build.status === 0) {
    const run = spawnSync(bin, [], { encoding: "utf8" });
    ok("the selection and translation helpers pass", run.status === 0, run.stderr.trim().slice(-800));
    ok("the harness reports every check", run.stdout.includes("all passed"), run.stdout.trim().slice(-500));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
