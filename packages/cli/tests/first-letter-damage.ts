// ::first-letter styles the first letter of the first line, and only that letter (CSS
// Pseudo-Elements 4 §2.2). Which run of the line owns it does not depend on which runs a frame
// repaints: when only a later run of the first line is damaged, the damaged frame must leave that
// run in the line's own colour, exactly as a full paint of the same page does. The host compares
// each damaged paint with a full paint of the same frame (NATIVE_VERIFY_DAMAGE).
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

// The first line holds two runs, far enough apart that damage over the second never reaches the
// first. A box under the second run changes after the first frames, so the damaged frame repaints
// the paragraph's runs over that box and keeps the first run's pixels from the frame before.
const dir = mkdtempSync(join(tmpdir(), "native-first-letter-damage-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=120"><style>
body { margin: 0; background: #ffffff; }
#p { position: absolute; left: 10px; top: 20px; margin: 0; font: 24px/32px monospace; color: #000000; }
#p::first-letter { color: rgb(255, 0, 0); }
#s { margin-left: 80px; }
#under { position: absolute; left: 110px; top: 14px; width: 120px; height: 44px; background: #ffffff; }
#under.on { background: #f0f0f0; }
</style></head><body>
<div id="under"></div>
<p id="p">Abc<span id="s">def</span></p>
<script src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `setTimeout(() => { document.getElementById("under")!.classList.add("on"); }, 100);
`);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) {
  console.error(b.stderr);
  process.exit(1);
}

const steps = "frame 0 | frame 16 | wait 200 | frame 16 | frame 16";
const png = join(dir, "out.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_SNAPSHOT: png, NATIVE_COMPOSITOR: "0",
    NATIVE_VERIFY_DAMAGE: "1", NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1" },
});
if (r.status !== 0) {
  console.error(r.stderr);
  process.exit(1);
}
const lines = r.stderr.split("\n");

// The frame that changes the box repaints only the area over it.
ok("the box's frame is damage-limited", lines.some((l) => /native: damage limited=1 .*region=/.test(l)),
  lines.filter((l) => l.startsWith("native: damage")).join(" / "));

// A damaged paint that let the second run take the first letter's style would paint its first
// glyph red where the full paint leaves it in the run's own colour.
const verify = lines.filter((l) => l.includes("native: damage verify mismatched="));
const bad = verify.filter((l) => !/mismatched=0 /.test(l));
ok("the host verified damaged frames against full paints", verify.length > 0, `${verify.length} verified`);
ok("a partial repaint styles the same letter as a full paint", bad.length === 0, bad.slice(0, 2).join(" | "));

// The full paint: the first letter of the first run is red, the second run has no red at all.
const img = decodePng(png);
const scale = img.w / 320;
function redIn(x0: number, x1: number): number {
  let n = 0;
  for (let y = Math.round(20 * scale); y < Math.round(52 * scale); y++) {
    for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x++) {
      const o = (y * img.w + x) * 4;
      if (img.rgba[o] > 180 && img.rgba[o + 1] < 80 && img.rgba[o + 2] < 80) n++;
    }
  }
  return n;
}
ok("the first run's first letter is styled", redIn(10, 30) > 0, `${redIn(10, 30)} red pixels`);
ok("the later run takes no first-letter style", redIn(100, 200) === 0, `${redIn(100, 200)} red pixels`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
