// An inline <svg>'s natural size comes from its width and height attributes when they are absolute
// lengths, parsed as CSS lengths so a unit converts to px and a bare number is user units; a
// percentage, `auto`, an invalid value, a number too large to represent or a missing attribute is
// no natural dimension, so it never resolves against the viewport (SVG 2 §8.12). Its natural ratio
// is width over height when both sizing properties are absolute lengths after the cascade, where
// the attributes are presentation hints a style overrides, else the viewBox's, and that ratio gives
// the dimension an attribute leaves out (CSS Images 3 §5.3.1). A box with a ratio and no natural
// size stretches into the space it has for its max-content size; where that space is indefinite,
// as in a max-content container, the larger of the widths its <length> minima give (a min-height
// through the ratio), zero included, else the initial containing block, takes its place (CSS
// Sizing 3 §5.1). A min/max-height transfers through the ratio
// and limits that stretch: it caps or floors the width the box takes (CSS Sizing 4 §4.4).
//   node tests/svg-intrinsic-size.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=800, height=600"><style>
body { margin: 0; }
div { line-height: 0; }
.fixed { width: 600px; }
.shrink { width: max-content; }
.narrow { width: 300px; }
.tall { width: 400px; height: 400px; }
.mc { width: max-content; }
.mch { height: max-content; }
svg { vertical-align: top; }
</style></head><body>
<div class="fixed"><svg id="mc-none" class="mc"></svg></div>
<div class="fixed"><svg id="mc-h" class="mc" height="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-w" class="mc" width="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-wh" class="mc" width="40" height="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-vb" class="mc" viewBox="0 0 4 1"></svg></div>
<div class="shrink" id="box-vb"><svg id="in-vb" viewBox="0 0 4 1"></svg></div>
<div class="shrink" id="box-h"><svg id="in-h" height="40" viewBox="0 0 4 1"></svg></div>
<div class="shrink" id="box-pct"><svg id="in-pct" width="10%" viewBox="0 0 1 1"></svg></div>
<div class="shrink" id="box-pct100"><svg id="in-pct100" width="100%" height="50"></svg></div>
<div class="tall"><svg id="mch-h" class="mch" height="40" viewBox="0 0 4 1"></svg></div>
<div class="tall"><svg id="mch-wh" class="mch" width="40" height="40" viewBox="0 0 4 1"></svg></div>
<div class="tall"><svg id="mch-vb" class="mch" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-in" class="mc" width="1in" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-inh" class="mc" height="1in" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-pc" class="mc" width="6pc" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-em" class="mc" width="2em" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-junk" class="mc" width="40garbage" height="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-junk-gap" class="mc" width="40 px" height="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-auto" class="mc" width="auto" height="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-zero" class="mc" width="0" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-maxh" class="mc" style="max-height:50px" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="fc-maxh" style="width:fit-content; max-height:50px" viewBox="0 0 4 1"></svg></div>
<div class="narrow"><svg id="mc-minh" class="mc" style="min-height:100px" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-maxh-pct" class="mc" style="max-height:50%" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="css-mc" width="200" height="100" viewBox="0 0 1 1" style="width:max-content; height:50px"></svg></div>
<div class="fixed"><svg id="css-auto" width="200" height="100" viewBox="0 0 1 1" style="height:auto"></svg></div>
<div class="fixed"><svg id="css-pct" width="200" height="100" viewBox="0 0 1 1" style="width:50%; height:auto"></svg></div>
<div class="fixed"><svg id="css-len" width="200" height="100" viewBox="0 0 1 1" style="width:120px; height:auto"></svg></div>
<div class="fixed"><svg id="mc-huge" class="mc" width="1e999" height="40" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-hugeh" class="mc" width="40" height="1e999" viewBox="0 0 4 1"></svg></div>
<div class="fixed"><svg id="mc-huge-vb" class="mc" height="40" viewBox="0 0 1e999 1"></svg></div>
<div class="shrink" id="box-vb-minh"><svg id="in-vb-minh" style="min-height:100px" viewBox="0 0 4 1"></svg></div>
<div class="shrink" id="box-vb-minh0"><svg id="in-vb-minh0" style="min-height:0" viewBox="0 0 4 1"></svg></div>
<div class="shrink" id="box-minw"><svg id="in-minw" style="min-width:40px" viewBox="0 0 100 50"></svg></div>
<div class="shrink" id="box-minw-lt"><svg id="in-minw-lt" style="min-width:40px; min-height:100px" viewBox="0 0 100 50"></svg></div>
<div class="shrink" id="box-minw-gt"><svg id="in-minw-gt" style="min-width:300px; min-height:10px" viewBox="0 0 100 50"></svg></div>
<div class="shrink" id="box-minh2"><svg id="in-minh2" style="min-height:30px" viewBox="0 0 100 50"></svg></div>
<div class="shrink" id="box-minw0"><svg id="in-minw0" style="min-width:0px" viewBox="0 0 100 50"></svg></div>
<div class="shrink" id="box-minh-pct"><svg id="in-minh-pct" style="min-height:10%" viewBox="0 0 100 50"></svg></div>
<div style="float:left"><svg id="fl-vb" viewBox="0 0 4 1"></svg></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
for (const id of ["mc-none","mc-h","mc-w","mc-wh","mc-vb","box-vb","in-vb","box-h","in-h","box-pct","in-pct",
  "box-pct100","in-pct100","mch-h","mch-wh","mch-vb","mc-in","mc-inh","mc-pc","mc-em","mc-junk","mc-junk-gap",
  "mc-auto","mc-zero","mc-maxh","fc-maxh","mc-minh","mc-maxh-pct","css-mc","css-auto","css-pct","css-len","mc-huge",
  "mc-hugeh","mc-huge-vb","box-vb-minh","in-vb-minh","box-vb-minh0","in-vb-minh0",
  "box-minw","in-minw","box-minw-lt","in-minw-lt","box-minw-gt","in-minw-gt","box-minh2","in-minh2","box-minw0","in-minw0",
  "box-minh-pct","in-minh-pct","fl-vb"]) {
  const el = document.getElementById(id)!;
  out.push(id + "=" + el.clientWidth + "x" + el.clientHeight);
}
console.log(out.join(" "));
`;

// What the specs give each box, one per line for a readable diff.
const want = [
  "mc-none=300x150", // no natural size or ratio: the 300 by 150 default
  "mc-h=160x40", // natural height and the viewBox's ratio give the width
  "mc-w=40x10", // natural width and the viewBox's ratio give the height
  // The max-content width overrides the width attribute's hint, so the sizing properties aren't
  // both absolute and the viewBox's ratio gives the width from the 40px height.
  "mc-wh=160x40",
  "mc-vb=600x150", // ratio only: max-content stretches into the 600px block
  // Ratio only in a max-content container: no inline space is definite, so the box takes the
  // initial containing block's 800px width and the ratio gives the height.
  "box-vb=800x200", "in-vb=800x200",
  "box-h=160x40", "in-h=160x40", // contributes its natural width
  "box-pct=300x30", "in-pct=30x30", // a percentage is no natural width: 300px, then 10% of it
  "box-pct100=300x50", "in-pct100=300x50", // 100% doesn't resolve against the 800px viewport
  "mch-h=160x40", // height: max-content is the natural height; the width follows the ratio
  "mch-wh=40x10", // the max-content height leaves the ratio to the viewBox, which sizes it from the width
  "mch-vb=400x100", // ratio only: fills the block, the ratio gives the height
  // A unit converts to CSS px, so `1in` is 96 and not a bare 1 (SVG 1.1 §4.2): the width is the
  // natural width the max-content box takes, and the viewBox's ratio gives the height.
  "mc-in=96x24",
  "mc-inh=384x96", // 1in is a natural height of 96; the viewBox's ratio gives the width
  "mc-pc=96x24", // 6pc is 96px
  "mc-em=32x8", // font-relative units follow the element's 16px font
  // A value the length parser rejects is no declaration, so it leaves the size to the other
  // attribute and the ratio: `40garbage` is not a width of 40, nor is `40 px`.
  "mc-junk=160x40",
  "mc-junk-gap=160x40",
  "mc-auto=160x40", // auto is unresolved, not a natural width of zero
  "mc-zero=0x0", // a zero length is a natural width and ratio of zero, not an absent one
  // A min/max-height transfers to the inline axis through the ratio (CSS Sizing 4 §4.4), so it
  // limits the width the box stretches to: 50px caps it at 200, and a 100px floor lifts it past
  // the 300px block it sits in. A percentage of a height that isn't definite transfers nothing.
  "mc-maxh=200x50",
  "fc-maxh=200x50",
  "mc-minh=400x100",
  "mc-maxh-pct=600x150",
  // The ratio is width over height only when both sizing properties are absolute lengths after
  // the cascade, where the attributes are presentation hints a style overrides; otherwise the
  // viewBox gives it (SVG 2 §8.12). Each of these keeps a 2:1 pair of attributes over a 1:1 viewBox.
  "css-mc=50x50", // max-content width, 50px height: the viewBox's 1:1 gives the width
  "css-auto=200x200", // an auto height takes the viewBox's ratio from the 200px width
  "css-pct=300x300", // a percentage width is no absolute length either
  "css-len=120x120", // an auto height leaves the ratio to the viewBox, even beside a px width
  // A number too large to represent is no natural dimension, nor a ratio: the other attribute and
  // the viewBox size the box.
  "mc-huge=160x40",
  "mc-hugeh=40x10",
  "mc-huge-vb=300x40",
  // A <length> min-height transfers through the ratio and takes the place of the initial
  // containing block: 100px tall at 4:1 is 400 wide. A zero minimum is a <length> too, and
  // contributes a width of zero.
  "box-vb-minh=400x100", "in-vb-minh=400x100",
  "box-vb-minh0=0x0", "in-vb-minh0=0x0",
  // A <length> min-width contributes its own width; with both minima the larger contribution wins.
  "box-minw=40x20", "in-minw=40x20", // min-width alone, 2:1 ratio
  "box-minw-lt=200x100", "in-minw-lt=200x100", // min-height 100px gives 200, more than 40
  "box-minw-gt=300x150", "in-minw-gt=300x150", // min-width 300px beats the 20 a 10px min-height gives
  "box-minh2=60x30", "in-minh2=60x30", // min-height alone, 2:1 ratio
  "box-minw0=0x0", "in-minw0=0x0", // a zero min-width contributes zero
  // A percentage min-height is no <length>, so the initial containing block stands in.
  "box-minh-pct=800x400", "in-minh-pct=800x400",
  "fl-vb=800x200", // a float shrink-wraps the same way, within the 800px it has
];

const dir = mkdtempSync(join(tmpdir(), "native-svg-intrinsic-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.trim().split(" ");
let failed = 0;
for (let i = 0; i < want.length; i++) {
  const ok = got[i] === want[i];
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${want[i]}${ok ? "" : ` — got ${got[i]}`}`);
}
process.exit(failed === 0 && got.length === want.length ? 0 : 1);
