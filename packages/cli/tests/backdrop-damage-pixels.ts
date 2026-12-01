// A damaged frame with a blurred panel is the full repaint, pixel for pixel.
//
// The panel's content changes once after the window has painted whole, so every later frame is a
// damaged frame patched from its damaged rectangles alone. The claim under test: with damage on,
// the patch of a change inside a blurred panel is not the picture a full repaint draws.
//
// The page runs twice with the same build, once with damage on and once with NATIVE_DAMAGE=0, and
// both windows are captured at the same moment after the change. Each capture is anchored on the
// page's own marker at its top left, so the window's position and the display scale are read from
// the picture; the panel's pixels are then held to each other channel by channel. Skipped unless
// NATIVE_WINDOW_TESTS=1 (it needs a logged-in macOS display).
//   NATIVE_WINDOW_TESTS=1 node tests/suite.ts backdrop-damage-pixels
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

if (process.platform !== "darwin" || process.env.NATIVE_WINDOW_TESTS !== "1") {
  console.log("ok   skipped: the window capture needs macOS and NATIVE_WINDOW_TESTS=1");
  console.log("\nall passed");
  process.exit(0);
}

const W = 900;
const H = 600;
const PANEL = { x: 250, y: 160, w: 400, h: 280 };
const MARK = { x: 8, y: 8, w: 40, h: 40 };
const dir = mkdtempSync(join(tmpdir(), "native-backdrop-damage-pixels-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #f7f6f3;
  font: 600 13px/16px sans-serif; color: #121214; }
#under { position: absolute; inset: 0;
  background: repeating-linear-gradient(90deg, #3d3bf3 0 24px, #ff6a3d 24px 48px); }
#mark { position: absolute; left: ${MARK.x}px; top: ${MARK.y}px; width: ${MARK.w}px; height: ${MARK.h}px;
  background: #ff00ff; }
#glass { position: absolute; left: ${PANEL.x}px; top: ${PANEL.y}px; width: ${PANEL.w}px; height: ${PANEL.h}px;
  border-radius: 20px; background: rgba(255, 255, 255, 0.35); backdrop-filter: blur(18px); }
#n { position: absolute; left: 40px; top: 40px; font-size: 48px; color: #ffffff; }
</style></head><body>
<div id="under"></div>
<div id="mark"></div>
<div id="glass"><div id="n">0</div></div>
<script type="module" src="app.ts"></script>
</body></html>`);
// One change, once the window has painted a few frames whole, and never again: the picture after it
// is the same in both runs, so the two captures are comparable channel by channel. It is counted in
// frames rather than milliseconds, because a loaded machine takes seconds to paint its first frame.
writeFileSync(join(dir, "app.ts"), `const n = document.getElementById("n")!;
let k = 0;
function tick(): void {
  k++;
  if (k === 8) n.textContent = "7";
  if (k < 14) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) {
  console.error(b.stderr);
  process.exit(1);
}

/** Runs the page, captures the window alone once the change is patched, and returns the log and PNG. */
function capture(tag: string, env: Record<string, string>, waitFor: string,
                 settle: string): { png: string; log: string } {
  const png = join(dir, `${tag}.png`);
  const log = join(dir, `${tag}.log`);
  // The window is captured by its own number rather than off the screen: a shared display has other
  // windows over it, and the test is about this window's pixels. The capture waits for the frame
  // the run is about (`waitFor`), with a ceiling, instead of for a fixed time.
  const script = `"${exe}" > "${log}" 2>&1 & pid=$!; ` +
    `for i in $(seq 1 80); do grep -q "native: window id " "${log}" && break; sleep 0.1; done; ` +
    `for i in $(seq 1 150); do grep -q "${waitFor}" "${log}" && break; sleep 0.2; done; ` +
    `sleep ${settle}; ` +
    `id=$(sed -n 's/^native: window id //p' "${log}" | tail -1); ` +
    `screencapture -x -o -l"$id" "${png}"; ` +
    `kill $pid; wait $pid 2>/dev/null`;
  const run = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env } });
  if (run.status !== 0) console.error(run.stderr);
  return { png, log: readFileSync(log, "utf8") };
}

const damageOn = capture("on", {
  NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1", NATIVE_WINDOW_ID: "1",
}, "damage limited=1", "0.3");
const damageOff = capture("off", { NATIVE_COMPOSITOR_STATS: "1", NATIVE_DAMAGE: "0", NATIVE_WINDOW_ID: "1" },
  "native: window id ", "8");

const patched = [...damageOn.log.matchAll(/native: composite damage /g)].length;
const limited = [...damageOn.log.matchAll(/native: damage limited=1 /g)].length;
ok("the damage-on run patched damaged frames", patched > 0, `${patched} patches`);
ok("the change inside the panel was a damage-limited frame", limited > 0, `${limited} frames`);

type Img = { w: number; h: number; rgba: Uint8Array };
/** The marker's top-left in the capture, and the capture scale it implies (the marker is 40px). */
function anchor(img: Img): { x: number; y: number; scale: number } | null {
  for (let y = 0; y + 4 < img.h; y++) {
    for (let x = 0; x + 4 < img.w; x++) {
      const i = (y * img.w + x) * 4;
      if (img.rgba[i] > 200 && img.rgba[i + 2] > 200 && img.rgba[i + 1] < 60) {
        // The marker is solid magenta for 40 CSS px: measure it along the row.
        let n = 0;
        while (x + n < img.w) {
          const j = (y * img.w + x + n) * 4;
          if (!(img.rgba[j] > 200 && img.rgba[j + 2] > 200 && img.rgba[j + 1] < 60)) break;
          n++;
        }
        if (n >= 30) return { x, y, scale: n / MARK.w };
      }
    }
  }
  return null;
}

const images: { tag: string; img: Img; at: { x: number; y: number; scale: number } }[] = [];
for (const { tag, png } of [{ tag: "on", png: damageOn.png }, { tag: "off", png: damageOff.png }]) {
  const img = decodePng(png);
  const at = anchor(img);
  ok(`the ${tag} capture holds the page's marker`, at !== null,
     at === null ? "not found" : `marker at ${at.x},${at.y} scale ${at.scale}`);
  if (at !== null) images.push({ tag, img, at });
}
if (images.length !== 2) {
  console.log("\n1 failed");
  process.exit(1);
}

// The panel's pixels in each capture, from the marker: the window's position and the display scale
// come from the picture itself, so the two runs need not open in the same place.
const [on, off] = images;
const sOn = on.at.scale, sOff = off.at.scale;
const edge = Math.round(8 * sOn);
const px0 = Math.round(PANEL.x * sOn) + edge, py0 = Math.round(PANEL.y * sOn) + edge;
const px1 = Math.round((PANEL.x + PANEL.w) * sOn) - edge, py1 = Math.round((PANEL.y + PANEL.h) * sOn) - edge;
let differing = 0, compared = 0, worst = 0, firstAt = "";
for (let y = py0; y < py1; y++) {
  for (let x = px0; x < px1; x++) {
    const ax = on.at.x + x, ay = on.at.y + y;
    const bx = off.at.x + Math.round(x * (sOff / sOn)), by = off.at.y + Math.round(y * (sOff / sOn));
    if (ax < 0 || ay < 0 || ax >= on.img.w || ay >= on.img.h) continue;
    if (bx < 0 || by < 0 || bx >= off.img.w || by >= off.img.h) continue;
    const i = (ay * on.img.w + ax) * 4, j = (by * off.img.w + bx) * 4;
    let d = 0;
    for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(on.img.rgba[i + k] - off.img.rgba[j + k]));
    if (d > worst) worst = d;
    compared++;
    if (d > 0) {
      differing++;
      if (firstAt === "") firstAt = `${x},${y}`;
    }
  }
}
ok("a damaged frame with a blurred panel is the full repaint, channel for channel",
  compared > 0 && differing === 0,
  `${differing} of ${compared} panel pixels differ (worst ${worst}), first at ${firstAt}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
