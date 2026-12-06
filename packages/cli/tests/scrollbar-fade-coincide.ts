// A scrollbar fade is a compositor edit, but the frame it lands on can also have an unrelated
// damage-limited repaint (a text change from a timer). The paint replaces the retained list, so
// the fade's strip has to be merged into that frame's damage; otherwise the new list records the
// bar as hidden but the picture keeps the visible one until something else repaints it.
//
// The page scrolls the pane once, then a timer changes an unrelated text run right as the 900 ms
// fade is due. The fading frame paints; its damage rectangles must reach the bar's strip at the
// pane's right edge, far below the changed text.
//   node tests/scrollbar-fade-coincide.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-fade-coincide-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>fade coincide</title>
<style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 system-ui; }
#pane { position: absolute; left: 10px; top: 10px; width: 300px; height: 200px; overflow-y: auto; }
#stream { position: fixed; left: 400px; top: 10px; }
.row { height: 20px; }
</style>
</head><body>
<div id="pane"></div><div id="stream">stream</div>
<script type="module" src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `const pane = document.getElementById("pane")!;
const stream = document.getElementById("stream")!;
for (let i = 0; i < 200; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.textContent = "Row " + String(i + 1);
  pane.appendChild(row);
}
// One unrelated change just before the bar's 900 ms fade, so the fade and a paint share a frame.
pane.addEventListener("scroll", () => {
  setTimeout(() => { stream.textContent = "stream changed"; }, 905);
}, { once: true });
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = "wheel #pane 200 | frame 16 | wait 1400 | frame 16 | frame 16";
const r = spawnSync(exe, [], {
  encoding: "utf8",
  // No compositor: a headless run has no retained picture, so a region-only frame would fall
  // back to a full paint (which hides the bar anyway). The damaged paint is the subject.
  // #1050 paints the page whole on a host with no picture to patch a damaged list into, so the
  // stats name the whole paint. What these check is the damage decision, which
  // NATIVE_VERIFY_DAMAGE still records and reports (paintRootDamage).
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_COMPOSITOR: "0", NATIVE_VERIFY_DAMAGE: "1", NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" },
});
if (r.status !== 0) {
  console.error(r.stderr);
  process.exit(1);
}

// The pane's bar strip: x 301..307, y 12..208. The stream's own damage is near y 10..30 at
// x 400, so a rectangle reaching y >= 150 can only be the fade's strip.
const strip = r.stderr.split("\n").filter((l) => /reason=damaged/.test(l) && / limited=1 /.test(l)).flatMap((l) => {
  const m = / region=([^ ]+)$/.exec(l);
  if (m === null) return [];
  return m[1].split(";").map((p) => p.split(",").map(Number)).filter((v) => v.length === 4);
});
const reached = strip.some(([x, y, w, h]) => x <= 304 && 304 <= x + w && y + h >= 150);
ok("the fade's strip joins a coincident paint frame", reached,
  strip.map((v) => v.join(",")).join(" | "));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
