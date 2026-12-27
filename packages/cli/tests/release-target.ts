// `--release` finishes a build for a platform: Linux packages the bundle, macOS signs inside the
// build, and Windows has no release path. The build's target counts too, since `SCRIPTC_TARGET` can
// name another platform and another platform's packager would label the app wrongly, so a target
// that isn't the host's is refused rather than packaged.
//   npm test --fast

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { releasePlan } from "../compiler/release-target.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const cases: [string, NodeJS.Platform, string | null, string, string][] = [
  ["a Windows host refuses a release", "win32", null, "refused", "runs on Windows"],
  ["a Windows host refuses a Windows target", "win32", "x86_64-windows-gnu", "refused", "runs on Windows"],
  ["a Windows host refuses a Linux target", "win32", "x86_64-linux-gnu", "refused", "runs on Windows"],
  ["a Linux host refuses a Windows target", "linux", "x86_64-windows-gnu", "refused", "no Windows packaging"],
  ["a macOS host refuses a Windows target", "darwin", "x86_64-windows-msvc", "refused", "no Windows packaging"],
  ["a macOS host releases on macOS", "darwin", null, "macos", ""],
  ["a macOS host aimed at macOS releases on macOS", "darwin", "aarch64-apple-darwin", "macos", ""],
  ["a Linux host releases on Linux", "linux", null, "linux", ""],
  ["a Linux host aimed at Linux releases on Linux", "linux", "x86_64-unknown-linux-gnu", "linux", ""],
  ["a Linux host refuses a macOS target", "linux", "x86_64-macos-none", "refused", "targets x86_64-macos-none"],
  ["a macOS host refuses a Linux target", "darwin", "x86_64-linux-gnu", "refused", "targets x86_64-linux-gnu"],
  ["a host refuses a target that names no release platform", "linux", "wasm32-unknown-unknown", "refused",
   "targets wasm32-unknown-unknown"],
];
for (const [name, platform, target, kind, message] of cases) {
  const plan = releasePlan(platform, target);
  const text = plan.kind === "refused" ? plan.message : "";
  ok(name, plan.kind === kind && (message === "" || text.includes(message)), JSON.stringify(plan));
}

// The CLI itself refuses before it builds, with the plan's message and its own exit status: the app
// directory is there, so a build that started would read it, and nothing is compiled.
const app = mkdtempSync(join(tmpdir(), "native-release-target-"));
writeFileSync(join(app, "index.html"), "<!doctype html><html><body></body></html>\n");
const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "compiler", "cli.ts");
for (const target of ["x86_64-windows-gnu", "wasm32-unknown-unknown"]) {
  const refused = spawnSync(process.execPath, [cli, "build", app, "--release"], {
    encoding: "utf8",
    env: { ...process.env, SCRIPTC_TARGET: target },
  });
  const expected = releasePlan(process.platform, target);
  const message = expected.kind === "refused" ? expected.message : "";
  ok(`the CLI refuses ${target} with exit 2`, refused.status === 2, `exit ${refused.status}`);
  ok(`the CLI prints the ${target} refusal`, (refused.stderr ?? "").trim() === message, JSON.stringify(refused.stderr));
  ok(`the CLI compiles nothing for ${target}`, (refused.stdout ?? "").trim() === "", JSON.stringify(refused.stdout));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
