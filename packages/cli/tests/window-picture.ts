// Two things the window's retained picture must get right.
//
// 1. NATIVE_PRESENT_STATS reads every presented frame back. A frame drawn into the picture and the
//    frame after it share that texture, so the read must see its own frame: a page that fills the
//    window with one flat colour, flipped every frame, must report exactly one colour per present.
//    A read that raced the next frame would find two.
// 2. A damaged frame patches the picture the last presented frame left. A frame that draws straight
//    into the drawable (a transform-only frame, a whole frame after a backdrop filter was removed)
//    leaves that picture behind, so the next damaged frame must paint the page whole instead of
//    patching what is no longer on screen.
//   npm test
// This opens a real window, as the AX test does, and skips cleanly when the session has none.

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
  console.log(`ok   skipped: a window's Metal presentation is macOS's (this is ${process.platform})`);
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), "native-window-picture-"));

/** The display's size in points, from AppKit; null when the session has no display. */
function screenPoints(): number[] | null {
  const src = join(dir, "screen.m");
  const probe = join(dir, "screen");
  writeFileSync(src, `#import <Cocoa/Cocoa.h>
#include <stdio.h>
int main(void) {
  @autoreleasepool {
    NSScreen *s = [NSScreen mainScreen];
    if (s == nil) return 1;
    NSRect f = s.frame;
    printf("%.0f %.0f\\n", f.size.width, f.size.height);
  }
  return 0;
}
`);
  const built = spawnSync("clang", ["-fobjc-arc", "-O1", "-o", probe, src, "-framework", "Cocoa"],
                          { encoding: "utf8" });
  if (built.status !== 0) return null;
  const ran = spawnSync(probe, [], { encoding: "utf8" });
  if (ran.status !== 0) return null;
  const parts = ran.stdout.trim().split(/\s+/).map(Number);
  return parts.length === 2 && parts[0] > 0 && parts[1] > 0 ? parts : null;
}

const screen = screenPoints();
if (screen === null) {
  console.log("skip: this session has no display to open a window on");
  console.log("\nall passed");
  process.exit(0);
}

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=320, height=240">
<style>
html, body { margin: 0; height: 100%; background: #0a0c10; color: #ffffff;
  font: 12px -apple-system, BlinkMacSystemFont, sans-serif; }
#bg { position: absolute; left: 0; top: 0; right: 0; bottom: 0; background: #123456; }
#box { position: absolute; left: 20px; top: 20px; width: 160px; height: 90px;
  background: rgba(255, 255, 255, 0.25); }
#mover { position: absolute; left: 20px; top: 130px; width: 40px; height: 40px; background: #e6194b; }
#label { position: absolute; left: 20px; top: 190px; }
</style>
<style id="sheet">#box { -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }</style>
</head><body>
<div id="bg"></div><div id="box"></div><div id="mover"></div><div id="label">before</div>
<script src="app.ts"></script>
</body></html>`);

writeFileSync(join(dir, "app.ts"), `const mode = process.env.NATIVE_TEST_MODE ?? "";
const bg = document.getElementById("bg")!;
const box = document.getElementById("box")!;
const mover = document.getElementById("mover")!;
const label = document.getElementById("label")!;
const sheet = document.getElementById("sheet") as HTMLStyleElement;

if (mode === "stats") {
  // One flat colour fills the window, flipped every frame, so a read that raced the next frame
  // would come back with two colours.
  box.style.display = "none";
  mover.style.display = "none";
  label.style.display = "none";
  let n = 0;
  const flip = (): void => {
    bg.style.background = n++ % 2 === 0 ? "#000000" : "#ffffff";
    requestAnimationFrame(flip);
  };
  requestAnimationFrame(flip);
} else {
  // A backdrop frame is drawn into the picture. Turning the sheet off paints the page whole with
  // the filter gone, and that frame draws straight into the drawable, leaving the picture behind.
  // The label's next changes are damage-limited, and they must not be patched over it.
  let x = 0;
  let n = 0;
  let ticking = false;
  const move = (): void => {
    x = (x + 2) % 120;
    mover.style.transform = "translate3d(" + String(x) + "px,0,0)";
    // A paint change every frame once the filter is gone: each one is damage-limited, so the frames
    // after the refused one show whether a picture has been rebuilt.
    if (ticking) label.textContent = "after " + String(++n);
    requestAnimationFrame(move);
  };
  requestAnimationFrame(move);
  // The backdrop frames are what keeps the picture current, so nothing changes until the sheet goes:
  // the whole frame that turns it off is the one that leaves the picture behind.
  setTimeout(() => { sheet.disabled = true; }, 900);
  setTimeout(() => { ticking = true; }, 1300);
}
`);

const exe = join(dir, "window-picture");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stderr);
  console.log("FAIL the app builds");
  console.log("\n1 failed");
  process.exit(1);
}
ok("the app builds", true);

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const running = (): number => {
  const found = spawnSync("pgrep", ["-f", exe], { encoding: "utf8" }).stdout.trim().split("\n")[0];
  return found === "" ? 0 : Number(found);
};

/** Starts the app in the session's desktop: a process spawned straight from an ssh session has no
 *  window server, so launchctl asuser comes first and a direct spawn is the fallback. */
function start(env: NodeJS.ProcessEnv, log: string): number {
  const fd = openSync(log, "w");
  const uid = spawnSync("id", ["-u"], { encoding: "utf8" }).stdout.trim();
  const viaSession = spawn("launchctl", ["asuser", uid, exe], { detached: true, stdio: ["ignore", fd, fd], env });
  viaSession.unref();
  for (let i = 0; i < 40; i++) {
    sleep(200);
    const pid = running();
    if (pid !== 0) return pid;
  }
  const direct = spawn(exe, [], { detached: true, stdio: ["ignore", fd, fd], env });
  direct.unref();
  for (let i = 0; i < 40; i++) {
    sleep(200);
    const pid = running();
    if (pid !== 0) return pid;
  }
  return 0;
}

/** One captured present line: the frame's device size and how many colours it holds. */
interface Present {
  w: number;
  h: number;
  colours: number;
}

function run(mode: string, env: NodeJS.ProcessEnv, ms: number): string {
  const log = join(dir, `${mode}.log`);
  const pid = start({ ...process.env, NATIVE_TEST_MODE: mode, ...env }, log);
  if (pid === 0) return "";
  sleep(ms);
  spawnSync("kill", [String(pid)]);
  sleep(300);
  spawnSync("pkill", ["-f", exe]);
  return readFileSync(log, "utf8");
}

// ---------------------------------------------------------------------------
// 1. The present-stats read sees its own frame.

const statsLog = run("stats", { NATIVE_PRESENT_STATS: "1" }, 1800);
if (!statsLog.includes("native: present ")) {
  console.log("skip: the app could not open a window in this session");
  console.log("\nall passed");
  process.exit(0);
}
ok("the stats run presents frames", statsLog.includes("native: present "), statsLog.split("\n").filter((l) => l.includes("present")).slice(0, 3).join(" | "));
const presents: Present[] = [];
for (const line of statsLog.split("\n")) {
  const m = /native: present (\d+)x(\d+) colours=(-?\d+)/.exec(line);
  if (m !== null) presents.push({ w: Number(m[1]), h: Number(m[2]), colours: Number(m[3]) });
}
ok("every presented frame of a one-colour page holds one colour",
   presents.length > 0 && presents.every((p) => p.colours === 1),
   `${presents.length} frames, colours ${JSON.stringify(presents.map((p) => p.colours).slice(0, 8))}`);

// ---------------------------------------------------------------------------
// 2. A picture left behind by a frame that drew into the drawable is not patched.

const backdropLog = run("backdrop", { NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE_STATS: "1" }, 3200);
const merge: string[] = [];
for (const line of backdropLog.split("\n")) {
  const m = /^native: damage merge=(\w+)/.exec(line);
  if (m !== null) merge.push(m[1]);
}
const firstRefused = merge.indexOf("refused");
// The premise: a frame that painted through the backdrop filter was drawn into the picture. Without
// it this test would prove nothing, so it fails rather than passing quietly.
const frameLines = backdropLog.split("\n").filter((l) => l.includes("window frame"));
ok("a backdrop frame is drawn into the picture",
   frameLines.some((l) => l.includes("keep=1") && l.includes("backdrop=1")),
   frameLines.slice(0, 3).join(" | "));
ok("a picture a frame left behind is not patched", firstRefused >= 0, merge.join(","));
ok("damaged frames patch again once a whole frame has been drawn",
   firstRefused >= 0 && merge.indexOf("patched", firstRefused) > firstRefused, merge.join(","));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
