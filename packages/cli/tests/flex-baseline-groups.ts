// Flex baseline alignment: a line's cross size holds its baseline group's largest ascent and
// largest descent together (CSS Flexbox 9.4 step 8), a descent can be negative when a baseline
// sits below its item (so it adds nothing), wrap-reverse packs the first-baseline group against
// the line's cross-start edge at the bottom (CSS Flexbox 8.3), a last-baseline group packs
// against the line's cross-end edge (CSS Align 9.3), and a right-to-left column lines its items
// up from the right (CSS Align 9.1). An item with no baseline of its own synthesizes one from its
// border box: the line-under edge, or the middle of the box where the dominant baseline is the
// central one, as it is for upright vertical text (CSS Align 9.1, CSS Writing Modes 4.2).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=600"><style>
body { margin: 0; }
.f { display: flex; position: relative; align-items: baseline; }
.f > div { flex: none; background: green; }
.v { display: flex; position: relative; align-items: baseline; }
.v > div { flex: none; background: green; }
</style></head><body>
<!-- A: no baselines, so each item's is its border box's bottom edge. a: ascent 20, descent 30
     (its bottom margin); b: ascent 40. The line needs 40 + 30 = 70, more than either item. -->
<div class="f" id="A">
  <div id="a1" style="width: 10px; height: 20px; margin-bottom: 30px"></div>
  <div id="a2" style="width: 10px; height: 40px"></div>
</div>
<!-- B: wrap-reverse puts the cross-start at the bottom, so the baseline group sits flush there. -->
<div class="f" id="B" style="flex-wrap: wrap-reverse; width: 100px">
  <div id="b1" style="width: 10px; height: 10px"></div>
  <div id="b2" style="width: 10px; height: 10px; margin-top: 5px"></div>
  <div id="b3" style="width: 10px; height: 30px; align-self: flex-start"></div>
</div>
<!-- C: the item's baseline lies below it, so the line is only as tall as the item. -->
<div class="f" id="C" style="width: 100px">
  <div style="height: 100px; width: 100px"><div style="margin-top: 200px">x</div></div>
</div>
<!-- D: a right-to-left column synthesizes on each item's left edge and lines up from the right,
     where the inline-start margin is. -->
<div class="f" id="D" style="flex-direction: column; direction: rtl; width: 100px">
  <div id="d1" style="width: 10px; height: 10px"></div>
  <div id="d2" style="width: 10px; height: 10px; margin-inline-start: 5px"></div>
</div>
<!-- E: last baseline: the group packs against the cross-end edge, and the line still holds the
     largest ascent and the largest descent together, the bottom margin included. e1: ascent 20,
     descent 30; e2: ascent 40, descent 0, so the line needs 40 + 30 = 70. -->
<div class="f" id="E" style="align-items: last baseline; width: 200px">
  <div id="e1" style="width: 10px; height: 20px; margin-bottom: 30px"></div>
  <div id="e2" style="width: 10px; height: 40px"></div>
</div>
<!-- F: one line holding a first-baseline group and a last-baseline group packs each against its
     own edge: the first group at the cross-start edge (f1's ascent 30), the last at the cross-end
     edge (f2's 40 ascent and 10 descent). -->
<div class="f" id="F" style="width: 200px">
  <div id="f1" style="width: 10px; height: 20px; margin-top: 10px"></div>
  <div id="f2" style="width: 10px; height: 40px; margin-bottom: 10px; align-self: last baseline"></div>
</div>
<!-- G: wrap-reverse turns the cross axis around, so the last-baseline group packs against the
     cross-end edge at the top. g3, outside both groups, decides the line's 60px cross size. -->
<div class="f" id="G" style="align-items: last baseline; flex-wrap: wrap-reverse; width: 200px">
  <div id="g1" style="width: 10px; height: 20px; margin-top: 10px"></div>
  <div id="g2" style="width: 10px; height: 40px; margin-bottom: 10px"></div>
  <div id="g3" style="width: 10px; height: 60px; align-self: flex-start"></div>
</div>
<!-- P: a vertical row aligns its items on the central baseline, halfway across the border box, so
     an empty item lines up with a text item on the same middle of the line. -->
<div class="v" id="P" style="writing-mode: vertical-rl; width: 100px; height: 100px">
  <div id="p1" style="width: 20px; height: 10px"></div>
  <div id="p2" style="width: 20px; height: 10px; line-height: 20px; font-size: 16px">x</div>
</div>
<!-- Q: two empty items of different sizes share the central baseline, so their middles meet
     rather than their line-under edges. -->
<div class="v" id="Q" style="writing-mode: vertical-rl; width: 100px; height: 100px">
  <div id="q1" style="width: 10px; height: 10px"></div>
  <div id="q2" style="width: 30px; height: 10px"></div>
</div>
<!-- R, S: sideways text keeps the alphabetic baseline, on the line-under edge at the left, so
     both containers line their items up there instead of on the middle. -->
<div class="v" id="R" style="writing-mode: sideways-rl; width: 100px; height: 100px">
  <div id="r1" style="width: 20px; height: 10px"></div>
  <div id="r2" style="width: 10px; height: 10px"></div>
</div>
<div class="v" id="S" style="writing-mode: vertical-rl; text-orientation: sideways; width: 100px; height: 100px">
  <div id="s1" style="width: 20px; height: 10px"></div>
  <div id="s2" style="width: 10px; height: 10px"></div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function r(id: string): DOMRect {
  return (document.getElementById(id) as HTMLElement).getBoundingClientRect();
}
function midX(id: string): number {
  const b = r(id);
  return (b.left + b.right) / 2;
}
const A = r("A"), B = r("B"), C = r("C"), D = r("D"), E = r("E"), F = r("F"), G = r("G");
console.log("A " + A.height + " " + (r("a1").top - A.top) + " " + (r("a2").top - A.top));
console.log("B " + B.height + " " + (r("b1").top - B.top) + " " + (r("b2").top - B.top));
console.log("C " + C.height);
console.log("D " + (r("d1").left - D.left) + " " + (r("d2").left - D.left));
console.log("E " + E.height + " " + (r("e1").top - E.top) + " " + (r("e2").top - E.top));
console.log("F " + F.height + " " + (r("f1").top - F.top) + " " + (r("f2").top - F.top));
console.log("G " + G.height + " " + (r("g1").top - G.top) + " " + (r("g2").top - G.top));
console.log("P " + midX("p1") + " " + r("p1").width + " " + midX("p2") + " " + r("p2").width);
console.log("Q " + midX("q1") + " " + r("q1").width + " " + midX("q2") + " " + r("q2").width);
console.log("R " + r("r1").left + " " + r("r1").width + " " + r("r2").left + " " + r("r2").width);
console.log("S " + r("s1").left + " " + r("s1").width + " " + r("s2").left + " " + r("s2").width);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-flex-baseline-groups-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const run = spawnSync(exe, [], { encoding: "utf8", env });
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);
const nums = (prefix: string): number[] =>
  (run.stdout.split("\n").find((l) => l.startsWith(prefix + " ")) ?? "").split(" ").slice(1).map(Number);
const [aH, a1, a2] = nums("A");
const [bH, b1, b2] = nums("B");
const [cH] = nums("C");
const [d1, d2] = nums("D");
const [eH, e1, e2] = nums("E");
const [fH, f1, f2] = nums("F");
const [gH, g1, g2] = nums("G");
const [p1, p1w, p2, p2w] = nums("P");
const [q1, q1w, q2, q2w] = nums("Q");
const [r1, r1w, r2, r2w] = nums("R");
const [s1, s1w, s2, s2w] = nums("S");
console.log(`     got A=${aH},${a1},${a2} B=${bH},${b1},${b2} C=${cH} D=${d1},${d2}` +
  ` E=${eH},${e1},${e2} F=${fH},${f1},${f2} G=${gH},${g1},${g2}` +
  ` P=${p1},${p1w},${p2},${p2w} Q=${q1},${q1w},${q2},${q2w}` +
  ` R=${r1},${r1w},${r2},${r2w} S=${s1},${s1w},${s2},${s2w}`);
const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.5;

check("a line holds its group's largest ascent and descent together", aH === 70, String(aH));
check("baseline-aligned items share the baseline", a1 === 20 && a2 === 0, `${a1}, ${a2}`);
check("wrap-reverse packs the first-baseline group at the bottom", bH === 30 && b1 === 20 && b2 === 20,
  `${bH}, ${b1}, ${b2}`);
check("a baseline below the item adds no descent", cH === 100, String(cH));
check("a right-to-left column lines its items up from the right", d1 === 85 && d2 === 85, `${d1}, ${d2}`);
check("last baseline packs its group against the cross-end edge, bottom margin included",
  eH === 70 && e1 === 20 && e2 === 0, `${eH}, ${e1}, ${e2}`);
check("a first- and a last-baseline group each pack against their own edge",
  fH === 50 && f1 === 10 && f2 === 0, `${fH}, ${f1}, ${f2}`);
check("wrap-reverse packs the last-baseline group against the top", gH === 60 && g1 === 20 && g2 === 0,
  `${gH}, ${g1}, ${g2}`);
check("a vertical row meets an empty item on the central baseline", near(p1, p2), `${p1}, ${p2}`);
check("two unequal empty items share the central baseline", near(q1, q2), `${q1}, ${q2}`);
check("sideways text keeps the alphabetic baseline", near(r1, r2) && near(s1, s2),
  `${r1}, ${r2}, ${s1}, ${s2}`);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
