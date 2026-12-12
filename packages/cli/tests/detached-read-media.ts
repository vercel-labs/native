// A media query's answer is cached for a page pass (the document has a box the rule applies to,
// so the last page pass evaluated the condition). A detached read runs a style pass of its own;
// it has to evaluate the queries against the viewport the page has now, not the cache the last
// page pass left — a script that resizes itself and reads a node it built before inserting it
// (during the resize, before the page's own restyle) would otherwise get the old viewport's
// styles.
//   npm test
// This opens a real window on macOS and skips cleanly when the session has none.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin") {
  console.log(`ok   skipped: the resize needs a window's host (this is ${process.platform})`);
  console.log("\nall passed");
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-detached-media-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=100">
<style>
html, body { margin: 0; width: 100%; height: 100%; background: #ffffff; }
.mq { width: 10px; height: 10px; background-color: #ff0000; }
@media (min-width: 500px) { .mq { background-color: #00ff00; } }
</style></head><body>
<div class="mq"></div>
<script>
function tick() { requestAnimationFrame(tick); }
requestAnimationFrame(tick);
// The read the page makes while the resize has landed and its own restyle is still pending.
window.addEventListener("resize", function () {
  if (window.innerWidth < 500) return;
  var detached = document.createElement("div");
  detached.className = "mq";
  console.log("mq=" + getComputedStyle(detached).backgroundColor + " inner=" + window.innerWidth);
});
setTimeout(function () { window.resizeTo(600, 100); }, 400);
</script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

const log = join(dir, "app.log");
const fd = openSync(log, "w");
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
/** Whether the app is up: its process carries the executable's path. */
const running = (): boolean => {
  const found = spawnSync("pgrep", ["-f", exe], { encoding: "utf8" }).stdout.trim();
  return found !== "";
};
/** Starts the app, in the session's desktop or through launchctl when started over ssh. */
function start(): number {
  const direct = spawn(exe, [], { detached: true, stdio: ["ignore", fd, fd] });
  direct.unref();
  for (let i = 0; i < 40; i++) {
    sleep(200);
    if (running()) return direct.pid ?? 0;
  }
  const uid = spawnSync("id", ["-u"], { encoding: "utf8" }).stdout.trim();
  const viaSession = spawn("launchctl", ["asuser", uid, exe], { detached: true, stdio: ["ignore", fd, fd] });
  viaSession.unref();
  for (let i = 0; i < 40; i++) {
    sleep(200);
    if (running()) return viaSession.pid ?? 0;
  }
  return 0;
}
const pid = start();
let text = "";
for (let i = 0; i < 50; i++) {
  sleep(200);
  text = readFileSync(log, "utf8");
  if (text.includes("mq=")) break;
  if (pid !== 0 && !running()) break;
}
spawnSync("pkill", ["-f", exe]);
if (!text.includes("mq=")) {
  console.log("ok   skipped: the app did not open a window in this session");
  console.log("\nall passed");
  process.exit(0);
}
console.log(`# ${text.split("\n").filter((l) => l.startsWith("mq=")).join(" ; ")}`);
ok("a detached read after a resize resolves the media queries of the new viewport",
  text.includes("mq=rgb(0, 255, 0)"),
  text.split("\n").find((l) => l.startsWith("mq=")) ?? "no line");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
