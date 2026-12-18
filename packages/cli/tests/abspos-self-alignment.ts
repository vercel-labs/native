// `align-self`, `justify-self` and `place-self` on an absolutely positioned box: any value but
// `normal` and `stretch` leaves the box its fit-content size and aligns its margin box inside the
// inset-modified containing block (CSS Position 3 §§4.1, 4.3; CSS Box Alignment 3 §§6.1-6.2), in
// the containing block's writing mode, with `self-*` keywords and the fallback of a baseline
// position read from the box's own edges, and in a grid area's axes where those turn.
// An overflowing box without `unsafe` is kept inside the containing block (Box Alignment 3
// §4.4.1.2).
//   node tests/abspos-self-alignment.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Each case is an item inside a 100x80 containing block at (0, 0); its content is a 20x10 block.
// A square one, so that the grid cases read the same whichever way its tracks are measured.
const GRID_VERTICAL = "display: grid; width: 80px; height: 80px; " +
  "writing-mode: vertical-rl; grid-template: 1fr / 1fr;";
const GRID_HORIZONTAL = "display: grid; width: 80px; height: 80px; grid-template: 1fr / 1fr;";
const CASES: [id: string, cb: string, item: string][] = [
  ["center", "", "inset: 0; place-self: center;"],
  ["endStart", "", "inset: 0; align-self: end; justify-self: start;"],
  ["flexEnd", "", "inset: 0; align-self: flex-end; justify-self: flex-end;"],
  ["insets", "", "top: 10px; bottom: 30px; left: 20px; right: 0; place-self: end;"],
  ["margins", "", "inset: 0; place-self: center; margin: 4px 6px 0 0;"],
  ["rtlStart", "direction: rtl;", "inset: 0; justify-self: start;"],
  ["rtlLeft", "direction: rtl;", "inset: 0; justify-self: left;"],
  ["selfEnd", "", "inset: 0; justify-self: self-end; direction: rtl;"],
  ["normal", "", "inset: 0;"],
  ["stretch", "", "inset: 0; place-self: stretch;"],
  ["oneInset", "", "top: 0; left: 0; place-self: end;"],
  ["fixed", "", "inset: 0; width: 40px; height: 40px; place-self: end;"],
  ["autoMargin", "", "inset: 0; width: 40px; height: 20px; margin: auto; place-self: end;"],
  ["vrlStart", "writing-mode: vertical-rl;", "inset: 0; height: 10px; align-self: start; justify-self: end;"],
  ["overflow", "", "inset: 0; width: 140px; height: 10px; justify-self: center;"],
  ["unsafe", "", "inset: 0; width: 140px; height: 10px; justify-self: unsafe center;"],
  ["rtlBaseline", "", "inset: 0; justify-self: baseline; direction: rtl;"],
  ["rtlLastBaseline", "", "inset: 0; justify-self: last baseline; direction: rtl;"],
  ["gridVertFill", GRID_VERTICAL, "inset: 0;"],
  ["gridVertEnd", GRID_VERTICAL, "inset: 0; width: 20px; height: 10px; justify-self: end; align-self: start;"],
  ["gridVertStart", GRID_VERTICAL, "inset: 0; width: 20px; height: 10px; justify-self: start; align-self: end;"],
  // A horizontal grid keeps the page's axes, so justify-self runs along x and align-self along y.
  ["gridEndStart", GRID_HORIZONTAL, "inset: 0; width: 20px; height: 10px; justify-self: end; align-self: start;"],
  ["gridRtlStart", "direction: rtl; " + GRID_HORIZONTAL, "inset: 0; width: 20px; height: 10px; justify-self: start; align-self: end;"],
];

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=1400"><style>
body { margin: 0; }
.cb { position: relative; width: 100px; height: 80px; margin-bottom: 4px; }
.item { position: absolute; background: lime; grid-row: 1; grid-column: 1; }
.item::before { content: ""; display: block; width: 20px; height: 10px; }
</style></head><body>
${CASES.map(([id, cb, item]) =>
  `<div class="cb" style="${cb}"><div class="item" id="${id}" style="writing-mode: horizontal-tb; ${item}"></div></div>`).join("\n")}
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const ids = ${JSON.stringify(CASES.map((c) => c[0]))};
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const out: string[] = [];
    for (const id of ids) {
      const el = document.getElementById(id)!;
      const r = el.getBoundingClientRect();
      const p = el.parentElement!.getBoundingClientRect();
      out.push(id + "=" + Math.round(r.x - p.x) + "," + Math.round(r.y - p.y) + "," +
        Math.round(r.width) + "x" + Math.round(r.height));
    }
    console.log(out.join("\\n"));
  });
});
`;

// x,y relative to the containing block, then width x height.
const EXPECTED: Record<string, string> = {
  center: "40,35,20x10",
  endStart: "0,70,20x10",
  flexEnd: "80,70,20x10",
  // The inset-modified block runs x 20..100, y 10..50.
  insets: "80,40,20x10",
  // The margin box (26x14) is centered; the border box sits inside its margins.
  margins: "37,37,20x10",
  // A right-to-left containing block starts on the right; `left` stays on the left. align-self is
  // still `normal`, so the height fills the block.
  rtlStart: "80,0,20x80",
  rtlLeft: "0,0,20x80",
  // The box's own end edge is the left one when it runs right to left.
  selfEnd: "0,0,20x80",
  normal: "0,0,100x80",
  stretch: "0,0,100x80",
  // One auto inset: the box keeps to the edge of its stronger inset.
  oneInset: "0,0,20x10",
  fixed: "60,40,40x40",
  // Auto margins win over the self-alignment (CSS Position 3 §4.3).
  autoMargin: "30,30,40x20",
  // A vertical-rl block axis starts on the right, so align-self: start puts the fit-content width
  // there; its inline axis runs down from the top, so justify-self: end puts the box at the bottom.
  vrlStart: "80,70,20x10",
  // Too wide for the block: kept covering it from the start edge rather than centered past it.
  overflow: "0,0,140x10",
  unsafe: "-20,0,140x10",
  // A baseline position has no baseline to share, so it falls back to `safe self-start`, which is
  // the box's own start edge: the right one when it runs right to left (CSS Box Alignment 3 §4.2).
  rtlBaseline: "80,0,20x80",
  // `last baseline` falls back to `safe self-end`, the box's own left edge here.
  rtlLastBaseline: "0,0,20x80",
  // The cell of an 80x80 vertical-rl grid, which the two cases below align within.
  gridVertFill: "0,0,80x80",
  // A grid area's axes run down the page even though its box is measured in page space, so
  // align-self starts this one at the right edge of the cell and justify-self ends it at the bottom.
  gridVertEnd: "60,70,20x10",
  gridVertStart: "0,0,20x10",
  // A grid laid out in page space still has the page's axes, so the two stay unswapped: end on the
  // x axis and start down it.
  gridEndStart: "60,0,20x10",
  // A right-to-left horizontal grid starts on the right, so justify-self: start is the right edge
  // and align-self: end the bottom.
  gridRtlStart: "60,70,20x10",
};

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-abspos-self-alignment-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8", cwd: process.cwd() });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const values: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^(\w+)=(.*)$/.exec(line.trim());
  if (m) values[m[1]] = m[2];
}

for (const [id, , item] of CASES) {
  check(`${id}: ${item}`, values[id] === EXPECTED[id], `expected ${EXPECTED[id]}, got ${values[id]}`);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
