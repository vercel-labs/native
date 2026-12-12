// Flex baseline alignment: a line's cross size holds its baseline group's largest ascent and
// largest descent together (CSS Flexbox 9.4 step 8), a descent can be negative when a baseline
// sits below its item (so it adds nothing), wrap-reverse packs the first-baseline group against
// the line's cross-start edge at the bottom (CSS Flexbox 8.3), and a right-to-left column lines
// its items up from the right (CSS Align 9.1).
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
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function r(id: string): DOMRect {
  return (document.getElementById(id) as HTMLElement).getBoundingClientRect();
}
const A = r("A"), B = r("B"), C = r("C"), D = r("D");
console.log("A " + A.height + " " + (r("a1").top - A.top) + " " + (r("a2").top - A.top));
console.log("B " + B.height + " " + (r("b1").top - B.top) + " " + (r("b2").top - B.top));
console.log("C " + C.height);
console.log("D " + (r("d1").left - D.left) + " " + (r("d2").left - D.left));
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
console.log(`     got A=${aH},${a1},${a2} B=${bH},${b1},${b2} C=${cH} D=${d1},${d2}`);

check("a line holds its group's largest ascent and descent together", aH === 70, String(aH));
check("baseline-aligned items share the baseline", a1 === 20 && a2 === 0, `${a1}, ${a2}`);
check("wrap-reverse packs the first-baseline group at the bottom", bH === 30 && b1 === 20 && b2 === 20,
  `${bH}, ${b1}, ${b2}`);
check("a baseline below the item adds no descent", cH === 100, String(cH));
check("a right-to-left column lines its items up from the right", d1 === 85 && d2 === 85, `${d1}, ${d2}`);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
