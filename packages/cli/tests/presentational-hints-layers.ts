// Presentational hints in the cascade: an <img>'s width/height attributes and an SVG element's
// presentation attributes belong to the author presentational-hint origin, which CSS Cascade 5
// sorts below the author origin (§6.1, §6.5), so a rule in any cascade layer beats them — named,
// anonymous, nested, or one whose selector has no specificity at all. An unlayered rule, a
// style="" declaration and an !important layer rule still beat them too, and an attribute with no
// author rule behind it keeps its value.
//   npm test (node tests/presentational-hints-layers.ts)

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
<html><head><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
img { display: block; height: 10px; }
/* Unlayered: beats the width attribute that every image below carries. */
#plain { width: 100px; }
@layer base { #layered { width: 110px; } }
@layer { #anon { width: 120px; } }
@layer outer { @layer inner { #nested { width: 130px; } } }
/* :where() has zero specificity, so only the layer's position can put it above the hint. */
@layer base { :where(#where) { width: 105px; } }
@layer base { #imp { width: 160px !important; } }
@layer paint { #layered-fill { fill: rgb(0, 0, 255); } }
</style></head><body>
<img id="plain" width="200">
<img id="layered" width="200">
<img id="anon" width="200">
<img id="nested" width="200">
<img id="where" width="200">
<img id="imp" width="200">
<img id="bare" width="140">
<img id="styled" width="200" style="width: 150px">
<svg width="300" height="60">
  <rect id="hinted-fill" width="10" height="10" fill="rgb(255, 0, 0)"/>
  <rect id="layered-fill" width="10" height="10" fill="rgb(255, 0, 0)"/>
</svg>
<script>
const box = (id: string): string => getComputedStyle(document.getElementById(id)!).width;
const paint = (id: string): string => getComputedStyle(document.getElementById(id)!).fill;
console.log("plain width=" + box("plain"));
console.log("layered width=" + box("layered"));
console.log("anon width=" + box("anon"));
console.log("nested width=" + box("nested"));
console.log("where width=" + box("where"));
console.log("imp width=" + box("imp"));
console.log("bare width=" + box("bare"));
console.log("styled width=" + box("styled"));
console.log("hinted-fill fill=" + paint("hinted-fill"));
console.log("layered-fill fill=" + paint("layered-fill"));
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-hint-layers-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "snap.png") } });
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);
const got = new Map<string, string>();
for (const line of run.stdout.split("\n")) {
  const m = /^([\w-]+) (\w+)=(.*)$/.exec(line);
  if (m !== null) got.set(`${m[1]} ${m[2]}`, m[3]);
}

// Chrome's values for the same page.
const want: [string, string][] = [
  ["plain width", "100px"], // an unlayered rule
  ["layered width", "110px"], // a named layer
  ["anon width", "120px"], // an anonymous layer
  ["nested width", "130px"], // a nested layer
  ["where width", "105px"], // a zero-specificity selector in a layer
  ["imp width", "160px"], // an !important declaration in a layer
  ["bare width", "140px"], // the hint itself
  ["styled width", "150px"], // the style attribute
  ["hinted-fill fill", "rgb(255, 0, 0)"], // the SVG presentation attribute itself
  ["layered-fill fill", "rgb(0, 0, 255)"], // a rule in a layer, over an SVG attribute
];
for (const [key, value] of want) {
  const have = got.get(key);
  check(`${key} is ${value}`, have === value, have === undefined ? "missing" : `got ${have}`);
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
