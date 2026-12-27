// SVG text measurements: `getComputedTextLength()` reports the advance width the SVG text draws
// with, and `getNumberOfChars()` counts its characters. The page measures the same string with a 2D
// canvas at the same font: Chrome reports the two equal (208.81 and 208.8 for the 24px string, with
// 15 characters, 0 for an empty <text>, and 417.6 at twice the size), and the native runtime must
// agree on both sides of the comparison.
//   npm test
//   node tests/svg-text-length.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-svg-text-length-"));
const app = join(dir, "app");
mkdirSync(app);

const appSource = `
const text = document.querySelector("text")!;
const big = document.querySelector("#big")!;
const measure = document.createElement("canvas").getContext("2d")!;
measure.font = "24px system-ui, sans-serif";

const length = text.getComputedTextLength();
const width = measure.measureText("Computed length").width;
console.log(\`length \${length.toFixed(2)}\`);
console.log(\`measure \${width.toFixed(2)}\`);
console.log(\`chars \${text.getNumberOfChars()}\`);

const empty = document.createElementNS("http://www.w3.org/2000/svg", "text");
console.log(\`empty \${empty.getComputedTextLength()}\`);

const doubled = big.getComputedTextLength();
console.log(\`doubled \${doubled.toFixed(2)}\`);

// The display rules, the positioned and multiline tspans, and a style change read in the same turn.
const advance = (s: string): number => measure.measureText(s).width;
const b = document.getElementById("b")!;
const c = document.getElementById("c")!;
const d = document.getElementById("d")!;
const e = document.getElementById("e")!;
const f = document.getElementById("f")!;
const g = document.getElementById("g")!;
const h = document.getElementById("h")!;
const hide = document.getElementById("hide")!;
console.log(\`hidden \${b.getComputedTextLength()} \${b.getNumberOfChars()}\`);
const plain = document.getElementById("a")!.getComputedTextLength();
const i = document.getElementById("i")!;
const j = document.getElementById("j")!;
console.log(\`ancestor \${Math.abs(c.getComputedTextLength() - plain) <= 0.5} \${c.getNumberOfChars()}\`);
console.log(\`visible \${Math.abs(j.getComputedTextLength() - plain) <= 0.5} \${j.getNumberOfChars()}\`);
console.log(\`html-hidden \${i.getComputedTextLength()} \${i.getNumberOfChars()}\`);
console.log(\`tspan-hidden \${Math.abs(d.getComputedTextLength() - advance("Hello World")) <= 0.5} \${d.getNumberOfChars()}\`);
const parts = advance("Hello") + advance("World");
console.log(\`sum \${Math.abs(e.getComputedTextLength() - parts) <= 0.5} \${e.getNumberOfChars()} \${Math.abs(f.getComputedTextLength() - parts) <= 0.5} \${f.getNumberOfChars()}\`);
console.log(\`rotate \${Math.abs(g.getComputedTextLength() - advance("Hello")) <= 0.5} \${g.getNumberOfChars()}\`);
console.log(\`dx \${Math.abs(h.getComputedTextLength() - parts) <= 0.5} \${h.getNumberOfChars()}\`);
hide.setAttribute("style", "display: none");
const hiddenChars = d.getNumberOfChars();
hide.setAttribute("style", "");
const shownChars = d.getNumberOfChars();
console.log(\`stale \${hiddenChars} \${shownChars}\`);
`;

writeFileSync(join(app, "app.ts"), appSource);
writeFileSync(join(app, "index.html"), `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="native-window" content="width=400, height=200">
<title>SVG text length</title>
<style>html, body { margin: 0; background: #ffffff; }</style>
</head>
<body>
<svg width="300" height="80" viewBox="0 0 300 80"><text x="10" y="40" style="font: 24px system-ui, sans-serif">Computed length</text></svg>
<svg width="300" height="120" viewBox="0 0 300 120"><text id="big" x="10" y="60" style="font: 48px system-ui, sans-serif">Computed length</text></svg>
<svg width="400" height="400" viewBox="0 0 400 400">
  <text id="a" x="10" y="40" style="font: 24px system-ui, sans-serif">Computed length</text>
  <text id="b" x="10" y="80" style="font: 24px system-ui, sans-serif; display: none">Computed length</text>
  <g style="display: none"><text id="c" x="10" y="120" style="font: 24px system-ui, sans-serif">Computed length</text></g>
  <g style="visibility: hidden"><text id="j" x="10" y="120" style="font: 24px system-ui, sans-serif">Computed length</text></g>
  <text id="d" x="10" y="160" style="font: 24px system-ui, sans-serif">Hello <tspan id="hide" style="display: none">hidden</tspan>World</text>
  <text id="e" x="10" y="200" style="font: 24px system-ui, sans-serif"><tspan x="50">Hello</tspan><tspan x="120">World</tspan></text>
  <text id="f" x="10" y="240" style="font: 24px system-ui, sans-serif"><tspan x="10" y="240">Hello</tspan><tspan x="10" y="280">World</tspan></text>
  <text id="g" x="10" y="320" style="font: 24px system-ui, sans-serif"><tspan rotate="45">Hello</tspan></text>
  <text id="h" x="10" y="360" style="font: 24px system-ui, sans-serif"><tspan dx="20">Hello</tspan><tspan dx="10">World</tspan></text>
</svg>
<div style="display: none"><svg width="300" height="80" viewBox="0 0 300 80"><text id="i" x="10" y="40" style="font: 24px system-ui, sans-serif">Computed length</text></svg></div>
<script src="app.ts"></script>
</body>
</html>
`);

const exe = join(dir, "app-bin");
const build = spawnSync("node", ["compiler/cli.ts", "build", app, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0" } });
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);
const out = run.stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const value = (tag: string): number => Number((out.find((l) => l.startsWith(`${tag} `)) ?? "").split(" ")[1]);
// Chrome, on the same page: length 208.81, measure 208.8, chars 15, empty 0, doubled 417.6.
check("the text length is the advance the same font measures", Math.abs(value("length") - value("measure")) <= 0.5,
  `${out.join(" | ")}`);
check("the text reports its character count", out.includes("chars 15"), `${out.join(" | ")}`);
check("an empty text has no length", out.includes("empty 0"), `${out.join(" | ")}`);
check("twice the font size is twice the length", Math.abs(value("doubled") - 2 * value("length")) <= 1,
  `${out.join(" | ")}`);
// Chrome 158, on the same page: hidden 0 0; ancestor true 15 (a display:none <g> still measures);
// visible true 15 (visibility:hidden still measures); html-hidden 0 0 (a display:none HTML block
// does not); tspan-hidden true 11; sum true 10 true 10; rotate true 5; dx true 10; stale 11 17.
const line = (prefix: string): string => (out.find((l) => l.startsWith(prefix + " ")) ?? "").slice(prefix.length + 1);
check("a display:none text has no length and no characters", line("hidden") === "0 0", `got ${line("hidden")}`);
check("a display:none <g> or a visibility:hidden ancestor still measures", line("ancestor") === "true 15"
  && line("visible") === "true 15", `got ${line("ancestor")} / ${line("visible")}`);
check("a display:none HTML block above the svg hides the text", line("html-hidden") === "0 0", `got ${line("html-hidden")}`);
check("a display:none tspan is left out", line("tspan-hidden") === "true 11", `got ${line("tspan-hidden")}`);
check("positioned and multiline tspans add their advances", line("sum") === "true 10 true 10", `got ${line("sum")}`);
check("a rotated tspan measures its unrotated advance", line("rotate") === "true 5", `got ${line("rotate")}`);
check("a dx shift does not change the length", line("dx") === "true 10", `got ${line("dx")}`);
check("a display change is reflected in the same turn", line("stale") === "11 17", `got ${line("stale")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
