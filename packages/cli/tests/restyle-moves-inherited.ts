// A line that moves — a transform and an opacity written every frame — hands its descendants
// nothing they can read: neither value inherits, so a descendant's transition on one of them can
// never start from the ancestor's move. The inherited-only pass used to compute every descendant
// that transitioned any of the values in the write, which is a full restyle of a subtree for a
// value its own cascade can't see. A descendant that transitions an inherited value (a colour)
// still has to be computed, and both kinds have to paint what the full restyle paints.
//   npm test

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

const W = 240, H = 240;
const ROWS = Array.from({ length: 40 }, (_, i) =>
  `<div class="row" id="r${i}">row ${i}</div>`).join("");
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#line { position: absolute; left: 10px; top: 10px; width: 200px; color: #ff0000; }
.row { height: 4px; font: 4px Helvetica; }
/* Every row transitions a value its ancestor only ever changes without inheriting it. */
.row { transition: transform 0.5s linear; }
/* One row transitions a value the ancestor does hand down. */
#r1 { transition: color 0.5s linear; }
</style></head><body>
<div id="line">${ROWS}</div>
<script>
var line = document.getElementById("line");
var n = 0;
requestAnimationFrame(function tick() {
  n++;
  line.style.transform = "translateX(" + (n % 20) + "px)";
  line.style.opacity = String(n % 2 === 0 ? 0.9 : 1);
  line.style.color = n % 2 === 0 ? "#00ff00" : "#ff0000";
  document.body.offsetHeight;
  if (n < 12) requestAnimationFrame(tick);
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-restyle-moves-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

function shot(name: string, fast: boolean): { image: Image | null; log: string } {
  const png = join(dir, `${name}.png`);
  const env: NodeJS.ProcessEnv = {
    ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame 16", NATIVE_FRAME_TIMES: "1",
  };
  if (!fast) env.NATIVE_INHERITED_ONLY = "0";
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  return { image: r.status === 0 ? decodePng(png) : null, log: `${r.stdout}${r.stderr}` };
}

const fast = shot("fast", true);
const full = shot("full", false);
ok("both renders run", fast.image !== null && full.image !== null,
  fast.log.split("\n").slice(-3).join(" | "));

const counts: number[] = [];
for (const m of fast.log.matchAll(/native: frame \d+ .*?styled=(\d+)/g)) counts.push(Number(m[1]));
console.log(`# styled per frame (fast): ${counts.join(",")}`);
// The line itself and the row that transitions the colour: the rows that transition the
// transform have nothing they can read from the line's move (about eighty nodes before this).
const writeFrame = counts.length > 1 ? Math.max(...counts.slice(1)) : -1;
ok("a move that doesn't inherit restyles the line and the colour row, not the others",
  writeFrame >= 1 && writeFrame <= 6, `${writeFrame} nodes styled on the write frame`);

if (fast.image !== null && full.image !== null) {
  const a = full.image, b = fast.image;
  let differing = 0, max = 0;
  if (a.w === b.w && a.h === b.h) {
    for (let i = 0; i < a.rgba.length; i += 4) {
      let differs = false;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(a.rgba[i + c] - b.rgba[i + c]);
        if (d !== 0) differs = true;
        if (d > max) max = d;
      }
      if (differs) differing++;
    }
  } else {
    differing = a.w * a.h;
    max = 255;
  }
  console.log(`# moves: differing=${differing} max=${max}`);
  ok("the fast path paints what the full restyle paints", differing === 0,
    `${differing} pixels differ, max ${max}/255`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
