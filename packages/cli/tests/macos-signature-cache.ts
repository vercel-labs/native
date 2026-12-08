// A page-only rebuild of a macOS app is answered from the build record without running the
// compiler. Publishing that build signs the executable again, which changes its mtime, so the
// record has to be written again too; with a stale one, the next page edit compiled the whole
// program. The test does a full build, then two page-only edits, and keeps every one of them
// on the skip path.
//   npm test   (macOS only; the linker's signature is a macOS build step)

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../compiler/build.ts";
import { readBuildRecord } from "../compiler/cache.ts";

console.log("macos-signature-cache");
if (process.platform !== "darwin") {
  console.log("ok   skipped: signing a build is a macOS build step");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

const work = mkdtempSync(join(tmpdir(), "native-sign-cache-"));
process.env["NATIVE_CACHE_DIR"] = join(work, "cache");
delete process.env["NATIVE_NO_CACHE"];
// The test is about the build record, not code generation: compile at -O0.
process.env["NATIVE_TEST_DEV"] = "1";

const appDir = join(work, "app");
mkdirSync(appDir, { recursive: true });
const page = (text: string): string => `<!doctype html>
<html><head><meta name="native-window" content="width=120, height=80"></head>
<body><p id="p">${text}</p><script type="module" src="app.ts"></script></body></html>
`;
writeFileSync(join(appDir, "index.html"), page("one"));
writeFileSync(join(appDir, "app.ts"), `document.getElementById("p")!.dataset["built"] = "yes";\n`);
const output = join(work, "out", "app");

const first = await build(appDir, output);
ok("the first build compiles", first.scriptcMs > 0);
const executable = first.output;

writeFileSync(join(appDir, "index.html"), page("two"));
const second = await build(appDir, output);
ok("a page-only edit is answered without the compiler", second.scriptcMs === 0 && !second.cached);
const published = statSync(executable);
const record = readBuildRecord(appDir, executable);
ok("the record names the published executable", record !== null && record.size === published.size && record.mtimeMs === published.mtimeMs);

writeFileSync(join(appDir, "index.html"), page("three"));
const third = await build(appDir, output);
ok("the next page-only edit still skips the compiler", third.scriptcMs === 0 && !third.cached);
ok("the published executable is a Mach-O", readFileSync(executable).subarray(0, 4).toString("hex") === "cffaedfe");

rmSync(work, { recursive: true, force: true });
if (failed > 0) process.exit(1);
