// An inline box is the containing block of its absolutely positioned descendants (CSS 2.1 10.1
// item 4.1, CSS Position 3 §2.1): from the start padding edge of its first fragment to the end
// padding edge of its last one, and from the block-start padding edge of the first fragment to the
// block-end padding edge of the last one, measured on the content area (CSS 2.1 10.6.1) rather
// than the line height. Margins and borders stay outside; padding counts once. The fragments
// count where the flow put them, moved only by offsets that move the inline box itself: a
// relatively positioned box inside it is drawn elsewhere and leaves the containing block alone
// (CSS Position 3 §2, §2.1).
//   node tests/abspos-inline-containing-block.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=900"><style>
body { margin: 0; font: 20px/1 monospace; }
.c { position: relative; width: 300px; margin-bottom: 10px; }
.rel { position: relative; }
.abs { position: absolute; inset: 0; }
.deco { margin: 0 7px; border: 3px solid; padding: 5px 4px 6px 9px; }
</style></head><body>
<div class="c">XX <span class="rel" id="plain">XX<i class="abs" id="plain-abs"></i>XX</span> ZZ</div>
<div class="c">XX <span class="rel deco" id="deco">XX<i class="abs" id="deco-abs"></i>XX</span> ZZ</div>
<div class="c" style="width: 160px">XX <span class="rel deco" id="split">XXXX XXXXXXXX XXXXX<i class="abs" id="split-abs"></i></span></div>
<div class="c" style="width: 160px; direction: rtl">XX <span class="rel" id="rtl">XXXX XXXXXXXX XXXXX<i class="abs" id="rtl-abs"></i></span></div>
<div class="c">XX <span class="rel" id="nested" style="line-height: 40px"><b><em>XX<i class="abs" id="nested-abs"></i>XX</em></b></span> ZZ</div>
<div class="c" id="dyn-c">XX <span class="rel" id="dyn">XX<i class="abs" id="dyn-abs"></i>XX</span> ZZ</div>
<div class="c" style="writing-mode: vertical-lr; height: 300px; width: 200px">XX <span class="rel deco" id="vlr">XX<i class="abs" id="vlr-abs"></i>XX</span> ZZ</div>
<div class="c"><span class="rel" id="shift-box"><span style="position: relative; left: 100px"><span style="display: inline-block; width: 30px; height: 10px"></span></span><i class="abs" id="shift-box-abs"></i></span></div>
<div class="c">XX <span class="rel" id="shift-text" style="left: 5px">XX<b style="position: relative; left: 100px">XX</b><i class="abs" id="shift-text-abs"></i></span> ZZ</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
function edges(id: string): number[] {
  const span = document.getElementById(id)!;
  const rects = span.getClientRects();
  const first = rects[0];
  const last = rects[rects.length - 1];
  const s = getComputedStyle(span);
  const b = (side: string) => parseFloat(s.getPropertyValue("border-" + side + "-width"));
  const rtl = s.getPropertyValue("direction") === "rtl";
  const top = first.top + b("top");
  const bottom = last.bottom - b("bottom");
  let left = 0, right = 0;
  if (rtl) { right = first.right - b("right"); left = Math.min(last.left + b("left"), right); }
  else { left = first.left + b("left"); right = Math.max(last.right - b("right"), left); }
  return [left, top, right, bottom];
}
function check(id: string): void {
  const want = edges(id);
  const r = document.getElementById(id + "-abs")!.getBoundingClientRect();
  const got = [r.left, r.top, r.right, r.bottom];
  const ok = got.every((v, k) => Math.abs(v - want[k]) <= 0.5);
  const f = (a: number[]) => a.map(v => Math.round(v * 10) / 10).join(",");
  out.push((ok ? "ok   " : "FAIL ") + id + (ok ? "" : " got " + f(got) + " want " + f(want)));
}
// The vertical extent is the content area: the font box, not the 40px line height.
function contentHeight(id: string): void {
  const r = document.getElementById(id + "-abs")!.getBoundingClientRect();
  const span = document.getElementById(id)!.getClientRects()[0];
  const ok = Math.abs(r.height - span.height) <= 0.5 && r.height < 40;
  out.push((ok ? "ok   " : "FAIL ") + id + " content-area height" + (ok ? "" : " got " + r.height + " want " + span.height));
}
for (const id of ["plain", "deco", "split", "rtl", "nested", "vlr"]) check(id);
contentHeight("nested");
// Padding counts once and the margin and border stay out: 4px + 9px of padding around four glyphs.
const deco = document.getElementById("deco-abs")!.getBoundingClientRect();
const glyphs = document.getElementById("plain-abs")!.getBoundingClientRect().width;
out.push((Math.abs(deco.width - (glyphs + 13)) <= 0.5 ? "ok   " : "FAIL ") + "deco padding width" +
  (Math.abs(deco.width - (glyphs + 13)) <= 0.5 ? "" : " got " + deco.width + " want " + (glyphs + 13)));
// A relatively positioned box inside the inline box doesn't widen its containing block: an
// inline-block 30px wide in an inline box shifted 100px to the right still leaves it 30px wide,
// where it is.
function same(label: string, got: number, want: number): void {
  const ok = Math.abs(got - want) <= 0.5;
  out.push((ok ? "ok   " : "FAIL ") + label + (ok ? "" : " got " + got + " want " + want));
}
const shiftBox = document.getElementById("shift-box-abs")!.getBoundingClientRect();
same("shifted inline-block width", shiftBox.width, 30);
same("shifted inline-block left", shiftBox.left, document.getElementById("shift-box")!.parentElement!.getBoundingClientRect().left);
// Text in a shifted box inside it counts where the flow put it; the inline's own offset moves
// the containing block with it.
const shiftText = document.getElementById("shift-text-abs")!.getBoundingClientRect();
const plainAbs = document.getElementById("plain-abs")!.getBoundingClientRect();
same("shifted text width", shiftText.width, plainAbs.width);
same("shifted text left", shiftText.left, plainAbs.left + 5);
// Content inserted before the inline box moves the containing block with it.
document.getElementById("dyn")!.before("WWWW");
check("dyn");
console.log(out.join("\\n"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-abspos-inline-cb-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.trim();
console.log(got);
const lines = got.split("\n");
const pass = lines.length === 13 && lines.every((l) => l.startsWith("ok"));
console.log(pass ? "ok   inline containing blocks" : "FAIL inline containing blocks");
process.exit(pass ? 0 : 1);
