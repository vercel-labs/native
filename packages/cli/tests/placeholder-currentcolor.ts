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
/* A generated box that sets its own colour: only the color property itself takes the field's
   colour, so its currentColor border is its own #c81e1e, not the field's #111111. This rule is on
   its own page because a bare ::placeholder rule (the preflight's form) is the one a class- or
   id-qualified origin selector did not override in the compiled sheet. */
::placeholder { color: #c81e1e !important; border-style: solid; border-width: 1px; border-color: currentcolor; }
</style></head><body>
<input id="a" placeholder="Plain placeholder">
<input id="b" placeholder="Second placeholder">
<input id="c" placeholder="Third placeholder">
<script>
var cs = getComputedStyle(document.getElementById("a"), "::placeholder");
console.log("ph " + cs.color + " opacity " + cs.opacity);
</script>
</body></html>`;

const OWN_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=420, height=200"><style>
body { margin: 0; padding: 20px; background: #ffffff; color: #111111; font: 16px sans-serif; }
/* The field is #c81e1e; the placeholder's own colour is that at half opacity (preflight's rule). */
input { display: block; margin: 12px 0; font: 16px sans-serif; padding: 6px; border: 0;
        background-color: #ffffff; color: #c81e1e; }
@supports (not (-webkit-appearance: -apple-pay-button))  or (contain-intrinsic-size: 1px) {
  ::placeholder {
    color: currentcolor;
    @supports (color: color-mix(in lab, red, red)) {
      color: color-mix(in oklab, currentcolor 50%, transparent);
    }
  }
}
/* The box sets its own colour; only the color property itself inherits from the field. This
   currentcolor in a colour function must use the box's own half-opacity #c81e1e, so mixing it
   with transparent gives alpha ~0.25 — the field's opaque colour would give ~0.5. */
::placeholder {
  border-style: solid; border-width: 1px;
  border-color: color-mix(in srgb, currentcolor 50%, transparent);
}
</style></head><body>
<input id="d" placeholder="Own-colour placeholder">
<script>
var cds = getComputedStyle(document.getElementById("d"), "::placeholder");
console.log("phbox " + cds.color + " | " + cds.borderTopColor);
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
// A generated box that sets its own colour: only the color property inherits from the field, so
// the box's `border-color: currentcolor` is its own #c81e1e — the field's #111111 would be wrong.
const dir2 = mkdtempSync(join(tmpdir(), "native-placeholder-own-"));
writeFileSync(join(dir2, "index.html"), OWN_PAGE);
const exe2 = join(dir2, "app");
const build2 = spawnSync("node", ["compiler/cli.ts", "build", dir2, "-o", exe2], { encoding: "utf8" });
if (build2.status !== 0) throw new Error(`own page build failed\n${build2.stderr}`);
const run2 = spawnSync(exe2, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 0" },
});
if (run2.status !== 0) throw new Error(`own page render failed\n${run2.stderr}`);
const boxLine = run2.stdout.split("\n").find((l) => l.startsWith("phbox ")) ?? "<missing>";
// The border comes out as color(srgb … / alpha) or rgba(… / alpha) depending on the mix's form;
// the box's own half-opacity colour mixed 50 % with transparent has alpha ~0.25, the field's
// opaque colour gives ~0.5.
const box = /^phbox oklab\([^)]*\/ [\d.]+\) \| (?:color\(srgb [\d.]+ [\d.]+ [\d.]+ \/ ([\d.]+)\)|rgba\(200, 30, 30, ([\d.]+)\))$/.exec(boxLine);
const boxAlpha = box === null ? null : Number(box[1] ?? box[2]);
ok("a generated box's currentcolor border uses the box's own colour",
  boxAlpha !== null && boxAlpha > 0.2 && boxAlpha < 0.3, boxLine);
if (failed > 0) process.exit(1);
