// The mask stroke copies the caller's dash pattern into a fixed array, and a pattern too long for
// it used to be dropped: the mask drew a solid line where the caller asked for dashes. A pattern
// that does not fit now hands the stroke back to the caller, which draws it directly.
//
// No page can reach that branch today: the canvas drawing state has no setLineDash (a page cannot
// set a dash pattern), and the mask stroke serves only the text emboldening, which has no dashes.
// So the check reads the host source: the dash count is compared with the array's capacity and an
// over-long pattern returns to the caller before anything is painted.
//   npm test

import { readFileSync } from "node:fs";
import { join } from "node:path";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const source = readFileSync(join(import.meta.dirname, "..", "host", "linux.c"), "utf8");
const at = source.indexOf("cairo_get_dash_count(cr)");
const stroke = at < 0 ? "" : source.slice(at, at + 900);
check("the mask stroke reads the caller's dash pattern", at >= 0,
  "no cairo_get_dash_count in host/linux.c");
check("a pattern too long for the mask's array falls back to the caller",
  /if \(dashes > \(int\)\(sizeof\(pattern\) \/ sizeof\(pattern\[0\]\)\)\) \{[\s\S]{0,200}?cairo_surface_destroy\(mask\);[\s\S]{0,40}?return 0;/
    .test(stroke), "no over-long-dash fallback after the dash count");
check("the pattern is only set when it fits",
  /if \(dashes > 0\) \{[\s\S]{0,120}?cairo_set_dash\(mc/.test(stroke),
  "the mask sets its dash after the fit check");
check("the fallback paints nothing before returning",
  /return 0;/.test(stroke) && stroke.indexOf("cairo_mask_surface") > stroke.indexOf("return 0;"),
  "the mask composited before the fallback");

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall shape fill dash checks passed");
