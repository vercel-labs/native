// One long text line through the GPU scene's text pass, under the address sanitizer: a line of
// exactly the scene's first glyph array, one just over it, and one far past it. The pass reserves
// the block it hands the glyph run, so the run can never write past the array the scene grew.
//   npm test
//
// macOS only: it compiles the real host translation unit (the scene included) and links it.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnClang } from "./mac-compiler.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

if (process.platform !== "darwin") {
  console.log("ok   the scene's text stress runs the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-scene-text-stress-"));
const stub = join(dir, "include");
mkdirSync(stub, { recursive: true });
// metal.m includes the build's compiled shader header; this test never builds a pipeline.
writeFileSync(join(stub, "native-metal-shaders.h"), `#include <stddef.h>
static const unsigned char native_quad_metallib[] = { 0 };
static const size_t native_quad_metallib_len = 0;
static const char native_quad_shader_source[] = "";
`);

const frameworks = ["AppKit", "CoreText", "CoreGraphics", "ImageIO", "Foundation", "OpenGL",
  "IOSurface", "CoreImage", "Metal", "QuartzCore", "AudioToolbox", "AudioUnit", "CoreAudio",
  "AVFoundation", "CoreVideo", "CoreMedia"].flatMap((f) => ["-framework", f]);

const flags = ["-O1", "-g", "-Wall", "-fsanitize=address", "-fno-sanitize-recover=all",
  "-I", "host", "-I", stub];
const objs: string[] = [];
const host = spawnClang(["-c", "-fobjc-arc", ...flags, "tests/gpu-scene-text-stress.m",
  "-o", join(dir, "stress.o")], { encoding: "utf8" });
ok("the host translation unit compiles", host.status === 0, (host.stderr ?? "").slice(-1600));
if (host.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
objs.push(join(dir, "stress.o"));
for (const source of ["audio.c", "audio-decode.c", "stb_vorbis_impl.c", "svg-filter.c"]) {
  const obj = join(dir, `${source}.o`);
  const made = spawnSync("cc", ["-c", "-O1", "-g", "-Wall", "-std=gnu11", "-fsanitize=address",
    "-fno-sanitize-recover=all", "-I", "host", join("host", source), "-o", obj], { encoding: "utf8" });
  if (made.status !== 0) {
    ok(`${source} compiles`, false, (made.stderr ?? "").slice(-800));
    console.log(`\n${failed} failed`);
    process.exit(1);
  }
  objs.push(obj);
}
const exe = join(dir, "stress");
const link = spawnClang(["-fsanitize=address", ...objs, ...frameworks, "-lsqlite3",
  "-o", exe], { encoding: "utf8" });
ok("the harness links", link.status === 0, (link.stderr ?? "").slice(-1600));
if (link.status === 0) {
  const env: NodeJS.ProcessEnv = { ...process.env, ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1" };
  const run = spawnSync(exe, [], { encoding: "utf8", env, timeout: 300000 });
  const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  for (const line of log.split("\n")) {
    if (line.startsWith("gpu-scene-text-stress:")) console.log(`# ${line}`);
  }
  ok("no line wrote past the scene's glyph array", run.status === 0, log.slice(-1600));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
