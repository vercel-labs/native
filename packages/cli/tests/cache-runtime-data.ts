// A build answered from the cache restores the runtime's data files as well as the executable:
// an Intl program served from the cache still formats, and no compiler run is there to put the
// data back. Linux only: its runtime pack carries ICU, while the macOS pack needs the canary
// compiler for Intl, and Windows refuses Intl.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "../compiler/build.ts";

console.log("cache-runtime-data");
if (process.platform !== "linux") {
  console.log("ok   skipped: the installed macOS and Windows packs have no Intl");
  process.exit(0);
}

let failed = 0;
function ok(name: string, cond: boolean): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}`);
}

function run(executable: string): string {
  const result = spawnSync(executable, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: "frame 16 | print #out" },
  });
  return (result.stdout ?? "").trim();
}

const work = mkdtempSync(join(tmpdir(), "native-cache-data-"));
process.env["NATIVE_CACHE_DIR"] = join(work, "cache");
delete process.env["NATIVE_NO_CACHE"];
// The test is about the cache entry, not code generation: compile at -O0.
process.env["NATIVE_TEST_DEV"] = "1";

const appDir = join(work, "app");
mkdirSync(appDir, { recursive: true });
writeFileSync(join(appDir, "index.html"), `<!doctype html>
<html><head><meta name="native-window" content="width=160, height=80"></head>
<body><p id="out">none</p><script type="module" src="app.ts"></script></body></html>
`);
writeFileSync(join(appDir, "app.ts"), `const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
document.getElementById("out")!.textContent = money.format(1234.5);
`);
const output = join(work, "out", "app");

const first = await build(appDir, output);
ok("the first build compiles", first.scriptcMs > 0 && !first.cached);
const data = join(dirname(first.output), "icudt78l.dat");
ok("the compiler's ICU data sits beside the executable", existsSync(data));
ok("the built app formats through it", run(first.output).includes("$1,234.50"));

// The cache entry has to be enough on its own: remove the executable and its data, and let the
// next build answer from the cache.
rmSync(join(work, "out"), { recursive: true, force: true });
const second = await build(appDir, output);
ok("the next build is answered from the cache", second.cached);
ok("the cache restored the ICU data", existsSync(data));
ok("the restored app formats through it", run(second.output).includes("$1,234.50"));

rmSync(work, { recursive: true, force: true });
if (failed > 0) process.exit(1);
