// A <style> element that leaves the document takes its rules out of the cascade, and one that
// joins it puts them back — whether the build compiled its rules or a script made the sheet at
// runtime, and whichever way it left: remove(), replaceChildren() or a textContent write.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>style-node-removal</title>
<style>
body { margin: 0; }
#box { width: 100px; height: 50px; color: rgb(10, 20, 30); }
</style>
<style>#kid { color: rgb(0, 128, 0); }</style>
</head><body>
<div id="box"><span id="kid">k</span></div>
<div id="holder"><style id="inner">#kid { background-color: rgb(0, 0, 255); }</style></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const box = document.getElementById("box") as HTMLElement;
const kid = document.getElementById("kid") as HTMLElement;
const holder = document.getElementById("holder") as HTMLElement;
const value = (el: Element, prop: string): string => getComputedStyle(el).getPropertyValue(prop);

// The page ships three compiled sheets; the one in the holder paints the kid's background.
log("start " + value(kid, "color") + " " + value(kid, "background-color"));

// Removing a compiled <style> takes its rules out of the cascade, and appending it back applies
// them again, as a browser's sheet comes and goes with its element.
const inner = document.getElementById("inner") as HTMLStyleElement;
inner.remove();
log("removed " + value(kid, "background-color"));
holder.appendChild(inner);
log("back " + value(kid, "background-color"));

// A text write detaches the children like removeChild does, so the sheet leaves the cascade.
holder.textContent = "";
log("text " + value(kid, "background-color"));

// A runtime sheet dropped by a text write loses its rules too.
const holder2 = document.createElement("div");
document.body.appendChild(holder2);
const runtime = document.createElement("style");
runtime.textContent = "#kid { color: rgb(0, 200, 200); }";
holder2.appendChild(runtime);
log("runtime " + value(kid, "color"));
holder2.textContent = "";
log("runtime gone " + value(kid, "color"));

// The head's second compiled sheet leaves the same way, and its rule stops with it.
const headSheet = document.getElementsByTagName("style")[1] as HTMLStyleElement;
headSheet.remove();
log("head removed " + value(kid, "color"));

// replaceChildren() drops a compiled sheet as well.
const holder3 = document.createElement("div");
document.body.appendChild(holder3);
const third = document.createElement("style");
third.textContent = "#kid { color: rgb(1, 2, 3); }";
holder3.appendChild(third);
log("replace before " + value(kid, "color"));
holder3.replaceChildren();
log("replace after " + value(kid, "color"));
`;

const EXPECTED_LOG = [
  "start rgb(0, 128, 0) rgb(0, 0, 255)",
  "removed rgba(0, 0, 0, 0)",
  "back rgb(0, 0, 255)",
  "text rgba(0, 0, 0, 0)",
  "runtime rgb(0, 200, 200)",
  "runtime gone rgb(0, 128, 0)",
  "head removed rgb(10, 20, 30)",
  "replace before rgb(1, 2, 3)",
  "replace after rgb(10, 20, 30)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-style-node-removal-"));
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
