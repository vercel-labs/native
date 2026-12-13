// A block's bottom margin collapses with its last in-flow child's when its computed height is
// auto and no bottom border or padding separates them, whatever min-height or max-height it also
// sets: those bound the used height, they do not close the edge (CSS 2.2 §8.3.1). The two cases
// where the margin stays inside are a minimum that raises the used height above the content, and a
// box whose own top and bottom margins would adjoin (a non-zero min-height keeps them apart).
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

// Every case is a box followed by a sibling. The gap between the box's top and the sibling's top
// is the box's height plus the margin group that left it; the box's own height shows whether that
// group was painted as part of the box or left outside it.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=800"><style>
body { margin: 0; }
.case, .child, .next { width: 100px; }
.next { height: 10px; }
#plain { }
#plainChild { height: 100px; margin-bottom: 30px; }
#a { min-height: 40px; max-height: 200px; }
#aChild { height: 100px; margin-bottom: 30px; }
#b { max-height: 50px; }
#bChild { height: 120px; margin-bottom: 20px; }
#c { min-height: 200px; }
#cChild { height: 100px; margin-bottom: 40px; }
#d { min-height: 60px; }
#dChild { margin-bottom: 40px; }
</style></head><body>
<div class="case" id="plain"><div class="child" id="plainChild"></div></div>
<div class="next" id="plainNext"></div>
<div class="case" id="a"><div class="child" id="aChild"></div></div>
<div class="next" id="aNext"></div>
<div class="case" id="b"><div class="child" id="bChild"></div></div>
<div class="next" id="bNext"></div>
<div class="case" id="c"><div class="child" id="cChild"></div></div>
<div class="next" id="cNext"></div>
<div class="case" id="d"><div id="dChild"></div></div>
<div class="next" id="dNext"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const box = (id: string) => document.getElementById(id)!;
const h = (id: string): number => Math.round(box(id).getBoundingClientRect().height);
const nextY = (id: string): number =>
  Math.round(box(id + "Next").getBoundingClientRect().y - box(id).getBoundingClientRect().y);
for (const id of ["plain", "a", "b", "c", "d"]) console.log("OUT " + id + "=" + h(id) + "," + nextY(id));
`;

const dir = mkdtempSync(join(tmpdir(), "native-margin-collapse-min-max-height-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const out: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^OUT (\w+)=(.*)$/.exec(line.trim());
  if (m !== null) out[m[1]] = m[2];
}

// No min-height or max-height: the child's 30px margin leaves the box, so the box is as tall as
// its child and the sibling starts after the margin. This is the control the next case matches.
check("an auto-height box leaves its child's bottom margin outside", out.plain === "100,130", out.plain ?? "missing");
// min-height 40px and max-height 200px do not affect the 100px the content gives the box, so the
// margin still leaves it: the box paints only the child's height, and the sibling starts after the
// collapsed margin (CSS 2.2 §8.3.1).
check("min-height and max-height that leave the used height alone do not stop the collapse",
  out.a === "100,130", out.a ?? "missing");
// A max-height below the content caps the box's height but has no say in the collapse: the child's
// 20px margin leaves the box, and the sibling starts 20px below the capped 50px box.
check("a max-height that caps the box does not keep its last child's bottom margin inside",
  out.b === "50,70", out.b ?? "missing");
// A min-height above the content does affect the used height, so the last child's margin stays
// inside it: the box is 200px tall and the sibling follows its bottom edge.
check("a min-height above the content keeps its last child's bottom margin inside", out.c === "200,200", out.c ?? "missing");
// The child is self-collapsing, so the box's own top margin would collapse with the child's bottom
// margin; a non-zero min-height keeps the box's two edges apart and the margin inside its height
// (CSS 2.2 §8.3.1), so the sibling starts at the box's bottom edge.
check("a non-zero min-height keeps a self-collapsing child's margin off the bottom edge",
  out.d === "60,60", out.d ?? "missing");

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
