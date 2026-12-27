// The clang a macOS harness compiles with: the one the app's own host build uses, found through
// xcrun with its SDK. A developer's PATH can name a Homebrew LLVM first, and objects built by it
// do not link with Apple clang's runtime (an AddressSanitizer harness fails with
// ___asan_version_mismatch_check_apple_clang_<version>). Not a test: the suite's NOT_TESTS names
// it, as it names png.ts.
//   npm test

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { macosSdkFlags, macosToolchain } from "../../compiler/native-host.ts";

/** Runs clang with the arguments and options a spawnSync call with the compiler had. */
export function spawnClang(args: string[], options: SpawnSyncOptions = { encoding: "utf8" }): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const { cc } = macosToolchain();
  const run = spawnSync(cc, [...macosSdkFlags(), ...args], options);
  return { status: run.status, stdout: String(run.stdout ?? ""), stderr: String(run.stderr ?? "") };
}
