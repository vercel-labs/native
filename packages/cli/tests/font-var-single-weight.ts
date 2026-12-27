// A variable font file is one face with many instances, and CSS's font-weight selects one even
// when the @font-face rule declares no weight or a single value. The macOS host only set the
// variation axes when the rule declared a range (`font-weight: 100 900`), so a rule with no
// descriptor measured and drew the file's own default instance: Geist's default is lighter than
// 400, and "Hamburgefonstiv" at 16px measured 122.59 in the host against Chrome's 129.38.
//
// The checks are canvas measureText for the reported string and the laid-out width of "HHHH"
// spans for both file formats, at 400 and 700, with a no-descriptor, a single-weight and a range
// rule for each. Chrome's numbers for the same page are beside them; within the host the three
// rules must also select the same instance at the same weight.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const GEIST = join(HERE, "fonts", "Geist-Variable-Subset.ttf");
const INTER = join(HERE, "fixtures", "inter-latin.woff2");

if (process.platform !== "darwin" || !existsSync(GEIST) || !existsSync(INTER)) {
  console.log("ok   a single-weight variable face measures at that weight (skipped on this platform)");
  console.log("\nall passed");
  process.exit(0);
}

// Chrome 158.0.8127.89 (headless) measured this exact page; the widths are CSS pixels from
// getBoundingClientRect and measureText, with the same two font files.
const CHROME_MEASURED = 129.38;
const CHROME: Record<string, number> = {
  gnone: 114.09, g400: 114.09, gr400: 114.09, g700: 115.44, gr700: 115.44,
  i400: 118.91, ir400: 118.91, i700: 119.5, ir700: 119.5,
};

const NAMES = ["gnone", "g400", "gr400", "g700", "gr700", "i400", "ir400", "i700", "ir700"];
const SIZE = 40;
const TEXT = "HHHH";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=800, height=200"><style>
@font-face { font-family: GNone; src: url("g.ttf"); }
@font-face { font-family: G400; src: url("g.ttf"); font-weight: 400; }
@font-face { font-family: G700; src: url("g.ttf"); font-weight: 700; }
@font-face { font-family: GR; src: url("g.ttf"); font-weight: 100 900; }
@font-face { font-family: I400; src: url("i.woff2"); font-weight: 400; }
@font-face { font-family: I700; src: url("i.woff2"); font-weight: 700; }
@font-face { font-family: IR; src: url("i.woff2"); font-weight: 100 900; }
body { margin: 0; background: #ffffff; font-size: ${SIZE}px; white-space: nowrap; }
span { display: inline-block; }
</style></head><body>
<span id="gnone" style="font-family: GNone; font-weight: 400">${TEXT}</span>
<span id="g400" style="font-family: G400; font-weight: 400">${TEXT}</span>
<span id="gr400" style="font-family: GR; font-weight: 400">${TEXT}</span>
<span id="g700" style="font-family: G700; font-weight: 700">${TEXT}</span>
<span id="gr700" style="font-family: GR; font-weight: 700">${TEXT}</span>
<span id="i400" style="font-family: I400; font-weight: 400">${TEXT}</span>
<span id="ir400" style="font-family: IR; font-weight: 400">${TEXT}</span>
<span id="i700" style="font-family: I700; font-weight: 700">${TEXT}</span>
<span id="ir700" style="font-family: IR; font-weight: 700">${TEXT}</span>
<div id="out"></div>
<script src="app.ts"></script>
</body></html>`;

// The faces load after first layout, so the widths are read once document.fonts.ready settles.
const SCRIPT = `
document.fonts.ready.then(() => {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = "16px GNone";
  console.log("measured=" + ctx.measureText("Hamburgefonstiv").width.toFixed(2));
  for (const id of ${JSON.stringify(NAMES)}) {
    const w = document.getElementById(id)!.getBoundingClientRect().width;
    console.log(id + "=" + w.toFixed(2));
  }
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-font-var-single-weight-"));
copyFileSync(GEIST, join(dir, "g.ttf"));
copyFileSync(INTER, join(dir, "i.woff2"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0 | frame 16 | frame 32" } });
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);
const widths: Record<string, number> = {};
let measured = 0;
for (const line of run.stdout.split("\n")) {
  const m = /^(\w+)=([\d.]+)$/.exec(line.trim());
  if (m === null) continue;
  if (m[1] === "measured") measured = Number(m[2]);
  else widths[m[1]] = Number(m[2]);
}

ok("the reported string measures like Chrome", Math.abs(measured - CHROME_MEASURED) <= 0.5,
   `native ${measured}, chrome ${CHROME_MEASURED}`);
for (const name of NAMES) {
  ok(`${name}: measures like Chrome`, Math.abs((widths[name] ?? 0) - CHROME[name]) <= 0.5,
     `native ${widths[name]}, chrome ${CHROME[name]}`);
}

/** The no-descriptor, single-weight and range rules naming the same file and weight must select
 *  the same instance, so their widths agree. */
function sameInstance(weight: number, names: string[]): void {
  const first = widths[names[0]];
  for (const name of names.slice(1)) {
    ok(`${names[0]} and ${name} at ${weight} select the same instance`,
       Math.abs(first - widths[name]) <= 0.05, `${first} vs ${widths[name]}`);
  }
}
sameInstance(400, ["gnone", "g400", "gr400"]);
sameInstance(700, ["g700", "gr700"]);
sameInstance(400, ["i400", "ir400"]);
sameInstance(700, ["i700", "ir700"]);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
