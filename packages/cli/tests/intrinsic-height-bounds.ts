// An intrinsic min-height or max-height — min-content, max-content, fit-content — names the
// border-box height the box takes around its content, with its padding and border inside that
// size whatever the box sizing is (CSS Box Sizing 3 §3, CSS Sizing 3 §5). So the bound is the
// height itself, not a height with the padding and border added to it again: a content-box box
// 100px wide with 20px padding, a 10px border and 30px of content is 90px tall either way, and
// its intrinsic minimum lifts a shorter height to 90 too.
//   npm test
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=900"><style>
body { margin: 0; font: 10px/20px monospace; }
/* Content box 100px wide, 20px padding and a 10px border on every side: a border-box height is
   the content's height plus 60. */
.t { width: 100px; padding: 20px; border: 10px solid #000; overflow: hidden; }
.c { height: 30px; }
</style></head><body>
<div class="t" id="auto"><div class="c"></div></div>
<div class="t" id="minContent" style="min-height:min-content"><div class="c"></div></div>
<div class="t" id="maxContent" style="max-height:max-content"><div class="c"></div></div>
<div class="t" id="fitContent" style="min-height:fit-content"><div class="c"></div></div>
<div class="t" id="minOverHeight" style="height:10px;min-height:min-content"><div class="c"></div></div>
<div class="t" id="maxUnderHeight" style="height:200px;max-height:max-content"><div class="c"></div></div>
<div class="t" id="minOneLine" style="min-height:min-content"><span style="white-space:nowrap">one two three</span></div>
<div class="t" id="maxOneLine" style="max-height:max-content">aaaaaaaa bbbbbbbb cccccccc dddddddd eeeeeeee ffffffff gggggggg</div>
<div class="t" id="minWidestWord" style="min-height:min-content">aaaaaaaa bbbbbbbb cccccccc dddddddd eeeeeeee ffffffff gggggggg</div>
<div class="t" id="borderBoxMin" style="box-sizing:border-box;min-height:min-content"><div class="c"></div></div>
<div class="t" id="borderBoxMax" style="box-sizing:border-box;height:200px;max-height:max-content"><div class="c"></div></div>
<div class="t" id="emptyHeight" style="height:0"></div>
<div class="t" id="minOverMax" style="min-height:min-content;max-height:60px"><div class="c"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
for (const id of ["auto", "minContent", "maxContent", "fitContent", "minOverHeight", "maxUnderHeight",
                  "minOneLine", "maxOneLine", "minWidestWord", "borderBoxMin", "borderBoxMax",
                  "emptyHeight", "minOverMax"]) {
  const el = document.getElementById(id)!;
  out.push(id + "=" + Math.round(el.getBoundingClientRect().height));
}
console.log(out.join(" "));
`;

const dir = mkdtempSync(join(tmpdir(), "native-intrinsic-height-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

let failed = 0;
function check(name: string, got: string | undefined, want: string): void {
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — got ${got}, want ${want}`}`);
}

const got = new Map(r.stdout.trim().split(" ").map((pair) => pair.split("=") as [string, string]));
const CASES: [string, string, string][] = [
  // The box with no bound of its own: 30px of content plus 60.
  ["auto", "90", "an auto height is its content plus padding and border"],
  // Each keyword names that same 90px border-box height, so neither bound moves the box. The
  // intrinsic bound is the height itself: adding the 60 back would make it 150.
  ["minContent", "90", "min-height:min-content keeps the box at its intrinsic height"],
  ["maxContent", "90", "max-height:max-content keeps the box at its intrinsic height"],
  ["fitContent", "90", "min-height:fit-content keeps the box at its intrinsic height"],
  // The bound still applies to a height the box is given, in the height it is given in.
  ["minOverHeight", "90", "an intrinsic minimum lifts a shorter height"],
  ["maxUnderHeight", "90", "an intrinsic maximum caps a taller height"],
  // At its max-content inline size the text is one 20px line: 80 with the padding and border.
  ["maxOneLine", "80", "max-height:max-content caps a wrapped box at one line"],
  ["minOneLine", "80", "min-height:min-content of text that doesn't wrap is one line"],
  // Its min-content inline size is the widest word, so the seven words take seven lines: 200.
  ["minWidestWord", "200", "min-height:min-content of wrapped text is its widest-word height"],
  // `box-sizing: border-box` settles the same height; the bound is the same border-box height.
  ["borderBoxMin", "90", "a border-box sized box takes the same intrinsic minimum"],
  ["borderBoxMax", "90", "a border-box sized box takes the same intrinsic maximum"],
  // Only the padding and border are left, which the clamp's floor keeps.
  ["emptyHeight", "60", "a zero height keeps the padding and border floor"],
  // A minimum bigger than the maximum wins (CSS Sizing 3 §5.2).
  ["minOverMax", "90", "an intrinsic minimum beats a smaller maximum"],
];
for (const [id, want, name] of CASES) check(name, got.get(id), want);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
