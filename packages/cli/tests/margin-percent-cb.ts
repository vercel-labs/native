// A percentage margin resolves against its containing block's inline size: the parent's content
// box for an in-flow box, the positioned ancestor's padding box for an absolute one, and the
// initial containing block for a fixed one — and the containing block's own percentage padding
// resolves against *its* containing block, not against its own width.
//   node tests/margin-percent-cb.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
body { margin: 0; }
/* A containing block 600 wide whose box is only 300 wide with 10% padding: the padding is 10% of
   600, so the content box is 300, and a 10% margin inside it is 30. */
#outer { width: 600px; }
#padparent { width: 300px; padding: 10%; }
#kid { margin-top: 10%; height: 10px; }
/* An absolutely positioned box inside a narrow DOM parent but a wide positioned ancestor. */
#pos { position: relative; width: 600px; }
#mid { width: 100px; }
#abs { position: absolute; margin-left: 10%; height: 10px; }
/* A fixed box measures against the initial containing block, the 400px window. */
#fix { position: fixed; margin-left: 10%; height: 10px; }
#narrowhost { width: 100px; }
/* The plain cases from the first packet: 10% of 200 is 20, 25% of 100 is 25, a length stays. */
#wide { width: 200px; }
#narrow { width: 100px; }
#basic { margin-top: 10%; margin-left: 10%; height: 10px; }
#basic2 { margin-top: 25%; height: 10px; }
#fixedlen { margin-top: 20px; height: 10px; }
/* Elements without a box keep the computed percentage; a box of another kind resolves it. */
#line { width: 200px; }
#span { margin-left: 10%; padding-left: 10%; }
#hidden { display: none; margin-top: 10%; padding-top: 10%; }
#contents { display: contents; margin-top: 10%; }
#ib { display: inline-block; margin-left: 10%; }
#vis { visibility: hidden; margin-top: 10%; }
#img { margin-left: 10%; width: 10px; height: 10px; }
/* A grid item's containing block is its grid area: column 2 is 200px, a two-column span 300px. */
#grid { display: grid; grid-template-columns: 100px 200px; width: 400px; }
#cell { grid-column: 2; margin-left: 10%; padding-left: 10%; height: 10px; }
#span2 { grid-column: 1 / span 2; margin-left: 10%; height: 10px; }
</style></head><body>
<div id="outer"><div id="padparent"><div id="kid"></div></div></div>
<div id="pos"><div id="mid"><div id="abs"></div></div></div>
<div id="narrowhost"><div id="fix"></div></div>
<div id="wide"><div id="basic"></div><div id="fixedlen"></div></div>
<div id="narrow"><div id="basic2"></div></div>
<div id="line"><span id="span">x</span><div id="ib">i</div><div id="vis">v</div><img id="img" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>
<div id="hidden">h</div>
<div id="contents">c</div>
<div id="grid"><div id="cell"></div><div id="span2"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const cs = (id: string, prop: string): string =>
  getComputedStyle(document.getElementById(id)!).getPropertyValue(prop);
const say = (what: string, v: unknown): void => console.log("OUT " + what + "=" + String(v));
say("padded", cs("kid", "margin-top"));
say("absolute", cs("abs", "margin-left"));
say("fixed", cs("fix", "margin-left"));
say("padding", cs("padparent", "padding-left"));
say("basic", cs("basic", "margin-top") + "," + cs("basic", "margin-left"));
say("basic2", cs("basic2", "margin-top"));
say("fixedlen", cs("fixedlen", "margin-top"));
say("inline", cs("span", "margin-left") + "," + cs("span", "padding-left"));
say("hidden", cs("hidden", "margin-top") + "," + cs("hidden", "padding-top"));
say("contents", cs("contents", "margin-top"));
say("inlineblock", cs("ib", "margin-left"));
say("visibility", cs("vis", "margin-top"));
say("replaced", cs("img", "margin-left"));
say("griditem", cs("cell", "margin-left") + "," + cs("cell", "padding-left"));
say("gridspan", cs("span2", "margin-left"));
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-margin-cb-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", timeout: 120000, env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png") } });
if (r.error !== undefined) throw new Error(`render failed or timed out: ${r.error.message}\n${r.stdout}`);
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = new Map<string, string>();
for (const line of r.stdout.split("\n")) {
  const m = /^OUT (\w+)=(.*)$/.exec(line.trim());
  if (m !== null) got.set(m[1], m[2]);
}
for (const [k, v] of got) console.log(`     ${k}=${v}`);
if (got.size === 0) console.log(`     raw: ${JSON.stringify(r.stdout.slice(0, 300))}`);
// Chrome 158 on this page: the padded box's padding is 10% of 600 = 60px, its content is 300, so
// the child's 10% margin is 30px; the absolute box measures 10% of #pos (600) = 60px; the fixed
// box measures 10% of the 400px viewport = 40px.
check("a percentage margin uses the containing block's content box, not the padded box width", got.get("padded") === "30px", got.get("padded"));
check("an absolute box's percentage margin uses its positioned ancestor", got.get("absolute") === "60px", got.get("absolute"));
check("a fixed box's percentage margin uses the initial containing block", got.get("fixed") === "40px", got.get("fixed"));
check("the parent's percentage padding resolves against its own containing block", got.get("padding") === "60px", got.get("padding"));
check("the plain cases still read as pixels", got.get("basic") === "20px,20px", got.get("basic"));
check("a percentage of a narrower box uses that box", got.get("basic2") === "25px", got.get("basic2"));
check("a length margin is unchanged", got.get("fixedlen") === "20px", got.get("fixedlen"));
// Chrome 158 keeps the computed percentage where there is no box, and resolves it where there is:
// the inline span reads 10%/10%, the display:none panel 10%/10%, display:contents 10%; an
// inline-block, a visibility:hidden block and a replaced inline all resolve 10% of 200px.
check("a non-replaced inline keeps the percentage", got.get("inline") === "10%,10%", got.get("inline"));
check("display:none keeps the percentage", got.get("hidden") === "10%,10%", got.get("hidden"));
check("display:contents keeps the percentage", got.get("contents") === "10%", got.get("contents"));
check("an inline-block resolves its percentage", got.get("inlineblock") === "20px", got.get("inlineblock"));
check("a visibility:hidden box still resolves", got.get("visibility") === "20px", got.get("visibility"));
check("a replaced inline resolves its percentage", got.get("replaced") === "20px", got.get("replaced"));
// Chrome 158: a grid item's percentage resolves against its grid area — 10% of the 200px second
// column for the item placed there, and 10% of the 300px the two columns span for the spanning one.
check("a grid item uses its grid area", got.get("griditem") === "20px,20px", got.get("griditem"));
check("a spanning grid item uses the spanned area", got.get("gridspan") === "30px", got.get("gridspan"));

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
