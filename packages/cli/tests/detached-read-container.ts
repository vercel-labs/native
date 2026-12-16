// A script that styles a node it hasn't inserted yet and reads the style back — the shape a
// framework uses when it renders a component — must not disturb the page's style pass. The pass
// tracks the containers the page's container queries read their sizes from, and a layout-only
// size change of one of them restyles what depends on it through that record. Reading a detached
// tree used to start a pass over the document's state and clear that record, so a later width
// change left the container-query styles stale.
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

const W = 300, H = 120;
const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}"><style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #ffffff; }
/* A flex row whose spacer grows in a style write somewhere else: the container's width changes
   in layout, with no style written on it. */
#row { position: absolute; left: 10px; top: 10px; display: flex; width: 300px; height: 40px; }
#spacer { width: 100px; background: #dddddd; }
#c { flex: 1; container-type: inline-size; background: #eeeeee; }
.q { width: 20px; height: 10px; background: #ff0000; }
@container (min-width: 180px) { .q { background-color: #00ff00; } }
</style></head><body>
<div id="row"><div id="spacer"></div><div id="c"><div class="q"></div></div></div>
<script>
requestAnimationFrame(function () {
  // A framework styles a node before inserting it and reads the style it just wrote.
  var detached = document.createElement("div");
  detached.style.color = "#123456";
  console.log("detached=" + getComputedStyle(detached).color);
  // The spacer grows in a style write of its own; the container shrinks in layout.
  document.getElementById("spacer").style.width = "220px";
  document.body.offsetHeight;
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-detached-container-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));

const png = join(dir, "out.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame 16", NATIVE_FRAME_TIMES: "1" },
});
ok("the page runs", r.status === 0, `${r.stdout}${r.stderr}`.split("\n").slice(-4).join("\n"));
const out = `${r.stdout}${r.stderr}`;
console.log(`# ${out.split("\n").filter((l) => l.startsWith("detached")).join(" ; ")}`);
ok("the detached read sees the style it wrote", out.includes("detached=rgb(18, 52, 86)"),
  out.split("\n").find((l) => l.startsWith("detached=")) ?? "no line");

if (r.status === 0) {
  const img: Image = decodePng(png);
  const at = (x: number, y: number): string => {
    const o = (y * 2 * img.w + x * 2) * 4;
    return `${img.rgba[o]},${img.rgba[o + 1]},${img.rgba[o + 2]}`;
  };
  console.log(`# q at (240,15) = ${at(240, 15)}`);
  ok("the container query follows the size change after the detached read",
    at(240, 15) === "255,0,0", at(240, 15));
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
