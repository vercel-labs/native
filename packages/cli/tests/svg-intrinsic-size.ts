// An inline <svg>'s natural size comes from its width and height attributes when they are absolute
// lengths, parsed as CSS lengths so a unit converts to px and a bare number is user units; a
// percentage, `auto`, an invalid value or a missing attribute is no natural dimension, so it never
// resolves against the viewport (SVG 2 §8.12). Its natural ratio is width over height when both are
// absolute, else the viewBox's, and that ratio gives the dimension an attribute leaves out (CSS
// Images 3 §5.3.1). A box with a ratio and no natural size stretches into the space it has for
// its max-content size and contributes zero to its container's intrinsic width (CSS Sizing 3 §5.1).
// A min/max-height transfers through the ratio and limits that stretch: it caps or floors the
// width the box takes (CSS Sizing 4 §4.4).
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
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
for (const id of ["mc-none","mc-h","mc-w","mc-wh","mc-vb","box-vb","in-vb","box-h","in-h","box-pct","in-pct",
  "box-pct100","in-pct100","mch-h","mch-wh","mch-vb","mc-in","mc-inh","mc-pc","mc-em","mc-junk","mc-junk-gap",
  "mc-auto","mc-zero","mc-maxh","fc-maxh","mc-minh","mc-maxh-pct"]) {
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
  "mc-wh=40x40", // both absolute: the ratio is width over height, not the viewBox's
  "mc-vb=600x150", // ratio only: max-content stretches into the 600px block
  "box-vb=0x0", "in-vb=0x0", // ratio only: contributes zero to a max-content container
  "box-h=160x40", "in-h=160x40", // contributes its natural width
  "box-pct=300x30", "in-pct=30x30", // a percentage is no natural width: 300px, then 10% of it
  "box-pct100=300x50", "in-pct100=300x50", // 100% doesn't resolve against the 800px viewport
  "mch-h=160x40", // height: max-content is the natural height; the width follows the ratio
  "mch-wh=40x40", // the natural height, not the width transferred through the viewBox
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
