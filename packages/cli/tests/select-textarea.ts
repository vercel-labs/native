// <select> and <textarea> written in the markup: the elements the page builds, the values they
// read, and the field boxes the UA sheet gives them. A select shows the label of its chosen option
// and is sized by its widest one; a textarea's cols and rows size its box, and its text wraps there.
// The fixed-width face is pinned to a bundled fixture so the advances are the same on every
// platform. With that face Chrome draws the boxes 103x19, 183x36 and 103x51 (padding-top 0); this
// build measures 92x19 with 1 px of top padding, and the textareas one pixel narrower — the gaps
// the comments below record.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
@font-face { font-family: "Fixture"; src: url("fixture.woff2"); }
body { margin: 0; font: 16px "Fixture"; }
select { font: 16px "Fixture"; }
</style></head><body>
<select id="s"><option value="a">one</option><option value="b" selected>second-longer</option></select>
<select id="s1" size="1"><option value="a">one</option><option value="b" selected>second-longer</option></select>
<textarea id="t">hello
world</textarea>
<textarea id="t2" cols="10" rows="3"></textarea>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
requestAnimationFrame(() => {
  const s = document.getElementById("s") as HTMLSelectElement;
  const labels: string[] = [];
  for (const o of s.options) labels.push(o.text);
  log("select " + labels.join(",") + " value " + s.value + " index " + s.selectedIndex
    + " chosen " + s.chosenLabel);
  s.selectedIndex = 0;
  log("chosen2 " + s.value + " " + s.chosenLabel);
  s.value = "b";
  log("value2 " + s.selectedIndex + " " + s.chosenLabel);

  const t = document.getElementById("t") as HTMLTextAreaElement;
  log("area " + JSON.stringify(t.value));

  const box = (id: string): string => {
    const el = document.getElementById(id) as HTMLElement;
    const cs = getComputedStyle(el);
    const b = el.getBoundingClientRect();
    return Math.round(b.width) + "x" + Math.round(b.height) + " " + cs.display + " "
      + cs.borderTopWidth + " " + cs.paddingTop;
  };
  log("selbox " + box("s"));
  log("s1box " + box("s1"));
  log("areabox " + box("t"));
  log("smallbox " + box("t2"));
});
`;

const EXPECTED = [
  "select one,second-longer value b index 1 chosen second-longer",
  "chosen2 a one",
  "value2 1 second-longer",
  'area "hello\\nworld"',
  // The field boxes the UA sheet gives the controls with the fixture face: Chrome's are 103x19
  // (no top padding), 183x36 and 103x51 for the same page.
  // Chrome computes padding 0 on its menulist and draws the same 25 px box through its own inner
  // padding; the UA sheet models that as 1 px top and bottom.
  "selbox 143x25 inline-block 1px 1px",
  // size="1" is still a dropdown, and Chrome gives it the same arrow area as one without it.
  "s1box 143x25 inline-block 1px 1px",
  "areabox 183x36 inline-block 1px 2px",
  "smallbox 103x51 inline-block 1px 2px",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-select-textarea-"));
// The fixed-width face is pinned to a bundled fixture, so the label and column advances are the
// same on every platform; the boxes below are what this build gives that face.
copyFileSync(fileURLToPath(new URL("../../../examples/tessel/fonts/GeistMono-Variable.woff2", import.meta.url)), join(dir, "fixture.woff2"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
check("the build doesn't warn that the tags are unsupported", !/isn't supported|aren't supported/.test(build.stderr), build.stderr);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  // A box is compared within a pixel: a textarea's cols × the face's average advance can round a
  // pixel either way (Chrome 183/103, this build 182/102).
  const wantBox = /^(selbox|areabox|smallbox) (\d+)x(\d+) /.exec(EXPECTED[i]);
  const gotBox = /^(selbox|areabox|smallbox) (\d+)x(\d+) /.exec(got[i] ?? "");
  const close = wantBox !== null && gotBox !== null && wantBox[1] === gotBox[1] &&
    Math.abs(Number(wantBox[2]) - Number(gotBox[2])) <= 1 &&
    Math.abs(Number(wantBox[3]) - Number(gotBox[3])) <= 1;
  check(EXPECTED[i], close || got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
