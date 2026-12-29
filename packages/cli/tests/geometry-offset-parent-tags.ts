// offsetParent picks a table or a cell by tag name, and only for a static box (CSSOM View, 7.1):
// a `td` or `th` is the offset parent of a static box inside it, a positioned box inside one
// steps past the cell and the table to its positioned ancestor (or the body), and a `div` that
// merely displays as a table or a cell is not an offset parent at all.
//   npm test
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; }
table, td, th { padding: 0; border: 0; }
#fakeTable { display: table; }
#fakeCell { display: table-cell; }
#pos { position: relative; }
.abs { position: absolute; top: 0; left: 0; }
</style></head><body>
<table>
<tr><td id="cell"><div id="inCell"></div><div id="absInCell" class="abs"></div></td></tr>
<tr><th id="head"><div id="inHead"></div></th></tr>
</table>
<div id="fakeTable"><div id="inFakeTable"></div></div>
<div id="fakeCell"><div id="inFakeCell"></div></div>
<div id="pos"><table><tr><td id="posCell"><div id="absInPosCell" class="abs"></div></td></tr></table></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };

const byId = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const parent = (id: string): string => {
  const p = byId(id).offsetParent as unknown as HTMLElement | null;
  return p === null ? "null" : (p.id === "" ? p.tagName.toLowerCase() : p.id);
};

requestAnimationFrame(() => {
  log("static in cell " + parent("inCell"));
  log("static in heading " + parent("inHead"));
  log("positioned in cell " + parent("absInCell"));
  log("static in fake table " + parent("inFakeTable"));
  log("static in fake cell " + parent("inFakeCell"));
  log("positioned in a cell inside a positioned box " + parent("absInPosCell"));
});
`;

const EXPECTED_LOG = [
  "static in cell cell",
  "static in heading head",
  // The cell and the table are offset parents of a static box only, so a positioned box inside
  // one measures from the body here.
  "positioned in cell body",
  "static in fake table body",
  "static in fake cell body",
  "positioned in a cell inside a positioned box pos",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-geometry-offset-parent-tags-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
const want = EXPECTED_LOG;
check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got.slice(want.length))}`);
const n = Math.min(got.length, want.length);
for (let i = 0; i < n; i++) check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
