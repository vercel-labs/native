// The Direct3D 12 device and swap chain on the machine: tests/gpu-d3d12-smoke.cpp makes a device
// (hardware, then WARP with --warp), clears and reads back an offscreen target, runs ten frames
// through the three frame slots, makes the lazy D3D11-on-12 device, and attaches, presents,
// resizes and retargets a real window's flip-model swap chain. On Windows it runs both drivers;
// elsewhere it only cross-compiles the same source with zig for x86_64-windows-gnu, which is the
// PR tier's Windows check for a host that is not a Windows build machine.
//   node tests/gpu-d3d12-smoke.ts
//
// The D3D12 debug layer is used when Windows' Graphics Tools feature is installed. Set
// NATIVE_D3D12_REQUIRE_DEBUG=1 (as the hardware gate does) to fail when it is not, so a run can
// report zero errors from a layer that is actually present instead of skipping it silently.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dirname, "..");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : ` — ${detail}`}`);
  if (!ok) failed++;
}

/** The zig on this machine: the environment's, the PATH's, or the test PCs' usual installs. */
function findZig(): string | null {
  const windows = process.platform === "win32";
  const candidates = [
    process.env.NATIVE_ZIG,
    process.env.ZIG,
    "zig",
    join(homedir(), "zig-0.17.1", windows ? "zig.exe" : "zig"),
    "C:\\Users\\maintainer\\zig-0.17.1\\zig.exe",
    "C:\\tools\\zig-x86_64-windows-0.16.0\\zig.exe",
  ].filter((candidate): candidate is string => candidate !== undefined && candidate !== "");
  for (const zig of candidates) {
    const probe = spawnSync(zig, ["version"], { encoding: "utf8", timeout: 60000 });
    if (probe.status === 0 && /^\d+\.\d+/.test((probe.stdout ?? "").trim())) return zig;
  }
  return null;
}

const zig = findZig();
if (zig === null) {
  console.log("ok   skipped: the D3D12 smoke test needs zig on the PATH (or NATIVE_ZIG)");
  process.exit(0);
}
const zigVersion = (spawnSync(zig, ["version"], { encoding: "utf8", timeout: 60000 }).stdout ?? "").trim();
console.log(`# gpu-d3d12-smoke: zig ${zigVersion} at ${zig}`);

const dir = mkdtempSync(join(tmpdir(), "native-gpu-d3d12-smoke-"));
try {
  const exe = join(dir, "gpu-d3d12-smoke.exe");
  // -DWIDL_EXPLICIT_AGGREGATE_RETURNS is the ABI every Windows build of this source must use;
  // packages/cli/compiler/native-host.ts passes it to the host's own C++ compiles.
  const built = spawnSync(zig, [
    "c++", "-target", "x86_64-windows-gnu", "-O2", "-Wall", "-fno-exceptions", "-fno-rtti",
    "-DWIDL_EXPLICIT_AGGREGATE_RETURNS",
    "-I", "host", "host/compositor/gpu_d3d12.cpp", "tests/gpu-d3d12-smoke.cpp",
    "-o", exe, "-ldxgi", "-ld3d11", "-luser32", "-luuid", "-lole32",
  ], { cwd: CLI, encoding: "utf8", timeout: 600000 });
  check("the D3D12 smoke test cross-compiles for Windows", built.status === 0,
        (built.stderr ?? "").trim().split("\n").slice(-6).join(" | "));
  if (built.status !== 0) process.exit(1);

  if (process.platform !== "win32") {
    // The PR tier runs on Linux: the compile above is the whole check there.
    console.log(`# gpu-d3d12-smoke: cross-compiled for x86_64-windows-gnu; the run needs Windows`);
  } else {
    const requireDebug = process.env.NATIVE_D3D12_REQUIRE_DEBUG === "1";
    // A fresh LOCALAPPDATA keeps the first run's pipeline cache out of the user's own: the
    // second hardware run must read the blobs the first one wrote, and a WARP-only CI run loads
    // the cache the run before it wrote because WARP is the only adapter it ever sees.
    const psoDir = mkdtempSync(join(tmpdir(), "native-pso-cache-"));
    try {
      const run = (label: string, args: string[], cache: string): string => {
        const result = spawnSync(exe, [...args, `--pso-cache=${cache}`,
                                      ...(requireDebug ? ["--require-debug"] : [])], {
          encoding: "utf8",
          timeout: 300000,
          // The debug layer is the hardware gate's check, not the WARP lane's: a runner with the
          // SDK layers breaks a WARP-only run (exit 2173) before it can report. Only
          // NATIVE_D3D12_REQUIRE_DEBUG=1 turns it on here.
          env: { ...process.env, NATIVE_D3D12_DEBUG: requireDebug ? "1" : "0",
                 NATIVE_D3D12_BREAK: "0", LOCALAPPDATA: psoDir },
        });
        process.stdout.write(result.stdout ?? "");
        process.stderr.write(result.stderr ?? "");
        check(`the D3D12 smoke test passes on ${label}`,
              result.status === 0,
              result.error !== undefined ? result.error.message : `exit ${result.status}`);
        return result.stdout ?? "";
      };
      // The first run may fall back to WARP on its own, so read the adapter it reported rather
      // than assuming NATIVE_GPU_WARP alone decided it: a host with no usable GPU makes the
      // third (--warp) run the same adapter as the first two, and its cache is already warm.
      const first = run("first run", [], "create");
      const firstIsWarp = /info driver=warp\b/.test(first);
      run(`${firstIsWarp ? "WARP" : "hardware"}, warm pipeline cache`, [], "load");
      run("WARP", ["--warp"], firstIsWarp ? "load" : "create");
    } finally {
      try {
        rmSync(psoDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      } catch {
        // A file still open is harmless in the temp directory.
      }
    }
  }
} finally {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch {
    // A running executable may still be held; the temp directory is harmless.
  }
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
