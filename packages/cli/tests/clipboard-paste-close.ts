// Closing the window from a paste handler: the paste is delivered by the frame loop now, so the
// handler runs with no host state pending underneath it and the close tears the window down
// cleanly. The app is built with AddressSanitizer (NATIVE_HOST_CFLAGS/LDFLAGS), so closing during
// the paste — and the host's teardown of anything still in flight — is checked for a use-after-free.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "linux") {
  console.log("ok   the Linux window close path is Linux's (skipped)");
  console.log("\nall passed");
  process.exit(0);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=200">
<style>body { margin: 0; } #f { position: absolute; left: 20px; top: 40px; width: 200px; }</style>
</head><body><input id="f"><script src="app.ts"></script></body></html>`;

const SCRIPT = `
const field = document.getElementById("f") as HTMLInputElement;
field.addEventListener("paste", (e) => {
  const dt = (e as ClipboardEvent).clipboardData as DataTransfer;
  console.log("paste " + dt.getData("text/plain"));
  window.close();
});
console.log("ready");
`;

const dir = mkdtempSync(join(tmpdir(), "native-clip-close-"));
const board = join(dir, "pasteboard.txt");
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
writeFileSync(board, "PASTED");
const exe = join(dir, "app");

// A runner without the sanitizer runtime skips rather than claiming the check: the compiler says
// where libasan is, and a bare name means it has none to preload.
const libasan = spawnSync("cc", ["-print-file-name=libasan.so"], { encoding: "utf8" }).stdout.trim();
if (!libasan.startsWith("/")) {
  console.log("ok   AddressSanitizer is not installed on this machine (skipped)");
  console.log("\nall passed");
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}

const flags = { ...process.env, NATIVE_HOST_CFLAGS: "-fsanitize=address -fno-omit-frame-pointer",
                NATIVE_HOST_LDFLAGS: "asan" };
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe],
                        { encoding: "utf8", env: flags });
check("the sanitizer-built app builds", build.status === 0, (build.stderr ?? "").slice(-1200));

if (build.status === 0) {
  // The runtime has to load first; scriptc's link puts the host's objects before libasan, so the
  // library is preloaded from the same compiler that built it.
  const run = spawnSync(exe, [], { encoding: "utf8", env: {
    ...process.env,
    NATIVE_STEPS: "click #f | type ab | key Meta+Paste | wait 30",
    NATIVE_PASTEBOARD: board,
    LD_PRELOAD: libasan,
    ASAN_OPTIONS: "detect_leaks=0:abort_on_error=1",
    LSAN_OPTIONS: "detect_leaks=0",
  }, timeout: 60000 });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  check("the paste handler runs before the window closes", (run.stdout ?? "").includes("paste PASTED"),
        out.slice(-800));
  check("closing from the paste handler exits cleanly", run.status === 0, `exit ${run.status}\n${out.slice(-1200)}`);
  check("AddressSanitizer reports nothing", !/AddressSanitizer|heap-use-after-free|double-free/i.test(out),
        out.slice(-1600));
}

rmSync(dir, { recursive: true, force: true });
if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
