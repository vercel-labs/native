// A page with a single author sheet still tracks which rules that sheet carries: dropping its
// <style> element takes those rules out of the cascade, and nothing else. An SVG presentation
// attribute, held in a slot the build writes no sheet for, keeps painting after the sheet goes.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>style-single-sheet</title></head><body>
<div id="holder"><style id="only">
#box { background-color: rgb(0, 0, 255); }
</style></div>
<div id="box">b</div>
<svg id="svg" viewBox="0 0 20 20"><rect id="rect" width="10" height="10" fill="red"/></svg>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const box = document.getElementById("box") as HTMLElement;
const rect = document.getElementById("rect") as SVGRectElement;
const holder = document.getElementById("holder") as HTMLElement;
const only = document.getElementById("only") as HTMLStyleElement;
const value = (el: Element, prop: string): string => getComputedStyle(el).getPropertyValue(prop);

// The page's only sheet paints the box's background; the rect's fill is a presentation attribute.
log("start " + value(box, "background-color") + " " + value(rect, "fill"));

// A text write drops the sole <style>: its rule leaves the cascade, the attribute does not.
holder.textContent = "";
log("text " + value(box, "background-color") + " " + value(rect, "fill"));

// The sheet's element back in the tree puts its rule back, and the attribute is still there.
holder.appendChild(only);
log("back " + value(box, "background-color") + " " + value(rect, "fill"));
`;

const EXPECTED_LOG = [
  "start rgb(0, 0, 255) rgb(255, 0, 0)",
  "text rgba(0, 0, 0, 0) rgb(255, 0, 0)",
  "back rgb(0, 0, 255) rgb(255, 0, 0)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-style-single-sheet-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
if (got.length === EXPECTED_LOG.length) {
  for (let i = 0; i < got.length; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
} else {
  check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
