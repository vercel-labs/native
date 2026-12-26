// A header cell is centred only while the alignment it would inherit is still the initial `start`.
// HTML's Tables section asks for a UA rule that matches a `th` whose parent's computed text-align is
// its initial value, rather than a plain `center` on every header: a table with its own text-align
// hands that alignment down to its headers, and only a table that leaves text-align alone gets
// centred ones.
//   node tests/th-text-align.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Each table holds one header cell with one letter in it, so the cell's alignment shows as where
// the letter sits inside the cell's content box. The tables are identical apart from text-align.
const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=400"><style>
body { margin: 0; font-family: monospace; font-size: 10px; }
table { border-collapse: separate; border-spacing: 0; margin: 0; }
th { width: 100px; padding: 0; border: 0; font-weight: 400; }
</style></head><body>
<table id="plain"><tr><th id="plainCell"><span id="plainText">A</span></th></tr></table>
<table id="inheritTable" style="text-align: inherit"><tr><th id="inheritCell"><span id="inheritText">A</span></th></tr></table>
<table id="startTable" style="text-align: start"><tr><th id="startCell"><span id="startText">A</span></th></tr></table>
<table id="leftTable" style="text-align: left"><tr><th id="leftCell"><span id="leftText">A</span></th></tr></table>
<table id="endTable" style="text-align: end"><tr><th id="endCell"><span id="endText">A</span></th></tr></table>
<table id="rightTable" style="text-align: right"><tr><th id="rightCell"><span id="rightText">A</span></th></tr></table>
<table id="centerTable" style="text-align: center"><tr><th id="centerCell"><span id="centerText">A</span></th></tr></table>
<table id="ownTable"><tr><th id="ownCell" style="text-align: inherit"><span id="ownText">A</span></th></tr></table>
<table id="authorTable" style="text-align: left"><tr><th id="authorCell" style="text-align: right"><span id="authorText">A</span></th></tr></table>
<table id="liveTable"><tr><th id="liveCell"><span id="liveText">A</span></th></tr></table>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const cellOf = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
/** Where the letter sits in its cell: "center", "start" (the left in ltr) or "end" (the right). */
function where(id: string): string {
  const cell = cellOf(id + "Cell");
  const text = cellOf(id + "Text");
  const cellBox = cell.getBoundingClientRect();
  const textBox = text.getBoundingClientRect();
  const spare = cellBox.width - textBox.width;
  const offset = textBox.left - cellBox.left;
  if (Math.abs(offset - spare / 2) <= 1) return "center";
  if (Math.abs(offset) <= 1) return "start";
  if (Math.abs(offset - spare) <= 1) return "end";
  return "offset:" + offset.toFixed(1) + "/" + spare.toFixed(1);
}
function report(prefix: string): void {
  for (const id of ["plain", "inherit", "start", "left", "end", "right", "center", "own", "author", "live"]) {
    const align = getComputedStyle(cellOf(id + "Cell")).textAlign;
    console.log(prefix + id + "=" + align + ":" + where(id));
  }
}
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    report("before:");
    // A table whose alignment moves at runtime reaches the header cell that inherits from it: the
    // cell's own value is computed from its parent's, so the pass restyles it.
    cellOf("liveTable").style.textAlign = "right";
    report("after:");
    // The internal value round-trips through the CSSOM as the keyword it was written as, and it
    // computes like the UA sheet's own rule: this cell's table is left-aligned, so the value
    // resolves to that inherited alignment rather than to a centre.
    const roundTrip = cellOf("authorCell");
    roundTrip.style.textAlign = "-internal-center";
    console.log("roundTrip=" + roundTrip.style.textAlign + ":" + getComputedStyle(roundTrip).textAlign);
  });
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-th-text-align-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = `${r.stdout}${r.stderr}`;
const values: Record<string, string> = {};
for (const line of out.split("\n")) {
  const m = /^(before|after):(\w+)=(.*)$/.exec(line.trim());
  if (m !== null) values[`${m[1]}:${m[2]}`] = m[3];
  const rt = /^roundTrip=(.*)$/.exec(line.trim());
  if (rt !== null) values.roundTrip = rt[1];
}

/** A cell's computed text-align and the side its letter sits on, as "<align>:<side>". */
function want(name: string, expected: string): void {
  check(`${name} is ${expected}`, values[name] === expected, `got ${values[name] ?? "nothing"}\n${out.trim()}`);
}

// A table that says nothing about text-align leaves the inherited value the initial `start`, so the
// header is centred.
want("before:plain", "center:center");
// `text-align: inherit` on the table inherits the initial `start`, so its header is centred.
want("before:inherit", "center:center");
// `text-align: inherit` on the cell itself names the alignment it inherits, which is the initial
// `start`: the cell's own declaration replaces the UA rule's conditional centre.
want("before:own", "start:start");
// Any other inherited value is the header's own: `start` and `end` keep their logical keyword and
// follow the writing direction, `left` and `right` stay put, and `center` is centre.
want("before:start", "center:center");
want("before:left", "left:start");
want("before:end", "end:end");
want("before:right", "right:end");
want("before:center", "center:center");
// The cell's own declaration wins over the UA rule, as an author declaration wins over every UA one.
want("before:author", "right:end");
// A table that is still centred when the first pass runs keeps a centred header.
want("before:live", "center:center");
// The table's alignment moved, and the header followed it.
want("after:live", "right:end");
// A declaration a page writes reads back as written, and computes like the UA rule does: the
// table around this cell is left-aligned, so the conditional value resolves to that alignment.
want("roundTrip", "-internal-center:left");

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
