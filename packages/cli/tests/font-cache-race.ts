// The resolved-font cache under ASan and TSan: eight worker threads churn through more than the
// 256-entry bound while a resetter clears the caches, using the real host translation unit
// (tests/font-cache-race.m includes host/macos.m). A lookup that is not inside the cache's lock
// is a data race TSan reports, and an unsynchronized dictionary can crash ASan.
//   npm test
//
// macOS only: AppKit, CoreText and the host itself are macOS's.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnClang } from "./mac-compiler.ts";

if (process.platform !== "darwin") {
  console.log("ok   the host font-cache race test is macOS only (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-font-cache-race-"));
const stub = join(dir, "include");
mkdirSync(stub, { recursive: true });
// metal.m includes the build's compiled shader header; the cache test never builds a pipeline.
writeFileSync(join(stub, "native-metal-shaders.h"), `#include <stddef.h>
static const unsigned char native_quad_metallib[] = { 0 };
static const size_t native_quad_metallib_len = 0;
static const char native_quad_shader_source[] = "";
`);

const frameworks = ["AppKit", "CoreText", "CoreGraphics", "ImageIO", "Foundation", "OpenGL",
  "IOSurface", "CoreImage", "Metal", "QuartzCore", "AudioToolbox", "AudioUnit", "CoreAudio",
  "AVFoundation", "CoreVideo", "CoreMedia"].flatMap((f) => ["-framework", f]);

/** Builds and runs the harness with one sanitizer; answers whether it was clean. */
function runSanitizer(name: string, sanitize: string): boolean {
  const work = join(dir, name);
  mkdirSync(work, { recursive: true });
  const flags = ["-O1", "-g", "-Wall", `-fsanitize=${sanitize}`, "-fno-sanitize-recover=all",
    "-I", "host", "-I", stub];
  const objs: string[] = [];
  // The host translation unit and its test are Objective-C; the portable host sources are C.
  const host = spawnClang(["-c", "-fobjc-arc", ...flags, "tests/font-cache-race.m",
    "-o", join(work, "race.o")], { encoding: "utf8" });
  ok(`${name}: the host translation unit compiles`, host.status === 0, (host.stderr ?? "").slice(-1200));
  if (host.status !== 0) return false;
  objs.push(join(work, "race.o"));
  for (const source of ["audio.c", "audio-decode.c", "stb_vorbis_impl.c", "svg-filter.c"]) {
    const obj = join(work, `${source}.o`);
    const made = spawnSync("cc", ["-c", "-O1", "-g", "-Wall", "-std=gnu11", `-fsanitize=${sanitize}`,
      "-fno-sanitize-recover=all", "-I", "host", join("host", source), "-o", obj],
      { encoding: "utf8" });
    if (made.status !== 0) {
      ok(`${name}: ${source} compiles`, false, (made.stderr ?? "").slice(-800));
      return false;
    }
    objs.push(obj);
  }
  const exe = join(work, "race");
  const link = spawnClang([`-fsanitize=${sanitize}`, ...objs, ...frameworks, "-lsqlite3",
    "-o", exe], { encoding: "utf8" });
  if (link.status !== 0 && sanitize === "thread" &&
      /sanitizer|tsan/i.test(`${link.stderr ?? ""}`)) {
    // The sanitizer is the optional half: a toolchain without the TSan runtime skips it.
    console.log(`ok   ${name}: the toolchain has no thread sanitizer runtime (skipped)`);
    return true;
  }
  ok(`${name}: the harness links`, link.status === 0, (link.stderr ?? "").slice(-1200));
  if (link.status !== 0) return false;
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (sanitize === "address") {
    env.ASAN_OPTIONS = "detect_leaks=0:abort_on_error=1";
  } else {
    env.TSAN_OPTIONS = "halt_on_error=1:second_deadlock_stack=1";
  }
  const run = spawnSync(exe, [], { encoding: "utf8", env, timeout: 300000 });
  const log = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  ok(`${name}: no race or memory error`, run.status === 0, log.slice(-1600));
  return run.status === 0;
}

const asan = runSanitizer("asan", "address");
const tsan = runSanitizer("tsan", "thread");
console.log(`# asan=${asan ? "clean" : "failed"} tsan=${tsan ? "clean" : "failed"}`);
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
