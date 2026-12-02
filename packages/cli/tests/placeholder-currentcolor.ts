// Tailwind 4's preflight sets `input { color: inherit }` and
// `::placeholder { color: currentcolor; @supports (color: color-mix(in lab, red, red)) {
// color: color-mix(in oklab, currentcolor 50%, transparent) } }`. A generated box takes
// `currentcolor` from the element it belongs to: the field's inherited colour. Reading the
// box's own property instead read its initial value, so the placeholder came out as half-opacity
// WHITE — invisible on a white page — and every Tailwind input lost its placeholder. Chrome 158
// on this page computes `oklab(0.177637 … / 0.5)` for the placeholder and paints it; the row
// checks the computed line and that the placeholder paints.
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

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=420, height=260"><style>
body { margin: 0; padding: 20px; background: #ffffff; color: #111111; font: 16px sans-serif; }
input { display: block; margin: 12px 0; font: 16px sans-serif; padding: 6px; border: 0;
        background-color: #ffffff; }
button, input, select, optgroup, textarea, ::file-selector-button {
  font: inherit; font-feature-settings: inherit; font-variation-settings: inherit;
  letter-spacing: inherit; color: inherit; border-radius: 0; background-color: transparent; opacity: 1;
}
::placeholder { opacity: 1; }
@supports (not (-webkit-appearance: -apple-pay-button))  or (contain-intrinsic-size: 1px) {
  ::placeholder {
    color: currentcolor;
    @supports (color: color-mix(in lab, red, red)) {
      color: color-mix(in oklab, currentcolor 50%, transparent);
    }
  }
}
</style></head><body>
<input id="a" placeholder="Plain placeholder">
<input id="b" placeholder="Second placeholder">
<input id="c" placeholder="Third placeholder">
<script>
var cs = getComputedStyle(document.getElementById("a"), "::placeholder");
console.log("ph " + cs.color + " opacity " + cs.opacity);
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-placeholder-currentcolor-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const shot = join(dir, "frame.png");
const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 0", NATIVE_SNAPSHOT: shot },
});
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);
const phLine = run.stdout.split("\n").find((l) => l.startsWith("ph ")) ?? "<missing>";
// Chrome 158: oklab(0.177637 … / 0.5) — the field's #111 at half opacity. The old resolution read
// the box's own initial white and gave oklab(1 0 0 / 0.5).
const m = /^ph oklab\(([\d.]+) [^)]* \/ ([\d.]+)\) opacity ([\d.]+)$/.exec(phLine);
ok("the placeholder's currentcolor is the field's colour at half opacity", m !== null &&
  Number(m[1]) > 0.15 && Number(m[1]) < 0.2 && Number(m[2]) === 0.5 && Number(m[3]) === 1, phLine);
const img = decodePng(shot);
let dark = 0;
for (let i = 0; i < img.rgba.length; i += 4) {
  if (img.rgba[i] < 200 && img.rgba[i + 1] < 200 && img.rgba[i + 2] < 200) dark++;
}
ok("the placeholders paint", dark > 1000, `${dark} dark samples`);
if (failed > 0) process.exit(1);
