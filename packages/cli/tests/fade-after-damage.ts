// A scrollbar fading after a damage-limited paint must not present the damaged list as the frame.
// On a compositing window a compositor frame is presented by re-drawing the display list whole
// (host_present_region), so a fade that composites over a damaged list erases everything the last
// full paint drew outside the damage: the panel and the text far from the bar vanish. The fade
// has to paint the bar's strip over the retained picture instead, or the list has to be full.
//
// The page scrolls an overlay-bar list, then one click changes a small box inside the scrollport,
// at the bar's column: that damage-limited paint draws the bar and records its fill. The bar's
// 900 ms fade comes due after it. The window's picture after the fade is compared with the flat
// replay of the same page.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-fade-after-damage-"));
const rows = Array.from({ length: 60 }, (_, i) => `<div class="row">Row ${i + 1}</div>`).join("");
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=360, height=420, resizable=no">
<title>fade after damage</title>
<style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 system-ui, sans-serif; }
#pane { position: absolute; left: 10px; top: 10px; width: 200px; height: 260px; overflow-y: auto; }
.row { height: 18px; padding: 0 6px; border-bottom: 1px solid #e5e7eb; }
#clock { position: absolute; left: 186px; top: 40px; width: 12px; height: 14px; background: #fde68a; }
#mark { position: absolute; left: 250px; top: 10px; width: 90px; height: 90px; background: #dc2626; }
#bump { position: absolute; left: 250px; top: 120px; width: 60px; height: 24px; }
</style>
</head><body>
<div id="pane">${rows}<div id="clock"></div></div><div id="mark"></div><button id="bump">bump</button>
<script type="module" src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `const clock = document.getElementById("clock")!;
const bump = document.getElementById("bump")!;
bump.addEventListener("click", () => { clock.textContent = "1"; });
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = "wheel #pane 200 | frame 16 | click #bump | frame 16 | wait 1400 | frame 16";
const live = join(dir, "live.png");
const flat = join(dir, "flat.png");
function runApp(extra: Record<string, string>): string {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_COMPOSITOR_LIVE: "1", ...extra },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return r.stderr;
}
runApp({ NATIVE_STEPS: `${steps} | snapshotcomposited ${live}` });
runApp({ NATIVE_STEPS: steps, NATIVE_SNAPSHOT: flat });

// What the fade itself did: a fade after a damage-limited paint must not composite (on a
// compositing window that frame is the one that erases the page). Count the compositor frames of
// the same run stopped just before the fade, then of the run that lets it come due.
const count = (s: string): number => Number(/composited (\d+) fallbacks/.exec(s)?.[1] ?? "-1");
const before = count(runApp({ NATIVE_STEPS: "wheel #pane 200 | frame 16 | click #bump | frame 16 | paintstats" }));
const after = count(runApp({ NATIVE_STEPS: `${steps} | paintstats` }));
ok("the fade did not composite from the damaged list", after === before,
  `${after - before} extra compositor frame(s) at the fade (${before} before, ${after} after)`);

const a = decodePng(flat);
const b = decodePng(live);
ok("both snapshots have the same size", a.w === b.w && a.h === b.h, `${a.w}x${a.h} vs ${b.w}x${b.h}`);
let differing = 0;
let worst = 0;
let firstAt = "";
const n = Math.min(a.rgba.length, b.rgba.length);
for (let i = 0; i < n; i += 4) {
  const d = Math.max(
    Math.abs(a.rgba[i] - b.rgba[i]),
    Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
    Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    Math.abs(a.rgba[i + 3] - b.rgba[i + 3]),
  );
  if (d > 1) {
    differing++;
    if (firstAt === "") firstAt = `${(i / 4) % a.w},${Math.floor(i / 4 / a.w)}`;
  }
  if (d > worst) worst = d;
}
// The panel is far from the list, its bar and the one click: a fade that presented the damaged
// list would leave it unpainted.
const at = (img: { w: number; rgba: Uint8Array }, x: number, y: number) => {
  const scale = img.w / 360;
  const i = (Math.round(y * scale) * img.w + Math.round(x * scale)) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
};
const panel = at(b, 300, 60);
ok("the panel away from the bar is still drawn", panel[0] > 200 && panel[1] < 60 && panel[2] < 60,
  `pixel 300,60 is ${panel.join(",")}`);
ok("the window's picture is the page after the fade", differing === 0,
  `${differing} pixels differ by more than one step, first at ${firstAt}, worst ${worst}`);

if (failed > 0) {
  console.error(`\nthe snapshots are in ${dir}`);
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
