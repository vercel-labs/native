// Cross-compiles the Windows host and every compositor source a Windows build compiles, with the
// same zig commands the build uses: windows.cpp (the first source), the portable C sources, the
// C++ backends, and the D3D12 backend before W1.2 links it into apps. The D3D12 device smoke test
// is compiled too, so a change there is caught on the Linux pull-request tier without a Windows
// runner. Nothing is linked: this is the compile check, and the Windows lane runs the test.
//
// Needs zig on the PATH (the pull-request lane installs 0.17.1) and nothing else, so it runs before
// `pnpm install` would pay for itself.
//   node scripts/check-windows-host.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  hostCommonCompileCommand,
  hostCompileCommand,
  hostCompositorCompileCommand,
  hostSources,
  isCompositorBackend,
  isPlatformSource,
} from "../compiler/native-host.ts";

const TARGET = "x86_64-windows-gnu";
// hostSources and the compositor command read the target from the environment; this script is the
// cross-compile check whatever the host it runs on.
process.env.SCRIPTC_TARGET = TARGET;

const CLI = fileURLToPath(new URL("..", import.meta.url));
const HOST = join(CLI, "host");
const D3D12 = join(HOST, "compositor", "gpu_d3d12.cpp");
const SMOKE = join(CLI, "tests", "gpu-d3d12-smoke.cpp");

let failed = 0;
const dir = mkdtempSync(join(tmpdir(), "native-windows-host-"));
try {
  const sources = hostSources(HOST);
  // W1.2 adds the D3D12 backend to WINDOWS_COMPOSITOR_SOURCES; until then it is compiled here so
  // its device code and ABI flags are checked on every Windows GPU change.
  if (!sources.includes(D3D12)) sources.push(D3D12);

  const builds: { source: string; cc: string; args: string[] }[] = sources.map((source) => {
    const object = join(dir, basename(source).replace(/\.(c|cpp)$/, ".o"));
    // picker-windows.cpp is C++ beside the platform host, so it is compiled the way windows.cpp
    // is (zig c++), not with the portable sources' C flags. at === 0 alone missed it.
    const build =
      isPlatformSource(source, HOST, "linux", TARGET)
        ? hostCompileCommand(source, object, "linux", TARGET)
        : isCompositorBackend(source)
          ? hostCompositorCompileCommand(source, object)
          : hostCommonCompileCommand(source, object, HOST, "linux", TARGET);
    return { source, ...build };
  });

  // The smoke test includes its header as "compositor/gpu_d3d12.h", which the test driver reaches
  // with -I host; the host commands do not carry include directories, so add it before the source.
  const smokeBuild = hostCompileCommand(SMOKE, join(dir, "gpu-d3d12-smoke.o"), "linux", TARGET);
  const at = smokeBuild.args.indexOf(SMOKE);
  smokeBuild.args.splice(at, 0, "-I", HOST);
  builds.push({ source: SMOKE, ...smokeBuild });

  for (const build of builds) {
    const run = spawnSync(build.cc, build.args, { encoding: "utf8", timeout: 600000 });
    if (run.error !== undefined || run.status !== 0) {
      failed++;
      console.log(`FAIL ${basename(build.source)} does not cross-compile for ${TARGET}`);
      process.stderr.write((run.stderr ?? "") + (run.error?.message ?? ""));
    } else {
      console.log(`ok   ${basename(build.source)} cross-compiles for ${TARGET}`);
      // A warning is not a failure, but keeping it visible is what makes the next one fixable.
      if ((run.stderr ?? "").trim() !== "") process.stderr.write(run.stderr ?? "");
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
