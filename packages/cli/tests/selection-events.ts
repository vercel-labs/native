// A pointer selection sends `selectionchange` at the document, as a browser does, and
// `document.getSelection()` reports the range it made. An editor keeps its toolbar in step through
// that event.   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=420, height=200"><style>
body { margin: 0; }
#e { position: absolute; left: 10px; top: 10px; width: 380px; min-height: 60px; font: 20px sans-serif; }
/* The log sits below the editor, and the diagnostic never takes a point the drags aim at. */
#log { position: fixed; left: 10px; top: 150px; margin: 0; }
#diag { display: none; }
</style></head><body>
<div id="e" contenteditable="true"><h1>Heading</h1><p>Some words to select</p></div>
<p id="log">count=0 state=-</p>
<p id="diag">diag -</p>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = document.getElementById("log")!;
const diag = document.getElementById("diag")!;
const host = document.getElementById("e")!;
const head = host.querySelector("h1")!;
/** A rect as one string, so a CI log says where the text and selection actually are. */
function rect(el: { getBoundingClientRect(): { left: number; top: number; width: number; height: number } }): string {
  const r = el.getBoundingClientRect();
  return [r.left, r.top, r.width, r.height].map((v) => String(Math.round(v * 100) / 100)).join(",");
}
function describe(stage: string): string {
  const cs = getComputedStyle(head);
  // The heading's current text child, not one captured at start: the rewrite below replaces it.
  const node = head.firstChild;
  const text = node === null ? "" : String(node.textContent ?? "");
  let range = "none";
  if (node !== null && text !== "") {
    const rg = document.createRange();
    rg.setStart(node, 0);
    rg.setEnd(node, text.length);
    range = rect(rg);
  }
  const sel = document.getSelection();
  const af = sel === null ? "-" : String(sel.anchorOffset) + "/" + String(sel.focusOffset);
  const nodes = sel === null || sel.anchorNode === null || sel.focusNode === null ? "-" :
    String(sel.anchorNode.nodeName) + "/" + String(sel.focusNode.nodeName);
  // A point that names the #text textContent detached is no longer its parent's current child.
  let cur = "-";
  if (sel !== null && sel.anchorNode !== null && sel.focusNode !== null) {
    const a = sel.anchorNode, f = sel.focusNode;
    const current = (n: Node): boolean => n.isTextNode && n.parentNode !== null && n.parentNode.firstChild === n;
    cur = String(current(a)) + "/" + String(current(f));
  }
  return "diag " + stage + " font=" + cs.fontSize + " family=" + cs.fontFamily + " lh=" + cs.lineHeight +
    " host=" + rect(host) + " h=" + rect(head) + " range=" + range + " af=" + af + " nodes=" + nodes + " cur=" + cur;
}
diag.textContent = describe("start");
let count = 0;
document.addEventListener("selectionchange", () => {
  count++;
  const sel = document.getSelection();
  const state = sel === null ? "none" : String(sel.rangeCount) + ":" + String(sel.toString().length);
  log.textContent = "count=" + String(count) + " state=" + state;
  diag.textContent = describe("change" + String(count));
});
// Replaces the heading's materialized #text with a new one; a later drag must name the new node.
window.addEventListener("keydown", (ev: KeyboardEvent) => {
  if (ev.key !== "r") return;
  // A rewrite, not typing: the key must not also insert into the contenteditable.
  ev.preventDefault();
  // Replace each block's materialized #text with a new one. A later drag names the new nodes.
  head.textContent = "Rewritten heading";
  const para = host.querySelector("p");
  if (para !== null) para.textContent = "Rewritten words to select";
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-selection-events-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const run = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 0 | dragat 20 50 130 50 | frame 16 | print #log | print #diag | clickat 60 45 | frame 16 | print #log | clickat 40 60 | frame 16 | key Meta+a | frame 16 | print #log | key r | frame 16 | dragat 20 50 130 50 | frame 16 | print #log | print #diag" },
});
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);
const lines = run.stdout.trim().split("\n");
const dragged = lines[0];
const diagnostic = lines[1] ?? "diag missing";
const clicked = lines[2];
const hostAll = lines[3];
const rewritten = lines[4] ?? "no rewrite line";
const rewrittenDiag = lines[5] ?? "diag missing";
// Printed whatever the result: a runner that lays the text out differently says so in its log.
console.log(`     ${diagnostic}`);
console.log(`     ${rewrittenDiag}`);
check("a drag sends selectionchange with a range", /^count=[1-9]\d* state=1:[1-9]\d*$/.test(dragged), `${dragged} | ${diagnostic}`);
check("a click moves the caret and sends it again", /^count=[1-9]\d* state=[01]:0$/.test(clicked), `${clicked} | ${diagnostic}`);
check("Cmd+A in the host selects all of its text", /^count=[1-9]\d* state=1:27$/.test(hostAll), `${hostAll} | ${diagnostic}`);
check("a drag after textContent selects the replacement text",
  /^count=[1-9]\d* state=1:[1-9]\d*$/.test(rewritten), `${rewritten} | ${rewrittenDiag}`);
check("the selection after textContent names the replacement text node",
  / cur=true\/true$/.test(rewrittenDiag), rewrittenDiag);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
