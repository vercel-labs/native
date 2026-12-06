// A scrollbar fading behind a backdrop-filter panel, on a frame that also has an unrelated
// damage-limited repaint. The fade's strip is a compositor region, but on the paint branch it is
// merged into the damage: if that merge skipped the backdrop expansion, the panel's filtered
// pixels would keep the old bar outside the strip. The fading frame's damage must cover the
// panel's filter region, not only the strip.
//   node tests/scrollbar-fade-backdrop.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-fade-backdrop-"));
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>fade backdrop</title>
<style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 system-ui; }
#pane { position: absolute; left: 10px; top: 10px; width: 300px; height: 200px; overflow-y: auto; z-index: 1; }
#panel { position: fixed; left: 250px; top: 50px; width: 200px; height: 100px; z-index: 2;
  background: rgba(255, 255, 255, 0.1); backdrop-filter: blur(4px); -webkit-backdrop-filter: blur(4px); }
#stream { position: fixed; left: 400px; top: 10px; }
.row { height: 20px; }
</style>
</head><body>
<div id="pane"></div><div id="panel"></div><div id="stream">stream</div>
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
// The unrelated paint lands with the bar's 900 ms fade (see tests/scrollbar-fade-coincide.ts).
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
  // #1050 paints the page whole on a host with no picture to patch a damaged list into, so the
  // stats name the whole paint. What these check is the damage decision, which
  // NATIVE_VERIFY_DAMAGE still records and reports (paintRootDamage).
  env: { ...process.env, NATIVE_STEPS: steps, NATIVE_COMPOSITOR: "0", NATIVE_VERIFY_DAMAGE: "1", NATIVE_FRAME_TIMES: "1", NATIVE_DAMAGE_STATS: "1" },
});
if (r.status !== 0) {
  console.error(r.stderr);
  process.exit(1);
}

// The panel's filter region is its border box grown 10%: x 230..470, y 40..160. The bar's strip
// is only x 301..307, so a rectangle reaching from <=255 to >=445 can only be the panel.
const rects = r.stderr.split("\n").filter((l) => /reason=damaged/.test(l) && / limited=1 /.test(l)).flatMap((l) => {
  const m = / region=([^ ]+)$/.exec(l);
  if (m === null) return [];
  return m[1].split(";").map((p) => p.split(",").map(Number)).filter((v) => v.length === 4);
});
const covered = rects.some(([x, , w]) => x <= 255 && x + w >= 445);
ok("a fading bar behind a backdrop panel expands to the panel's region", covered,
  rects.map((v) => v.join(",")).join(" | "));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
