// The shorthands the runtime's registry used to leave out (columns, column-rule, border-image
// and mask) read back and serialize from their longhands, and a CSS-wide keyword written over a
// shorthand that packs part of its value into one numeric slot (font-synthesis, border-spacing,
// aspect-ratio) replaces that declaration instead of leaving it in the block.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>cssom-omitted-shorthands</title></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const el = (): any => {
  const d = document.createElement("div");
  document.body.appendChild(d);
  return d.style;
};

// columns: the width then the count, the auto parts left out, and the height after a slash.
const a = el();
a.columns = "2 100px";
log("a " + JSON.stringify(a.columns) + " " + JSON.stringify(a.cssText) + " " +
  a.columnWidth + " " + a.columnCount);
const b = el();
b.columns = "auto";
log("b " + JSON.stringify(b.columns) + " " + JSON.stringify(b.cssText));
const c = el();
c.columns = "2 100px / 20px";
log("c " + JSON.stringify(c.columns) + " " + JSON.stringify(c.cssText));
const d = el();
d.columnWidth = "100px";
d.columnCount = "2";
d.columnHeight = "auto";
d.columnWrap = "auto";
log("d " + JSON.stringify(d.columns) + " " + JSON.stringify(d.cssText));

// column-rule: width, style and colour in Chrome's order.
const e = el();
e.columnRule = "1px solid rgb(0, 0, 0)";
log("e " + JSON.stringify(e.columnRule) + " " + JSON.stringify(e.cssText));

// border-image: the source, slice, width, outset and repeat as Chrome serializes them.
const f = el();
f.borderImage = "url(pic.png) 30";
log("f " + JSON.stringify(f.borderImage) + " " + JSON.stringify(f.cssText));
const g = el();
g.borderImage = "url(pic.png)";
log("g " + JSON.stringify(g.borderImage));

// mask: the image, position/size and repeat, with the initial parts left out.
const h = el();
h.mask = "url(pic.png)";
log("h " + JSON.stringify(h.mask) + " " + JSON.stringify(h.cssText));
const i = el();
i.mask = "url(pic.png) center / cover no-repeat";
log("i " + JSON.stringify(i.mask));

// A shorthand that packs part of its value into one numeric slot keeps only the keyword.
const j = el();
j.fontSynthesis = "weight style";
log("j " + JSON.stringify(j.cssText));
j.fontSynthesis = "initial";
log("j initial " + JSON.stringify(j.cssText) + " " + JSON.stringify(j.getPropertyValue("font-synthesis")));
const k = el();
k.borderSpacing = "1px 2px";
k.borderSpacing = "initial";
log("k " + JSON.stringify(k.cssText));
const l = el();
l.aspectRatio = "1 / 2";
l.aspectRatio = "initial";
log("l " + JSON.stringify(l.cssText));

// Removing a shorthand removes every longhand it set.
const m = el();
m.columns = "2 100px";
m.removeProperty("columns");
log("m " + JSON.stringify(m.cssText) + " " + JSON.stringify(m.columns));

// A column-wrap written after columns stays its own declaration: the shorthand resets the
// longhand, but its value has no place in the shorthand's serialization.
const n = el();
n.columns = "100px 2 / 20px";
n.columnWrap = "wrap";
log("n " + JSON.stringify(n.columns) + " " + JSON.stringify(n.columnWrap) + " " +
  JSON.stringify(n.cssText));

// border-image keeps the units its widths and outsets were written with.
const o = el();
o.borderImage = "url(pic.png) 25% / 1em / 2em repeat";
log("o " + JSON.stringify(o.borderImage) + " " + JSON.stringify(o.cssText));

// An incomplete border-image, and one whose width is still a pending var(), have no shorthand
// value; their longhands serialize on their own instead of inventing defaults.
const p = el();
p.borderImageSource = "url(only.png)";
log("p " + JSON.stringify(p.borderImage) + " " + JSON.stringify(p.cssText));
const q = el();
q.borderImage = "url(pic.png) 25% / 1em / 2em repeat";
q.borderImageWidth = "var(--w)";
log("q " + JSON.stringify(q.borderImage) + " " + JSON.stringify(q.cssText));

// A mask-position list longer than the image list leaves the extra layers without the URL, and a
// center written in the shorthand is kept while the implied one is left out.
const r = el();
r.mask = "url(x.png)";
r.maskPosition = "10% 20%, 30% 40%";
log("r " + JSON.stringify(r.mask) + " " + JSON.stringify(r.cssText));
const s = el();
s.mask = "url(x.png) center";
log("s " + JSON.stringify(s.mask));

// Mixed priorities and pending substitutions keep the longhands apart, spelled from their rows.
const t = el();
t.borderImage = "url(pic.png) 30 / 1em / 2em repeat";
t.setProperty("border-image-slice", "20%", "important");
log("t " + JSON.stringify(t.borderImage) + " " + JSON.stringify(t.cssText));
const u = el();
u.mask = "url(pic.png) center / cover no-repeat";
u.setProperty("mask-repeat", "space", "important");
log("u " + JSON.stringify(u.mask) + " " + JSON.stringify(u.cssText));
const v = el();
v.columnRule = "1px solid rgb(0, 0, 0)";
v.columnRuleColor = "var(--x)";
log("v " + JSON.stringify(v.columnRule) + " " + JSON.stringify(v.cssText));
// A parsed 3px column-rule width keeps its text inline, while the initial medium is left out.
const w = el();
w.columnRule = "3px solid rgb(1, 2, 3)";
log("w " + JSON.stringify(w.columnRule) + " " + JSON.stringify(w.cssText));

// A border-image with every longhand but the source set has no shorthand value: none stands for
// an absent source only when a declaration wrote it.
const x = el();
x.borderImageSlice = "30%";
x.borderImageWidth = "1em";
x.borderImageOutset = "2em";
x.borderImageRepeat = "repeat";
log("x " + JSON.stringify(x.borderImage) + " " + JSON.stringify(x.cssText));

// A mask size keeps the unit it was written with, and a repeat list shorter than the image list
// writes only its own entries.
const y = el();
y.mask = "url(y.png) center / 1em 2em";
log("y " + JSON.stringify(y.mask) + " " + JSON.stringify(y.maskSize) + " " + JSON.stringify(y.cssText));
const z = el();
z.mask = "url(x.png), url(y.png)";
z.maskRepeat = "no-repeat";
log("z " + JSON.stringify(z.mask) + " " + JSON.stringify(z.cssText));

// A column-wrap written before the other longhands keeps its own declaration too.
const aa = el();
aa.columnWrap = "wrap";
aa.columnWidth = "100px";
aa.columnCount = "2";
aa.columnHeight = "20px";
log("aa " + JSON.stringify(aa.columns) + " " + JSON.stringify(aa.columnWrap) + " " +
  JSON.stringify(aa.cssText));

// A column-wrap between the other longhands breaks the run, so the shorthand can't span it.
const ab = el();
ab.columnWidth = "100px";
ab.columnWrap = "wrap";
ab.columnCount = "2";
ab.columnHeight = "20px";
log("ab " + JSON.stringify(ab.columns) + " " + JSON.stringify(ab.cssText));

// The serialization reads back to the same block: a shorthand written after an earlier
// non-auto column-wrap would reset that longhand to auto, so the longhands stay apart.
const ac = el();
ac.cssText = aa.cssText;
log("aa round-trip " + JSON.stringify(ac.cssText) + " " + JSON.stringify(ac.columnWrap));
const ad = el();
ad.cssText = n.cssText;
log("n round-trip " + JSON.stringify(ad.cssText) + " " + JSON.stringify(ad.columnWrap));

// An all: inherit before the multicol longhands leaves column-wrap inherited; a columns
// shorthand would reset it to auto when the block is parsed back, so the longhands stay apart.
const ae = el();
ae.cssText = "all: inherit; column-width: 100px; column-count: 2; column-height: 20px";
log("all-spelled " + JSON.stringify(ae.cssText));

// An important all: inherit wins the cascade over the normal column-wrap written after it, so an
// important columns shorthand would reset the inherited value when the block is parsed back; the
// longhands stay apart even though the declaration nearest the run is the normal auto one.
const af = el();
af.cssText = "all: inherit !important; column-wrap: auto; column-width: 100px !important; " +
  "column-count: 2 !important; column-height: 20px !important";
log("all-important " + JSON.stringify(af.cssText));
const ag = el();
ag.cssText = af.cssText;
log("all-important round-trip " + JSON.stringify(ag.cssText));

// column-rule width: an omitted width and the initial medium keyword are left out, thin and
// thick keep their keyword, and an explicit length keeps its own text.
const crA = el();
crA.columnRule = "solid rgb(1, 2, 3)";
log("crA " + JSON.stringify(crA.columnRule) + " " + JSON.stringify(crA.cssText));
const crB = el();
crB.columnRule = "medium solid rgb(1, 2, 3)";
log("crB " + JSON.stringify(crB.columnRule) + " " + JSON.stringify(crB.cssText));
const crC = el();
crC.columnRule = "thin solid rgb(1, 2, 3)";
log("crC " + JSON.stringify(crC.columnRule) + " " + JSON.stringify(crC.cssText));
const crD = el();
crD.columnRule = "thick solid rgb(1, 2, 3)";
log("crD " + JSON.stringify(crD.columnRule) + " " + JSON.stringify(crD.cssText));
const crE = el();
crE.columnRuleWidth = "medium";
log("crE " + JSON.stringify(crE.columnRuleWidth) + " " + JSON.stringify(crE.cssText));
const crF = el();
crF.columnRuleWidth = "thin";
log("crF " + JSON.stringify(crF.columnRuleWidth) + " " + JSON.stringify(crF.cssText));
const crG = el();
crG.columnRule = "none";
log("crG " + JSON.stringify(crG.columnRule) + " " + JSON.stringify(crG.cssText));
`;

const EXPECTED_LOG = [
  'a "100px 2" "columns: 100px 2;" 100px 2',
  'b "auto" "columns: auto;"',
  'c "100px 2 / 20px" "columns: 100px 2 / 20px;"',
  'd "100px 2" "columns: 100px 2;"',
  'e "1px solid rgb(0, 0, 0)" "column-rule: 1px solid rgb(0, 0, 0);"',
  'f "url(\\"pic.png\\") 30 / 1 / 0 stretch" "border-image: url(\\"pic.png\\") 30 / 1 / 0 stretch;"',
  'g "url(\\"pic.png\\")"',
  'h "url(\\"pic.png\\")" "mask: url(\\"pic.png\\");"',
  'i "url(\\"pic.png\\") center center / cover no-repeat"',
  'j "font-synthesis: weight style;"',
  'j initial "font-synthesis: initial;" "initial"',
  'k "border-spacing: initial;"',
  'l "aspect-ratio: initial;"',
  'm "" ""',
  'n "100px 2 / 20px" "wrap" "columns: 100px 2 / 20px; column-wrap: wrap;"',
  'o "url(\\"pic.png\\") 25% / 1em / 2em repeat" "border-image: url(\\"pic.png\\") 25% / 1em / 2em repeat;"',
  'p "" "border-image-source: url(\\"only.png\\");"',
  'q "" "border-image-source: url(\\"pic.png\\"); border-image-slice: 25%; ' +
    'border-image-outset: 2em; border-image-repeat: repeat; border-image-width: var(--w);"',
  'r "url(\\"x.png\\") 10% 20%, 30% 40%" "mask: url(\\"x.png\\") 10% 20%, 30% 40%;"',
  's "url(\\"x.png\\") center center"',
  't "" "border-image-source: url(\\"pic.png\\"); border-image-slice: 20% !important; ' +
    'border-image-width: 1em; border-image-outset: 2em; border-image-repeat: repeat;"',
  'u "" "mask-image: url(\\"pic.png\\"); mask-repeat: space !important; ' +
    'mask-position: center center; mask-size: cover; mask-origin: border-box; mask-clip: border-box;"',
  'v "" "column-rule-width: 1px; column-rule-style: solid; column-rule-color: var(--x);"',
  'w "3px solid rgb(1, 2, 3)" "column-rule: 3px solid rgb(1, 2, 3);"',
  'x "" "border-image-slice: 30%; border-image-width: 1em; border-image-outset: 2em; ' +
    'border-image-repeat: repeat;"',
  'y "url(\\"y.png\\") center center / 1em 2em" "1em 2em" ' +
    '"mask: url(\\"y.png\\") center center / 1em 2em;"',
  'z "" "mask-image: url(\\"x.png\\"), url(\\"y.png\\"); mask-repeat: no-repeat; mask-position: center center, center center; mask-size: auto, auto; mask-origin: border-box, border-box; mask-clip: border-box, border-box;"',
  'aa "100px 2 / 20px" "wrap" "column-wrap: wrap; column-width: 100px; column-count: 2; ' +
    'column-height: 20px;"',
  'ab "100px 2 / 20px" "column-width: 100px; column-wrap: wrap; column-count: 2; ' +
    'column-height: 20px;"',
  'aa round-trip "column-wrap: wrap; column-width: 100px; column-count: 2; ' +
    'column-height: 20px;" "wrap"',
  'n round-trip "columns: 100px 2 / 20px; column-wrap: wrap;" "wrap"',
  'all-spelled "all: inherit; column-width: 100px; column-count: 2; column-height: 20px;"',
  'all-important "all: inherit !important; column-width: 100px !important; ' +
    'column-count: 2 !important; column-height: 20px !important;"',
  'all-important round-trip "all: inherit !important; column-width: 100px !important; ' +
    'column-count: 2 !important; column-height: 20px !important;"',
  'crA "solid rgb(1, 2, 3)" "column-rule: solid rgb(1, 2, 3);"',
  'crB "solid rgb(1, 2, 3)" "column-rule: solid rgb(1, 2, 3);"',
  'crC "thin solid rgb(1, 2, 3)" "column-rule: thin solid rgb(1, 2, 3);"',
  'crD "thick solid rgb(1, 2, 3)" "column-rule: thick solid rgb(1, 2, 3);"',
  'crE "medium" "column-rule-width: medium;"',
  'crF "thin" "column-rule-width: thin;"',
  'crG "medium" "column-rule: medium;"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cssom-omitted-"));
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
