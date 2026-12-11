// The static position of an inline-level out-of-flow box: where an empty inline box would sit on
// the line — the line's range narrowed by the floats that reach it, at the point the container's
// text alignment names, resolved by direction. A block-level out-of-flow box keeps the content
// edge whatever the floats and alignment say.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
body { margin: 0; }
.cb { position: relative; width: 100px; height: 40px; background: #ddd; margin-bottom: 4px; }
.fl { float: left; width: 40px; height: 40px; }
.abs { position: absolute; width: 20px; height: 20px; }
</style></head><body>
<div class="cb" id="c1" style="text-align: center"><div class="fl"></div><div class="abs" id="blockAbs" style="display: block"></div><div class="abs" id="inlineAbs" style="display: inline"></div></div>
<div class="cb" id="c2" style="text-align: end"><div class="abs" id="endLtr" style="display: inline"></div></div>
<div class="cb" id="c3" dir="rtl" style="text-align: end"><div class="abs" id="endRtl" style="display: inline"></div></div>
<div class="cb" id="c4" dir="rtl" style="text-align: right"><div class="abs" id="borderBox" style="display: inline; box-sizing: border-box; width: 60px; padding: 5px; border: 5px solid #000"></div></div>
<div class="cb" id="c5" dir="rtl" style="text-align: right"><div class="abs" id="contentBox" style="display: inline; box-sizing: content-box; width: 60px; padding: 5px; border: 5px solid #000"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const x = (id: string): number => Math.round(document.getElementById(id)!.getBoundingClientRect().x);
console.log("OUT c1=" + x("blockAbs") + "," + x("inlineAbs"));
console.log("OUT c2=" + x("endLtr"));
console.log("OUT c3=" + x("endRtl"));
console.log("OUT c4=" + x("borderBox"));
console.log("OUT c5=" + x("contentBox"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-static-position-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const out: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^OUT (\w+)=(.*)$/.exec(line.trim());
  if (m !== null) out[m[1]] = m[2];
}

// A block-level out-of-flow box keeps the content edge; an inline-level one beside the float
// starts at the float's edge and is centred in what is left of the line.
check("a block-level box ignores floats and alignment", out.c1 === "0,70", out.c1);
// `end` is the line's own far side: the right edge in a left-to-right line, the left edge in a
// right-to-left one, where the line starts on the right.
// The static position names the box's inline-start edge: the left one in a left-to-right line
// (so at `end` the box begins at the line's right edge, 100), the right one in a right-to-left
// line (so at `end` it ends at the line's left edge, leaving its left edge at -20).
check("text-align: end resolves by direction", out.c2 === "100" && out.c3 === "-20", `${out.c2} / ${out.c3}`);
// A border-box width already holds padding and borders, so the right-aligned box's left edge is
// the line's end less that width once (60), not 60 plus padding and borders twice (80).
check("an rtl right-aligned border-box subtracts its outer width once", out.c4 === "40", out.c4);
// A content-box width does NOT hold them, so the outer width is the 60px content plus 5px padding
// and 5px border on each side: 80, and the right-aligned box's left edge is 100 - 80 = 20.
check("an rtl right-aligned content-box adds padding and borders once", out.c5 === "20", out.c5);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
