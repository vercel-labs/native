// align-content on a block container aligns its content along the block axis (CSS Box Alignment 3
// §5.1.1), whatever the writing mode: a vertical-rl or vertical-lr container's block axis runs
// across the page, so its content moves across the page rather than down it. The default overflow
// alignment of align-content on a block container is safe (§4.4.1.3), so content wider than the box
// stays at the block-start edge unless the value says `unsafe`.
//
// Every container is 200 wide (its block size) and 100 tall (its inline size) and holds one child
// that is 100 wide, so centering moves that child 50 across the page from the block-start edge:
// the right edge in vertical-rl and the left edge in vertical-lr.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=500"><style>
html, body { margin: 0; padding: 0; background: #ffffff; }
.c { position: absolute; width: 200px; height: 100px; background: #eeeeee; }
.i { width: 100px; height: 20px; background: #888888; }
.w { width: 150px; height: 20px; background: #888888; }
.n { width: 100px; }
#rl-center { left: 10px; top: 10px; writing-mode: vertical-rl; align-content: center; }
#lr-center { left: 220px; top: 10px; writing-mode: vertical-lr; align-content: center; }
#rl-end { left: 10px; top: 130px; writing-mode: vertical-rl; align-content: end; }
#lr-end { left: 220px; top: 130px; writing-mode: vertical-lr; align-content: end; }
#rl-start { left: 10px; top: 250px; writing-mode: vertical-rl; align-content: start; }
#lr-start { left: 220px; top: 250px; writing-mode: vertical-lr; align-content: start; }
#rl-unsafe { left: 10px; top: 370px; writing-mode: vertical-rl; align-content: unsafe center; }
#lr-safe { left: 220px; top: 370px; writing-mode: vertical-lr; align-content: center; }
</style></head><body>
<div class="c" id="rl-center"><div class="i"></div></div>
<div class="c" id="lr-center"><div class="i"></div></div>
<div class="c" id="rl-end"><div class="i"></div></div>
<div class="c" id="lr-end"><div class="i"></div></div>
<div class="c" id="rl-start"><div class="i"></div></div>
<div class="c" id="lr-start"><div class="i"></div></div>
<div class="c n" id="rl-unsafe"><div class="w"></div></div>
<div class="c n" id="lr-safe"><div class="w"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const one = (v: number): number => Math.round(v * 10) / 10;
const fmt = (r: DOMRect): string => [r.left, r.top, r.width, r.height].map(one).join(",");
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ["rl-center", "lr-center", "rl-end", "lr-end", "rl-start", "lr-start", "rl-unsafe", "lr-safe"]) {
      const el = document.getElementById(id) as Element;
      console.log(id + " " + fmt(el.firstElementChild!.getBoundingClientRect()));
    }
  });
});
`;

const EXPECTED_LOG = [
  // vertical-rl centers the 100-wide content in the 200-wide box: 50 left of the right edge.
  "rl-center 60,10,100,20",
  // vertical-lr centers it 50 right of the left edge.
  "lr-center 270,10,100,20",
  // End is the block-end edge: the left edge in vertical-rl, the right one in vertical-lr.
  "rl-end 10,130,100,20",
  "lr-end 320,130,100,20",
  // Start is the block-start edge: the right edge in vertical-rl, the left one in vertical-lr.
  "rl-start 110,250,100,20",
  "lr-start 220,250,100,20",
  // The content is wider than the box (150 in 100): `unsafe center` keeps it centered, hanging 25
  // past each edge, and the default safety keeps it at the block-start edge.
  "rl-unsafe -15,370,150,20",
  "lr-safe 220,370,150,20",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-block-align-content-writing-mode-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").filter((l) => l !== "");
const want = EXPECTED_LOG;
check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got)}`);
for (let i = 0; i < Math.min(got.length, want.length); i++) check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);

if (failed > 0) {
  console.error(`\n${failed} block align-content check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall block align-content checks passed");
