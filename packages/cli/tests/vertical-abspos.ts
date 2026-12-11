// Absolutely positioned boxes in vertical writing mode: the containing block's axes decide how the
// physical offsets and the content's sizes are read (CSS Writing Modes 3 §7.1). Its inline axis
// runs down the page, so `top`/`bottom`/`height` take part in the CSS2.1 10.3.7 equation and the
// block axis, across the page, uses `left`/`right`/`width` as 10.6.4 does — with the block-start
// side at the right for the right-to-left modes. Over-constrained axes keep the start inset and,
// on the inline axis, follow `direction`; an auto pair takes the static position, and a negative
// share of two `auto` margins falls on the inline-end side (CSS2.1 10.3.7). A block-level box that
// takes the static position starts at the content edge past the start-side padding, and `%` padding
// measures the containing block's inline size (CSS Writing Modes 3 §§7.2-7.3) while `%` min/max
// width measures its block axis. A definite height transfers through a preferred ratio with that
// inline padding basis, and a stretch width fills the block axis net of margins measured on it.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { encodePng } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// Every case's containing block is a positioned 200x200 box at the viewport's top left. The page's
// own writing mode is vertical-rl, so the initial containing block takes those axes too.
const PAGE = `<!doctype html>
<html style="writing-mode: vertical-rl"><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
html, body { margin: 0; }
.cb { position: absolute; left: 0; top: 0; width: 200px; height: 200px; }
.vrl { writing-mode: vertical-rl; }
.vlr { writing-mode: vertical-lr; }
.srl { writing-mode: sideways-rl; }
.sll { writing-mode: sideways-lr; }
.htb { writing-mode: horizontal-tb; }
.rtl { direction: rtl; }
.abs { position: absolute; }
</style></head><body>

<!-- a vertical containing block: its inline axis runs down the page, its block axis across it -->
<div class="cb vrl" id="cbVrl">
  <div class="abs" id="vrlAuto" style="width:40px; height:60px"></div>
  <div class="abs" id="vrlBlockOver" style="left:10px; right:10px; width:40px; height:20px; top:10px"></div>
  <div class="abs" id="vrlInlineOver" style="top:10px; bottom:20px; height:40px; width:20px; left:10px"></div>
  <div class="abs" id="vrlBlockAutoMargins" style="left:0; right:0; width:40px; height:20px; top:0; margin-left:auto; margin-right:auto"></div>
  <div class="abs" id="vrlInlineAutoMargins" style="top:0; bottom:0; height:40px; width:20px; left:0; margin-top:auto; margin-bottom:auto"></div>
  <div class="abs htb" id="vrlOrthogonal" style="left:10px; right:10px; height:20px; top:0"></div>
  <!-- the box leaves less room than it takes: the inline-start margin stays zero -->
  <div class="abs" id="vrlInlineOverAutoMargins" style="top:10px; bottom:20px; height:200px; width:20px; left:0; margin-top:auto; margin-bottom:auto"></div>
</div>

<!-- the same, with a right-to-left inline direction: it runs up from the bottom -->
<div class="cb vrl rtl" id="cbVrlRtl">
  <div class="abs" id="vrlAutoRtl" style="width:40px; height:60px"></div>
  <div class="abs" id="vrlInlineOverRtl" style="top:10px; bottom:20px; height:40px; width:20px; left:10px"></div>
  <!-- a negative share of the inline axis falls on the bottom margin, the start one there -->
  <div class="abs" id="vrlInlineOverAutoMarginsRtl" style="top:10px; bottom:20px; height:200px; width:20px; left:0; margin-top:auto; margin-bottom:auto"></div>
</div>

<!-- the static position of a block-level box follows the content edge past the start padding -->
<div class="cb vrl rtl" id="cbVrlPadRtl" style="padding-top:7px; padding-bottom:30px; border-top:3px solid black">
  <div class="abs" id="vrlPadRtlAuto" style="width:20px; height:60px"></div>
</div>

<div class="cb vlr" id="cbVlr">
  <div class="abs" id="vlrAuto" style="width:40px; height:60px"></div>
  <div class="abs" id="vlrBlockOver" style="left:10px; right:10px; width:40px; height:20px; top:10px"></div>
</div>

<div class="cb srl" id="cbSrl">
  <div class="abs" id="srlAuto" style="width:40px; height:60px"></div>
</div>

<!-- sideways-lr runs its inline axis from the bottom up, so its inline start is the bottom edge -->
<div class="cb sll" id="cbSll">
  <div class="abs" id="sllInlineOver" style="top:10px; bottom:20px; height:40px; width:20px; left:0"></div>
</div>

<!-- and a right-to-left direction turns that axis back around, to the top -->
<div class="cb sll rtl" id="cbSllRtl">
  <div class="abs" id="sllInlineOverRtl" style="top:10px; bottom:20px; height:40px; width:20px; left:0"></div>
</div>

<!-- a percentage padding on the containing block measures its own containing block's inline size:
     in a horizontal 400px parent padding-bottom: 10% is 40px, so the line starts at the content
     edge past it rather than 24px in, the 10% of the 240px padding box re-resolving it here would
     give -->
<div id="padPctWrap" style="writing-mode:horizontal-tb; width:400px">
  <div id="cbVrlPadPctRtl" style="writing-mode:vertical-rl; direction:rtl; position:relative; width:200px; height:200px; padding-bottom:10%">
    <div class="abs" id="vrlPadPctRtlAuto" style="width:40px; height:60px"></div>
  </div>
</div>

<!-- a horizontal box in a turned frame measures percentage min/max width against the containing
     block's block axis but percentage padding against its inline one: 50% width and 40% max-width
     of 100px, with 10% padding of 200px, clamp to 40px of content and 20px of padding -->
<div class="cb vrl" id="cbVrlClampPct" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoClampPct" style="width:50%; max-width:40%; padding-left:10%; height:20px; left:0; top:0"></div>
</div>

<!-- a mixed keyword and percentage clamp: min-content keeps its padding on the inline axis while
     the percentage width limits keep the block axis, so 40% of the 100px width plus 10% of the
     200px inline size is the 60px border box, not the 50px a width-basis padding would give -->
<div class="cb vrl" id="cbVrlClampKeyword" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoClampKeyword" style="min-width:min-content; width:50%; max-width:40%; padding-left:10%; height:20px; left:0; top:0"></div>
</div>

<!-- the intrinsic min-content limit is measured from the content alone: a percentage max-width that is
     compared with it must not also cap it. The 60px child plus 10% of the 200px inline size of
     padding is a 60px content box and an 80px border box, and the smaller max-width gives way -->
<div class="cb vrl" id="cbVrlLimitOrder" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoLimitOrder" style="width:50%; max-width:40%; min-width:min-content; padding-left:10%; height:20px; left:0; top:0">
    <div style="width:60px; height:10px"></div>
  </div>
</div>

<!-- the same the other way round, on a border box: the 10px child and its 20px of padding make a
     30px min-content max-width, which the 40% (40px) min-width then lifts -->
<div class="cb vrl" id="cbVrlLimitReverse" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoLimitReverse" style="box-sizing:border-box; width:80%; min-width:40%; max-width:min-content; padding-left:10%; height:20px; left:0; top:0">
    <div style="width:10px; height:10px"></div>
  </div>
</div>

<!-- fit-content measures its padding on the inline axis too: the 60px child and 20px of padding
     fit inside the 100px block axis, and the min-content max-width keeps the 80px border box -->
<div class="cb vrl" id="cbVrlFit" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoFitContent" style="box-sizing:border-box; width:fit-content; max-width:min-content; padding-left:10%; height:20px; left:0; top:0">
    <div style="width:60px; height:10px"></div>
  </div>
</div>

<!-- fit-content leaves room for the % margins the box is placed by, which measure the containing
     block's inline size: 10% of the 200px height on each side, so the content fits the 60px the
     100px block axis leaves rather than the 80px a 10% of that axis would leave -->
<div class="cb vrl" id="cbVrlFitMargins" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoFitMargins" style="width:fit-content; margin-left:10%; margin-right:10%; height:20px; left:0; top:0">
    <span style="display:inline-block; width:60px; height:10px"></span> <span style="display:inline-block; width:60px; height:10px"></span>
  </div>
</div>

<!-- a replaced box in a turned frame states its % width across the page: 50% of the 100px block
     axis is a 50px image, and its own 2:1 ratio makes it 25px tall -->
<div class="cb vrl" id="cbVrlReplaced" style="width:100px; height:200px">
  <img class="abs htb" id="vrlOrthoReplacedPct" src="dot.png" style="width:50%; left:0; top:0">
</div>

<!-- the same basis for its % max-width, which its aspect-ratio then squares: 40% of the 100px
     block axis caps the 160px image at 40px, and the ratio makes it 40px tall -->
<div class="cb vrl" id="cbVrlReplacedRatio" style="width:100px; height:200px">
  <img class="abs htb" id="vrlOrthoReplacedRatio" src="dot.png" style="aspect-ratio:1/1; max-width:40%; left:0; top:0">
</div>

<!-- a square containing block makes both bases the same size, and the box is still orthogonal:
     90% of the 200px block axis is 180px, 50% of the 200px height is 100px, and the max-content
     limit the 100px height names through the 2:1 ratio, 200px, leaves the 180px width alone -->
<div class="cb vrl" id="cbVrlReplacedSquare" style="width:200px; height:200px">
  <img class="abs htb" id="vrlOrthoReplacedSquare" src="dot.png" style="width:90%; height:50%; max-width:max-content; left:0; top:0">
</div>

<!-- a horizontal box in a turned frame measures percentage padding against the containing block's inline size -->
<div class="cb vrl" id="cbVrlPct" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoPctPad" style="width:20px; height:20px; padding-left:10%; left:0; top:0"></div>
</div>

<!-- an auto width shrinks to fit its content on the same padding basis: the 60px child plus 10% of
     the 200px inline size is an 80px border box, not the 70px a 10% of the 100px block axis gives -->
<div class="cb vrl" id="cbVrlAutoFit" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoAutoFit" style="height:20px; padding-left:10%; left:0; top:0">
    <div style="width:60px; height:10px"></div>
  </div>
</div>

<!-- a definite height transfers through the ratio with its padding on the inline basis: 30px of
     content doubled is 60px, and 10% of the 200px inline size adds 20px to that, an 80px border
     box, the same size padding-left:20px gives it -->
<div class="cb vrl" id="cbVrlRatioPad" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoRatioPct" style="height:30px; aspect-ratio:2/1; padding-left:10%; left:0; top:0"></div>
  <div class="abs htb" id="vrlOrthoRatioPx" style="height:30px; aspect-ratio:2/1; padding-left:20px; left:0; top:0"></div>
</div>

<!-- a stretch width fills the block axis net of its % margins, which measure the inline size:
     10% of the 200px inline size leaves an 80px border box, the size margin-left:20px gives it -->
<div class="cb vrl" id="cbVrlStretch" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoStretchPct" style="width:stretch; margin-left:10%; height:20px; left:0; top:0"></div>
  <div class="abs htb" id="vrlOrthoStretchPx" style="width:stretch; margin-left:20px; height:20px; left:0; top:0"></div>
</div>

<!-- the same basis inside a stretch clamp: a 100% width is held to the 80px the fill leaves, less
     the margin that measures the 200px inline size rather than the 100px block axis -->
<div class="cb vrl" id="cbVrlMaxStretch" style="width:100px; height:200px">
  <div class="abs htb" id="vrlOrthoMaxStretchPct" style="width:100%; max-width:stretch; margin-left:10%; height:20px; left:0; top:0"></div>
  <div class="abs htb" id="vrlOrthoMaxStretchPx" style="width:100%; max-width:stretch; margin-left:20px; height:20px; left:0; top:0"></div>
</div>


<!-- width:stretch fills the inset-modified block axis: a border-box box fills it whole, the
     insets shrink the fill, and margins still measure the inline size down the page -->
<div class="cb vrl" id="cbVrlStretchInsets" style="width:100px; height:200px">
  <div class="abs htb" id="vrlStretchBorder" style="box-sizing:border-box; width:stretch; padding-left:10%; height:20px; left:0; top:0"></div>
  <div class="abs htb" id="vrlStretchContentPad" style="width:stretch; padding-left:10%; margin-left:10%; height:20px; left:0; top:0"></div>
  <div class="abs htb" id="vrlStretchInsets" style="width:stretch; left:10px; right:10px; height:20px; top:0"></div>
  <div class="abs htb" id="vrlStretchBorderInsets" style="box-sizing:border-box; width:stretch; padding-left:10%; left:10px; right:10px; height:20px; top:0"></div>
  <div class="abs htb" id="vrlStretchPctInsets" style="box-sizing:border-box; width:stretch; margin-left:10%; left:10px; right:10px; height:20px; top:0"></div>
  <!-- a vertical box's own stretch width fills the same axis, and its stretch height the inline one,
       which takes the room the top and bottom insets leave in either box -->
  <div class="abs" id="vrlStretchWidthV" style="width:stretch; left:10px; right:10px; height:20px; top:0"></div>
  <div class="abs" id="vrlStretchHeightV" style="height:stretch; top:10px; bottom:10px; width:20px; left:0"></div>
  <div class="abs htb" id="vrlStretchHeightHtb" style="height:stretch; top:10px; bottom:10px; width:20px; left:0"></div>
  <!-- crossed insets floor the inset-modified size at zero before a negative margin widens it -->
  <div class="abs" id="vrlStretchWidthCrossed" style="width:stretch; left:60px; right:50px; margin-left:-20px; height:20px; top:0"></div>
  <div class="abs" id="vrlStretchHeightCrossed" style="height:stretch; top:110px; bottom:100px; margin-bottom:-20px; width:20px; left:0"></div>
</div>

<!-- an auto inline start takes the content edge past the start padding, which a right-to-left line
     reaches past the bottom one: the fill stops there, at 200 - 30, rather than at the padding
     box's bottom edge, which would leave a 200px box starting 30px above it -->
<div class="cb vrl rtl" id="cbVrlStretchPadRtl" style="height:170px; padding-bottom:30px">
  <div class="abs" id="vrlStretchStaticRtl" style="height:stretch; width:20px; left:0"></div>
</div>

<!-- a horizontal containing block keeps the page's own axes for a vertical box inside it -->
<div class="cb htb" id="cbHtb">
  <div class="abs vrl" id="htbVertical" style="width:40px; height:60px; left:10px; top:20px"></div>
</div>

<!-- a fixed box whose containing block is the initial one: the viewport keeps the page's axes -->
<div id="fx" style="position:fixed; left:20px; top:30px; width:40px; height:50px"></div>
<div id="fy" style="position:fixed; right:20px; bottom:30px; width:40px; height:50px"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const r = (id: string): string => {
  const b = document.getElementById(id)!.getBoundingClientRect();
  return [b.left, b.top, b.width, b.height].map((v) => Math.round(v)).join(",");
};
for (const id of ["vrlAuto", "vrlAutoRtl", "vrlBlockOver", "vrlInlineOver", "vrlInlineOverRtl",
  "vrlBlockAutoMargins", "vrlInlineAutoMargins", "vrlInlineOverAutoMargins", "vrlInlineOverAutoMarginsRtl",
  "vrlPadRtlAuto", "vrlPadPctRtlAuto", "vrlOrthogonal", "vlrAuto", "vlrBlockOver", "srlAuto",
  "sllInlineOver", "sllInlineOverRtl", "vrlOrthoClampPct", "vrlOrthoClampKeyword", "vrlOrthoPctPad",
  "vrlOrthoLimitOrder", "vrlOrthoLimitReverse", "vrlOrthoFitContent", "vrlOrthoFitMargins",
  "vrlOrthoReplacedPct", "vrlOrthoReplacedRatio", "vrlOrthoReplacedSquare", "vrlOrthoAutoFit",
  "vrlOrthoRatioPct", "vrlOrthoRatioPx", "vrlOrthoStretchPct", "vrlOrthoStretchPx",
  "vrlOrthoMaxStretchPct", "vrlOrthoMaxStretchPx",
  "vrlStretchBorder", "vrlStretchContentPad", "vrlStretchInsets", "vrlStretchBorderInsets", "vrlStretchPctInsets",
  "vrlStretchWidthV", "vrlStretchHeightV", "vrlStretchHeightHtb", "vrlStretchWidthCrossed", "vrlStretchHeightCrossed", "vrlStretchStaticRtl", "htbVertical", "fx", "fy"]) {
  console.log("OUT " + id + "=" + r(id));
}
`;

const dir = mkdtempSync(join(tmpdir(), "native-vertical-abspos-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
// The replaced box's own size: 160x80, a 2:1 ratio.
writeFileSync(join(dir, "dot.png"), encodePng(160, 80, () => [255, 255, 255]));
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const out: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^OUT (\w+)=(.*)$/.exec(line.trim());
  if (m !== null) out[m[1]] = m[2];
}
const at = (id: string): string => out[id] ?? "(missing)";

// All insets auto: the box starts at the block-start edge — the right one — and the static inline
// position, at the top for a left-to-right line.
check("vertical-rl all auto", at("vrlAuto") === "160,0,40,60", at("vrlAuto"));
// A right-to-left line runs up from the bottom, so the static inline position starts there.
check("vertical-rl all auto, rtl", at("vrlAutoRtl") === "160,140,40,60", at("vrlAutoRtl"));
// Block axis over-constrained: the block-end inset (left) gives way, not the start one (right).
check("vertical-rl block over-constrained", at("vrlBlockOver") === "150,10,40,20", at("vrlBlockOver"));
// Inline axis over-constrained: bottom gives way for a left-to-right line, top for a right-to-left one.
check("vertical-rl inline over-constrained, ltr", at("vrlInlineOver") === "10,10,20,40", at("vrlInlineOver"));
check("vertical-rl inline over-constrained, rtl", at("vrlInlineOverRtl") === "10,140,20,40", at("vrlInlineOverRtl"));
// `inset: 0; margin: auto` centers on either axis.
check("vertical-rl block auto margins", at("vrlBlockAutoMargins") === "80,0,40,20", at("vrlBlockAutoMargins"));
check("vertical-rl inline auto margins", at("vrlInlineAutoMargins") === "0,80,20,40", at("vrlInlineAutoMargins"));
// Two auto margins share only the room the box leaves: with none left, the inline-start one stays
// zero and the inline-end one takes the deficit, which is `top` for a left-to-right line and the
// bottom one for a right-to-left line (CSS2.1 10.3.7).
check("vertical-rl negative inline auto margins, ltr", at("vrlInlineOverAutoMargins") === "0,10,20,200", at("vrlInlineOverAutoMargins"));
check("vertical-rl negative inline auto margins, rtl", at("vrlInlineOverAutoMarginsRtl") === "0,-20,20,200", at("vrlInlineOverAutoMarginsRtl"));
// A block-level box that takes the static position starts at the content edge, which a
// right-to-left line reaches past the start-side padding: 3px border + 7px top padding put the
// content box at 10, and its 200px end at 210, so a 60px box starts at 150.
check("vertical-rl rtl static position past the start padding", at("vrlPadRtlAuto") === "180,150,20,60", at("vrlPadRtlAuto"));
// A `%` padding on the containing block takes its used value, resolved against that block's own
// containing block: 10% of the 400px horizontal parent is 40px, so the 60px box starts at 140 —
// 40px above the padding box's 240px bottom edge — not at 156, where a 10% of the 240px height
// would put it.
check("vertical-rl rtl static position past % start padding", at("vrlPadPctRtlAuto") === "160,140,40,60", at("vrlPadPctRtlAuto"));
// A horizontal box in a vertical containing block is sized by the containing block's block axis.
check("horizontal box in vertical cb", at("vrlOrthogonal") === "10,0,180,20", at("vrlOrthogonal"));
// vertical-lr starts its block axis at the left and keeps the left inset when over-constrained.
check("vertical-lr all auto", at("vlrAuto") === "0,0,40,60", at("vlrAuto"));
check("vertical-lr block over-constrained", at("vlrBlockOver") === "10,10,40,20", at("vlrBlockOver"));
check("sideways-rl all auto", at("srlAuto") === "160,0,40,60", at("srlAuto"));
// sideways-lr starts the line at the bottom, so the inline start — and the start inset kept when
// the axis is over-constrained — is the bottom one; `direction: rtl` turns it back to the top.
check("sideways-lr inline over-constrained, ltr", at("sllInlineOver") === "0,140,20,40", at("sllInlineOver"));
check("sideways-lr inline over-constrained, rtl", at("sllInlineOverRtl") === "0,10,20,40", at("sllInlineOverRtl"));
// A horizontal box in a vertical containing block measures `%` padding against the containing
// block's inline size, which runs down the page: 10% of 200px is the 20px added to its 20px
// content width, not the 10px 10% of the 100px block size would give.
check("horizontal box in vertical cb, % padding", at("vrlOrthoPctPad") === "0,0,40,20", at("vrlOrthoPctPad"));
// The same bases inside the clamp: `%` min/max width measures the containing block's block axis,
// 40% of its 100px width, while the `%` padding still measures the 200px inline size, 10% of it.
// The 50% width and 40% max-width therefore keep 40px of content and 20px of padding: 60px.
check("horizontal box in vertical cb, % clamp with % padding", at("vrlOrthoClampPct") === "0,0,60,20", at("vrlOrthoClampPct"));
// A mixed keyword and percentage clamp: `min-content` must not fall back to the shared clamp that
// reads the `%` padding off the block axis. The 40% max-width keeps 40px of content and the 10%
// padding adds 20px of the 200px inline size: a 60px border box.
check("horizontal box in vertical cb, keyword clamp with % padding", at("vrlOrthoClampKeyword") === "0,0,60,20", at("vrlOrthoClampKeyword"));
// An intrinsic min/max width measures the content itself, on the inline padding basis, and the two
// limits apply once: min-content (60px of content plus 20px of padding) over a smaller max-width.
check("horizontal box in vertical cb, intrinsic limit over max-width", at("vrlOrthoLimitOrder") === "0,0,80,20", at("vrlOrthoLimitOrder"));
// The reverse pairing on a border box: the min-content max-width is 30px and the 40% min-width 40px.
check("horizontal box in vertical cb, min-width over keyword max-width", at("vrlOrthoLimitReverse") === "0,0,40,20", at("vrlOrthoLimitReverse"));
// fit-content fits the content at the inline padding basis, and its own max-width measures the same.
check("horizontal box in vertical cb, fit-content with keyword max-width", at("vrlOrthoFitContent") === "0,0,80,20", at("vrlOrthoFitContent"));
// The fit also leaves room for the margins the box is placed by, which measure the inline size:
// 10% of the 200px height on each side, so the box takes the 60px the block axis leaves between
// them and starts at its 20px start margin, rather than taking the 80px a fit measured on the
// 100px block axis would leave and overflowing its end margin.
check("horizontal box in vertical cb, fit-content with % margins", at("vrlOrthoFitMargins") === "20,0,60,20", at("vrlOrthoFitMargins"));
// A replaced box states `%` width across the page as well: 50% of the 100px block axis, and the
// image's own 2:1 ratio gives it the 25px height.
check("horizontal replaced box in vertical cb, % width", at("vrlOrthoReplacedPct") === "0,0,50,25", at("vrlOrthoReplacedPct"));
// Its `%` max-width takes the same basis — 40% of the 100px block axis caps the 160px image at
// 40px — and the ratio it states squares that.
check("horizontal replaced box in vertical cb, % max-width with aspect-ratio", at("vrlOrthoReplacedRatio") === "0,0,40,40", at("vrlOrthoReplacedRatio"));
// A square containing block gives both bases the same 200px, and the box still sizes orthogonally:
// 90% width and 50% height make 180x100, and the max-content limit the height names through the
// 2:1 ratio is 200px, where the natural 160px width would cap it at 160.
check("horizontal replaced box in square vertical cb, max-content max-width", at("vrlOrthoReplacedSquare") === "0,0,180,100", at("vrlOrthoReplacedSquare"));
// An auto width shrinks to fit on the inline padding basis as well: the 60px child and 10% of the
// 200px inline size make an 80px border box, where 10% of the 100px block axis would leave 70px.
check("horizontal box in vertical cb, auto width shrink-to-fit", at("vrlOrthoAutoFit") === "0,0,80,20", at("vrlOrthoAutoFit"));
// A definite height transfers through the ratio with its padding added on the inline basis: 30px
// of content doubled is 60px, and 10% of the 200px inline size adds 20px, an 80px border box —
// what padding-left:20px gives it.
check("horizontal box in vertical cb, ratio transfer with % padding", at("vrlOrthoRatioPct") === "0,0,80,30", at("vrlOrthoRatioPct"));
check("horizontal box in vertical cb, ratio transfer with px padding", at("vrlOrthoRatioPx") === "0,0,80,30", at("vrlOrthoRatioPx"));
// A stretch width fills the block axis, less the margins it nets out, which measure the 200px
// inline size: 10% is 20px, so the 80px border box starts at the margin.
check("horizontal box in vertical cb, stretch with % margin", at("vrlOrthoStretchPct") === "20,0,80,20", at("vrlOrthoStretchPct"));
check("horizontal box in vertical cb, stretch with px margin", at("vrlOrthoStretchPx") === "20,0,80,20", at("vrlOrthoStretchPx"));
// The same basis in a stretch max-width, which holds a 100% width to the 80px the fill leaves.
check("horizontal box in vertical cb, max-width stretch with % margin", at("vrlOrthoMaxStretchPct") === "20,0,80,20", at("vrlOrthoMaxStretchPct"));
check("horizontal box in vertical cb, max-width stretch with px margin", at("vrlOrthoMaxStretchPx") === "20,0,80,20", at("vrlOrthoMaxStretchPx"));
// A stretch width fills the inset-modified block axis, and a border box keeps its padding inside
// that fill: 100px whole, 80px between 10px insets, and 60px once the 10% inline-basis margin on
// the leading side moves the fill in as well.
check("horizontal box in vertical cb, stretch border box fill", at("vrlStretchBorder") === "0,0,100,20", at("vrlStretchBorder"));
check("horizontal box in vertical cb, stretch content-box keeps padding inside fill", at("vrlStretchContentPad") === "20,0,80,20", at("vrlStretchContentPad"));
check("horizontal box in vertical cb, stretch with insets", at("vrlStretchInsets") === "10,0,80,20", at("vrlStretchInsets"));
check("horizontal box in vertical cb, stretch border box with insets", at("vrlStretchBorderInsets") === "10,0,80,20", at("vrlStretchBorderInsets"));
check("horizontal box in vertical cb, stretch with % margin and insets", at("vrlStretchPctInsets") === "30,0,60,20", at("vrlStretchPctInsets"));
// A vertical box's stretch width fills the same block axis, and its stretch height the inline one:
// the top and bottom insets leave 180 of the 200px inline size, in either box.
check("vertical box in vertical cb, stretch width with insets", at("vrlStretchWidthV") === "10,0,80,20", at("vrlStretchWidthV"));
check("vertical box in vertical cb, stretch height with insets", at("vrlStretchHeightV") === "0,10,20,180", at("vrlStretchHeightV"));
// Crossed insets leave an inset-modified size of zero, floored before the margins: a -20px margin
// then gives a 20px box, which the over-constrained block axis places off the right inset.
check("vertical box in vertical cb, stretch width with crossed insets", at("vrlStretchWidthCrossed") === "30,0,20,20", at("vrlStretchWidthCrossed"));
check("vertical box in vertical cb, stretch height with crossed insets", at("vrlStretchHeightCrossed") === "0,110,20,20", at("vrlStretchHeightCrossed"));
check("horizontal box in vertical cb, stretch height with insets", at("vrlStretchHeightHtb") === "0,10,20,180", at("vrlStretchHeightHtb"));
// With both inline insets auto the fill starts where the box would have gone: on a right-to-left
// line that is the content edge past the 30px bottom padding, so the 200px padding box leaves a
// 170px-tall box at its top edge, not one that overflows 30px past it.
check("vertical box in rtl vertical cb, stretch height from the static position", at("vrlStretchStaticRtl") === "0,0,20,170", at("vrlStretchStaticRtl"));
// A vertical box in a horizontal containing block keeps the page's axes for its offsets.
check("vertical box in horizontal cb", at("htbVertical") === "10,20,40,60", at("htbVertical"));
// The initial containing block is the viewport: its insets stay physical whatever the root's mode.
check("fixed box at the viewport", at("fx") === "20,30,40,50", at("fx"));
check("fixed box from the viewport's far edges", at("fy") === "340,320,40,50", at("fy"));

if (failed > 0) process.exit(1);
