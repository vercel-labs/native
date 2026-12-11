// A script that styles a node before it puts it in the document — the way a framework renders a
// component — writes those declarations on a box that has no box yet. Nothing on screen moves
// for them: the insertion styles the subtree it brings. A page pass per write restyles the whole
// document, which is a frame's whole budget once a re-render makes fresh nodes every frame.
//   npm test
//
// The page keeps eighty boxes in the document so a page pass is unmistakable in the styled count:
// the frame that styles sixty detached boxes and then inserts one box must style only the box it
// inserted (and the empty container it went into), and the inserted box must paint.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 200, H = 120;
const BOXES = Array.from({ length: 80 }, (_, i) => `<div class="b" id="b${i}"></div>`).join("");
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
.b { position: absolute; left: 0; top: 0; width: 2px; height: 2px; background: #dddddd; }
#out { position: absolute; left: 10px; top: 10px; width: 100px; height: 40px; }
</style></head><body>
${BOXES}
<div id="out"></div>
<input id="field" type="text">
<script>
var out = document.getElementById("out");
var ticks = 0;
requestAnimationFrame(function tick() {
  ticks++;
  // Sixty boxes and an input a framework rendered but won't keep: each styled (and the field's
  // type set) before it is ever inserted.
  for (var n = 0; n < 60; n++) {
    var gone = document.createElement("div");
    gone.style.position = "absolute";
    gone.style.width = "4px";
    gone.style.height = "4px";
    gone.style.opacity = "0.5";
    gone.style.transform = "translateX(2px)";
    gone.style.backgroundColor = "#123456";
  }
  var aField = document.createElement("input");
  aField.type = "checkbox";
  aField.placeholder = "gone";
  // One box that is inserted, with its own style, which the insertion has to paint.
  var kept = document.createElement("div");
  kept.style.position = "absolute";
  kept.style.left = "0";
  kept.style.top = "0";
  kept.style.width = "20px";
  kept.style.height = "10px";
  kept.style.backgroundColor = "#ff0000";
  out.appendChild(kept);
  // The read a script makes after writing, which flushes style and layout.
  document.body.offsetHeight;
  if (ticks < 12) requestAnimationFrame(tick);
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-restyle-disconnected-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

const png = join(dir, "shot.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: {
  ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame 16", NATIVE_FRAME_TIMES: "1",
  NATIVE_PAINT_TRACE: "1",
} });
ok("the page renders", r.status === 0, `${r.stdout}${r.stderr}`.split("\n").slice(-4).join("\n"));

const counts: number[] = [];
for (const m of `${r.stdout}${r.stderr}`.matchAll(/native: frame \d+ .*?styled=(\d+)/g)) {
  counts.push(Number(m[1]));
}
console.log(`# styled per frame: ${counts.join(",")}`);
const writeFrame = counts.length > 1 ? Math.max(...counts.slice(1)) : -1;
ok("styling a box before inserting it does not restyle the document", writeFrame >= 0 && writeFrame <= 5,
  `${writeFrame} nodes styled on the write frame`);
// A field built and typed before it is inserted paints nothing either: the page must not be
// marked for a full repaint by those writes.
const fullMarks: string[] = [];
for (const m of `${r.stdout}${r.stderr}`.matchAll(/native: paintmarks (.*)/g)) {
  if (m[1].includes("invalidatePaint")) fullMarks.push(m[1]);
}
console.log(`# full-paint marks: ${fullMarks.length === 0 ? "none" : fullMarks.join(" ; ")}`);
ok("building a field before inserting it does not repaint the page", fullMarks.length === 0,
  fullMarks.join(" ; "));

if (r.status === 0) {
  const img: Image = decodePng(png);
  const at = (x: number, y: number): string => {
    const o = (y * 2 * img.w + x * 2) * 4;
    return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
  };
  ok("the inserted box is painted with the style it was given", at(15, 15) === "255,0,0", at(15, 15));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
