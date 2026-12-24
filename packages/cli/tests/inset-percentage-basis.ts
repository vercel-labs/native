// What a percentage inset measures, for the two positioning schemes whose basis isn't the parent's
// content box: a relatively positioned grid item resolves against its grid area, and a sticky box
// resolves against its nearest scrollport. Both read back as used px from getComputedStyle
// (CSSOM 9 "resolved value", CSS Position 3 §3.1).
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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; }
/* A grid item's containing block is the area it was placed in (CSS Grid 1 §8), not the grid's
   content box: the item in the 200x50 area measures that area. */
#grid { display: grid; width: 400px; height: 300px; grid-template-columns: 200px 200px;
  grid-template-rows: 50px 250px; }
#gi { position: relative; grid-column: 2; grid-row: 1; left: 50%; top: 10%; }
#gb { position: relative; grid-column: 1; grid-row: 2; right: 25%; bottom: 20%; }
/* A vertical grid runs its inline axis down the page, so the area's 100px column is its height
   and its 50px row is its width. */
#vgrid { display: grid; writing-mode: vertical-lr; width: 100px; height: 200px;
  grid-template-columns: 100px 100px; grid-template-rows: 50px 50px; }
#vi { position: relative; grid-column: 2; grid-row: 2; top: 10%; left: 10%; }
/* A padded scroll container's scrollport is its padding box (CSS Position 3 §3.1), 320x240 here,
   not the 300x200 content box inside the padding. */
#sc { overflow: hidden; width: 300px; height: 200px; padding: 20px 10px; }
#st { position: sticky; top: 50%; left: 25%; height: 10px; }
/* A relatively positioned block box still measures its parent's content box. */
#blk { position: relative; width: 200px; }
#bi { position: relative; left: 50%; }
</style></head><body>
<div id="grid"><div id="gi"></div><div id="gb"></div></div>
<div id="vgrid"><div id="vi"></div></div>
<div id="sc"><div id="st"></div></div>
<div id="blk"><div id="bi"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const cs = (id: string) => getComputedStyle(document.getElementById(id)!);
const gi = cs("gi"), gb = cs("gb"), vi = cs("vi"), st = cs("st"), bi = cs("bi");
console.log("OUT "
  + "|gi.left=" + gi.left + "|gi.top=" + gi.top
  + "|gb.right=" + gb.right + "|gb.bottom=" + gb.bottom
  + "|vi.left=" + vi.left + "|vi.top=" + vi.top
  + "|st.top=" + st.top + "|st.left=" + st.left
  + "|bi.left=" + bi.left);
`;

const dir = mkdtempSync(join(tmpdir(), "native-inset-percentage-basis-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 1" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const line = (r.stdout + r.stderr).split("\n").find((l) => l.startsWith("OUT ")) ?? "";
const got = line.replace(/^OUT /, "");
const field = (name: string): string => {
  const at = got.indexOf("|" + name + "=");
  if (at < 0) return "";
  const start = at + name.length + 2;
  const end = got.indexOf("|", start);
  return got.slice(start, end < 0 ? got.length : end);
};

// The grid area is what the percentage measures: half of its 200px column, a tenth of its 50px row.
check("a grid item's left percentage measures its area", field("gi.left") === "100px", got);
check("a grid item's top percentage measures its area's height", field("gi.top") === "5px", got);
// The second item sits in the 200px column, 250px row.
check("a grid item's right percentage measures its area", field("gb.right") === "50px", got);
check("a grid item's bottom percentage measures its area's height", field("gb.bottom") === "50px", got);
// vertical-lr: the area is 50px wide and 100px tall.
check("a vertical grid item's left percentage measures its area's width", field("vi.left") === "5px", got);
check("a vertical grid item's top percentage measures its area's height", field("vi.top") === "10px", got);
// The scrollport is the scroller's padding box: 320px and 240px.
check("a sticky top percentage measures the scrollport", field("st.top") === "120px", got);
check("a sticky left percentage measures the scrollport", field("st.left") === "80px", got);
// An in-flow relative box is unaffected: the parent's 200px content box.
check("a block's relative percentage still measures its parent", field("bi.left") === "100px", got);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
