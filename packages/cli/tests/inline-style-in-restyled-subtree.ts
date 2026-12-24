// A script writes a style on an element and, in the same frame, a style on one of its descendants.
// The parent's write makes a restyle root that covers the child, so the child is styled through
// that root; the root's pass must see the child's own write, or the child keeps the computed
// values it had (its declaration says one thing, its style another).
//   npm test
//
// The page writes the line's colour and the box's opacity in one callback, reads a box to make
// the engine flush, and snapshots it: the box is drawn at the opacity it was given.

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

const W = 100, H = 60;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
#line { position: absolute; left: 0; top: 0; width: ${W}px; height: ${H}px; color: #ff0000; }
#box { position: absolute; left: 0; top: 0; width: 40px; height: 20px; background-color: #0000ff; }
</style></head><body>
<div id="line"><div id="box"></div></div>
<script>
var line = document.getElementById("line");
var box = document.getElementById("box");
requestAnimationFrame(function () {
  // The parent first: its restyle root covers the box below it.
  line.style.color = "#00ff00";
  box.style.opacity = "0.5";
  // The read a script makes after writing, which flushes style and layout.
  box.offsetTop;
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-inline-in-root-"));
writeFileSync(join(dir, "index.html"), PAGE);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

const png = join(dir, "shot.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: {
  ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame 4", NATIVE_FRAME_TIMES: "1",
} });
ok("the page renders", r.status === 0, `${r.stdout}${r.stderr}`.split("\n").slice(-4).join("\n"));

if (r.status === 0) {
  const img = decodePng(png);
  // Two device pixels per CSS pixel; the box covers 0..39 x 0..19 CSS px.
  const i = ((8 * 2) * img.w + 8 * 2) * 4;
  const px = [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
  // #0000ff at 50% over white is (128,128,255); drawn opaque it stays (0,0,255).
  ok("the box is drawn at the opacity its declaration was given",
    Math.abs(px[0] - 128) <= 3 && Math.abs(px[1] - 128) <= 3 && px[2] === 255, px.join(","));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
