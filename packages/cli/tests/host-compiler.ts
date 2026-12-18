// The macOS host and its harnesses must build with the Xcode toolchain's clang, whatever `clang`
// PATH names first. A Homebrew LLVM earlier on PATH (a common developer setup) builds objects
// whose AddressSanitizer runtime does not match Apple clang's at link
// (___asan_version_mismatch_check_apple_clang_<version>), and its newer defaults reject code the
// project builds with. The toolchain is resolved through xcrun, and a real compile runs with a
// shim named `clang` first on PATH: the shim must never be the compiler that runs.
//   npm test

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostCommonCompileCommand, hostCompileCommand, macosToolchain } from "../compiler/native-host.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin") {
  console.log("ok   the macOS toolchain resolution is not exercised on this host");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-host-compiler-"));
const shim = join(dir, "clang");
const marker = join(dir, "shim-used");
writeFileSync(shim, "#!/bin/sh\necho used >> \"$NATIVE_SHIM_MARK\"\nexit 9\n");
chmodSync(shim, 0o755);
process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
process.env.NATIVE_SHIM_MARK = marker;
delete process.env.NATIVE_CLANG;
delete process.env.NATIVE_SDKROOT;

const toolchain = macosToolchain();
const found = spawnSync("xcrun", ["--find", "clang"], { encoding: "utf8" });
check("PATH's clang is not the toolchain", toolchain.cc !== shim, toolchain.cc);
if (found.status === 0 && found.stdout.trim() !== "") {
  check("xcrun names the toolchain", toolchain.cc === found.stdout.trim(), toolchain.cc);
}

// The compile commands the build runs, with a real source: the shim would fail them.
const src = join(dir, "probe.c");
writeFileSync(src, "int probe(void) { return 0; }\n");
const common = hostCommonCompileCommand(src, join(dir, "probe.o"), dir);
check("the common host source builds with the toolchain", spawnSync(common.cc, common.args, { encoding: "utf8" }).status === 0);
const objc = join(dir, "probe.m");
writeFileSync(objc, "int probe(void) { return 0; }\n");
const host = hostCompileCommand(objc, join(dir, "probe-m.o"));
check("the platform host source builds with the toolchain", spawnSync(host.cc, host.args, { encoding: "utf8" }).status === 0);
check("the shim was never run", !existsSync(marker));
if (toolchain.sdk !== null) check("the SDK xcrun names is passed", host.args.includes("-isysroot") && host.args.includes(toolchain.sdk));

// The override is explicit, and it is what runs.
process.env.NATIVE_CLANG = shim;
const overridden = macosToolchain();
check("NATIVE_CLANG overrides the toolchain", overridden.cc === shim, overridden.cc);
const viaOverride = hostCommonCompileCommand(src, join(dir, "probe-2.o"), dir);
check("the override is the compiler that runs", spawnSync(viaOverride.cc, viaOverride.args, { encoding: "utf8" }).status === 9 && existsSync(marker));
delete process.env.NATIVE_CLANG;
delete process.env.NATIVE_SDKROOT;

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
