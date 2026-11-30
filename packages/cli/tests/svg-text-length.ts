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

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
