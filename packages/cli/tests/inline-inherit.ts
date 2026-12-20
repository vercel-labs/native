// A box that writes an own value every frame — a colour the page paints — hands its descendants
// nothing through inheritance: a background does not inherit. A descendant whose own declaration
// follows the parent anyway (`background-color: inherit`) resolves that value from the parent's
// cascade, so the inherited-only pass has to compute it rather than copy the values that moved.
// The page is rendered twice, once with the fast path and once with it off
// (NATIVE_INHERITED_ONLY=0); the two snapshots have to match pixel for pixel.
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

const W = 240, H = 120;
// #box is written through its inline style, so its own subtree is the restyle root and the
// inherited-only fast path decides whether the descendants are computed. #kid inherits the
// parent's background, which does not inherit: only the child's own pass resolves it.
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#box { position: absolute; left: 10px; top: 10px; width: 200px; height: 40px;
  background-color: #ff0000; }
#kid { width: 100px; height: 20px; background-color: inherit; }
#op { position: absolute; left: 10px; top: 60px; width: 200px; height: 40px;
  background-color: #0000ff; opacity: 0.5; }
#opa { width: 100px; height: 20px; background-color: inherit; opacity: inherit; }
</style></head><body>
<div id="box"><div id="kid"></div></div>
<div id="op"><div id="opa"></div></div>
<script>
var box = document.getElementById("box");
var op = document.getElementById("op");
requestAnimationFrame(function () {
  box.style.backgroundColor = "#00ff00";
  op.style.backgroundColor = "#000000";
  op.style.opacity = "0.75";
  // The read a script makes after writing, which flushes style and layout.
  document.body.offsetHeight;
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-inline-inherit-"));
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

const counts: number[] = [];
for (const m of fast.log.matchAll(/native: frame \d+ .*?styled=(\d+)/g)) counts.push(Number(m[1]));
console.log(`# styled per frame (fast): ${counts.join(",")}`);
// The two boxes that inherit an own value of the box they are in, and the boxes written to.
const writeFrame = counts.length > 1 ? Math.max(...counts.slice(1)) : -1;
ok("a descendant that follows an own value is computed", writeFrame >= 3,
  `${writeFrame} nodes styled on the write frame`);

if (fast.image !== null && full.image !== null) {
  // The child covers CSS (10,10)-(110,30) of the 200x40 box: it has to paint the colour its
  // parent was given, not the one it had before the write. The snapshot draws two device pixels
  // per CSS pixel.
  const img = fast.image;
  const at = (x: number, y: number): string => {
    const o = (y * 2 * img.w + x * 2) * 4;
    return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
  };
  ok("the child paints the colour it inherits", at(60, 20) === "0,255,0", at(60, 20));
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
  console.log(`# inline-inherit: differing=${differing} max=${max}`);
  ok("the inherited own value agrees with the full pass", differing === 0,
    `${differing} pixels differ, max ${max}/255`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
