// A cell lines up its first baseline with the other cells of its row when it is
// `vertical-align: baseline` (CSS 2.1 §17.5.3), and a block whose own text it holds answers for
// that baseline. When the block's `align-content` moves its lines — a centered or end-aligned
// text-only block, which carries the offset on the box because it has no fragments to move — the
// baseline has to move with the glyphs, or the neighbouring cell's text sits visibly off the row's
// shared baseline. The page also holds blocks with no offset of their own, which must stay put.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=320, height=260"><style>
@font-face { font-family: "Fixture"; src: url("fixture.ttf"); }
html, body { margin: 0; padding: 0; background: #ffffff; }
.t { position: absolute; left: 10px; border-spacing: 0; }
#t1 { top: 10px; }
#t2 { top: 90px; }
#t3 { top: 170px; }
td { padding: 0; width: 100px; font: 16px/20px "Fixture"; vertical-align: baseline; }
/* The block's box is 40px tall, so its one 20px line has 20px to be placed in. The third
   table's block names no align-content, so its text keeps the top of its box. */
.wrap { height: 40px; }
</style></head><body>
<table class="t" id="t1"><tr><td id="l1">HHHH</td><td><div id="r1" class="wrap" style="align-content: center">HHHH</div></td></tr></table>
<table class="t" id="t2"><tr><td id="l2">HHHH</td><td><div id="r2" class="wrap" style="align-content: end">HHHH</div></td></tr></table>
<table class="t" id="t3"><tr><td id="l3">HHHH</td><td><div id="r3" class="wrap">HHHH</div></td></tr></table>
<script src="app.ts"></script>
</body></html>`;

// The rects run reads them on the second frame, once the page has laid out and settled.
const SCRIPT = `
const ids = ["l1", "r1", "l2", "r2", "l3", "r3"];
const one = (v: number): number => Math.round(v * 10) / 10;
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ids) {
      const el = document.getElementById(id) as Element;
      const node = el.firstChild as Node;
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, (node as Text).data.length);
      const rect = r.getBoundingClientRect();
      console.log(id + " " + [rect.left, rect.top, rect.width, rect.height].map(one).join(","));
    }
  });
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : `: ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-table-cell-baseline-own-text-"));
copyFileSync(fileURLToPath(new URL("./fonts/NotoSans-Variable-Subset.ttf", import.meta.url)), join(dir, "fixture.ttf"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (run.status !== 0) throw new Error(`render failed\n${run.stderr}`);

const lines = run.stdout.split("\n").slice(0, -1);
const got: Record<string, number[]> = {};
for (const line of lines) {
  const [id, rest] = line.split(" ");
  got[id] = (rest ?? "").split(",").map(Number);
}
check("every line printed a rect", lines.length === 6, JSON.stringify(lines));

/** The line box's top, which is where the glyphs sit for a run of one font and line height. */
const top = (id: string): number => got[id]?.[1] ?? NaN;

// A row that lines its cells up on their first baselines puts the whole row on the lowest one:
// a centred block's text starts 10px into its 40px box, so the cell beside it drops its own text
// 10px to meet it, and an end-aligned block's 20px offset does the same by 20px. A block whose
// align-content says nothing keeps its text at the box's top, so the row needs no shift at all.
check("a centred block's text sits 10px into its box", top("r1") === 19, `${top("r1")}`);
check("the cell beside it drops its text onto the row's baseline", top("l1") === 19, `${top("l1")}`);
check("an end-aligned block's text sits 20px into its box", top("r2") === 109, `${top("r2")}`);
check("the cell beside it drops its text 20px to meet it", top("l2") === 109, `${top("l2")}`);
check("a block with no align-content keeps its text at its box top", top("r3") === 169, `${top("r3")}`);
check("the cell beside it stays at the row's baseline", top("l3") === 169, `${top("l3")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
