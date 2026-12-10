// The GPU scene's shadow table under the address and undefined sanitizers: a chunk that falls
// back gives its shadow slot back, and a refused shadow allocation publishes no draw.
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
  console.log("ok   the scene's shadow table runs the macOS host (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-gpu-scene-shadow-table-"));
const stub = join(dir, "include");
mkdirSync(stub, { recursive: true });
writeFileSync(join(stub, "native-metal-shaders.h"), `#include <stddef.h>
static const unsigned char native_quad_metallib[] = { 0 };
static const size_t native_quad_metallib_len = 0;
static const char native_quad_shader_source[] = "";
`);

const frameworks = ["AppKit", "CoreText", "CoreGraphics", "ImageIO", "Foundation", "OpenGL",
  "IOSurface", "CoreImage", "Metal", "QuartzCore", "AudioToolbox", "AudioUnit", "CoreAudio",
  "AVFoundation", "CoreVideo", "CoreMedia"].flatMap((f) => ["-framework", f]);

const flags = ["-O1", "-g", "-Wall", "-fsanitize=address,undefined", "-fno-sanitize-recover=all",
  "-I", "host", "-I", stub];
const objs: string[] = [];
const host = spawnClang(["-c", "-fobjc-arc", ...flags, "tests/gpu-scene-shadow-table.m",
  "-o", join(dir, "shadow.o")], { encoding: "utf8" });
ok("the host translation unit compiles", host.status === 0, (host.stderr ?? "").slice(-1600));
if (host.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
objs.push(join(dir, "shadow.o"));
for (const source of ["audio.c", "audio-decode.c", "stb_vorbis_impl.c", "svg-filter.c"]) {
  const obj = join(dir, `${source}.o`);
  const made = spawnSync("cc", ["-c", "-O1", "-g", "-Wall", "-std=gnu11", "-fsanitize=address,undefined",
    "-fno-sanitize-recover=all", "-I", "host", join("host", source), "-o", obj], { encoding: "utf8" });
  if (made.status !== 0) {
    ok(`${source} compiles`, false, (made.stderr ?? "").slice(-800));
    console.log(`\n${failed} failed`);
    process.exit(1);
  }
  objs.push(obj);
}
const exe = join(dir, "shadow");
const link = spawnClang(["-fsanitize=address,undefined", ...objs, ...frameworks, "-lsqlite3",
  "-o", exe], { encoding: "utf8" });
ok("the harness links", link.status === 0, (link.stderr ?? "").slice(-1600));
if (link.status === 0) {
  const env: NodeJS.ProcessEnv = { ...process.env, ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1" };
  const run = spawnSync(exe, [], { encoding: "utf8", env, timeout: 300000 });
  const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  for (const line of log.split("\n")) {
    if (line.startsWith("gpu-scene-shadow-table:")) console.log(`# ${line}`);
  }
  ok("no shadow draw reads outside its table", run.status === 0, log.slice(-1600));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
