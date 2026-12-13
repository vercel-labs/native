// justify-self on a block-level box, with the `safe` and `unsafe` overflow positions (CSS Box
// Alignment 3 §6.1.1). A box whose margin box is wider than its containing block would show its
// inline-start edge past the container under `center` or `end`; `safe` aligns it with the start
// edge instead (§4.4), while `unsafe` keeps the value as given. A box with no overflow aligns the
// same either way. `justify-self: auto` takes the parent's justify-items along with its overflow
// position (§6.1), and the start edge is the right one in a right-to-left containing block.
//
// Every container is 100 wide and 40 tall; each child is 200 wide (wider than its container) or 40.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300"><style>
html, body { margin: 0; padding: 0; background: #ffffff; }
.p { position: absolute; width: 100px; height: 40px; background: #eeeeee; }
.k { height: 10px; background: #888888; }
.wide { width: 200px; }
.narrow { width: 40px; }
.m { width: 140px; margin-left: 10px; margin-right: 10px; }
#a { left: 10px; top: 10px; }
#b { left: 130px; top: 10px; }
#c { left: 250px; top: 10px; }
#d { left: 10px; top: 60px; direction: rtl; }
#e { left: 130px; top: 60px; justify-items: safe center; }
#f { left: 250px; top: 60px; justify-items: safe center; }
#g { left: 10px; top: 110px; }
#h { left: 130px; top: 110px; direction: rtl; }
#i { left: 250px; top: 110px; direction: rtl; justify-items: safe center; }
#j { left: 10px; top: 160px; }
#k { left: 130px; top: 160px; }
#a > .k { justify-self: center; }
#b > .k { justify-self: safe center; }
#c > .k { justify-self: unsafe center; }
#d > .k { justify-self: safe center; }
#g > .k { justify-self: safe end; }
#h > .k { justify-self: safe end; }
#j > .k { justify-self: safe center; }
#k > .k { justify-self: safe center; }
</style></head><body>
<div class="p" id="a"><div class="k wide"></div></div>
<div class="p" id="b"><div class="k wide"></div></div>
<div class="p" id="c"><div class="k wide"></div></div>
<div class="p" id="d"><div class="k wide"></div></div>
<div class="p" id="e"><div class="k wide"></div></div>
<div class="p" id="f"><div class="k narrow"></div></div>
<div class="p" id="g"><div class="k wide"></div></div>
<div class="p" id="h"><div class="k wide"></div></div>
<div class="p" id="i"><div class="k wide"></div></div>
<div class="p" id="j"><div class="k m"></div></div>
<div class="p" id="k"><div class="k narrow"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const one = (v: number): number => Math.round(v * 10) / 10;
const fmt = (r: DOMRect): string => [r.left, r.top, r.width, r.height].map(one).join(",");
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]) {
      const el = document.getElementById(id) as Element;
      console.log(id + " " + fmt(el.firstElementChild!.getBoundingClientRect()));
    }
  });
});
`;

const EXPECTED_LOG = [
  // `center` with no overflow position hangs the 200-wide box 50 past each edge of the 100-wide
  // containing block; `safe center` moves it to the start edge; `unsafe center` keeps it centered.
  "a -40,10,200,10",
  "b 130,10,200,10",
  "c 200,10,200,10",
  // A right-to-left containing block starts at its right edge, so the safe box hangs left of it.
  "d -90,60,200,10",
  // justify-self: auto takes the parent's `justify-items: safe center`, overflow included.
  "e 130,60,200,10",
  // The same safe center with room to spare centers the box.
  "f 280,60,40,10",
  // `safe end` in a left-to-right container falls back to the left edge, in a right-to-left one to
  // the right edge.
  "g 10,110,200,10",
  "h 30,110,200,10",
  // The parent's justify-items carries its safety into a right-to-left containing block too.
  "i 150,110,200,10",
  // Margins count as part of the overflowing box: the fallback keeps the start margin.
  "j 20,160,140,10",
  // No overflow, so safe center centers.
  "k 160,160,40,10",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-block-justify-self-safe-"));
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
  console.error(`\n${failed} block justify-self safe check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall block justify-self safe checks passed");
