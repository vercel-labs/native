// margin-trim on the block axis: the block margins of a container's first and last in-flow
// children are not used, and the trim follows the margin group through open edges — an
// intermediate box with no border, padding or definite height — but not past one that has them.
//   npm test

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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
body { margin: 0; background: #fff; }
.box { width: 100px; background: #008000; margin-trim: block; }
.box.block-end { margin-trim: block-end; }
.box.block-start { margin-trim: block-start; }
.child { width: 100px; height: 50px; background: #008000; }
.edge { width: 100px; border-top: 1px solid #008000; border-bottom: 1px solid #008000; }
.nest { width: 100px; margin-trim: block; }
</style></head><body>
<div class="box" id="plain"><div class="child" id="plainChild" style="margin-top: 50px; margin-bottom: 50px"></div></div>
<div class="box block-end" id="open"><div id="openWrap" style="margin-bottom: 20px"><div class="child" id="openChild" style="margin-bottom: 50px"></div></div></div>
<div class="box block-end" id="bordered"><div id="borderedWrap" style="margin-bottom: 20px; border-bottom: 1px solid #008000"><div class="child" id="borderedChild" style="margin-bottom: 50px"></div></div></div>
<div class="box block-end" id="fixed"><div id="fixedWrap" style="margin-bottom: 20px; height: 100px"><div class="child" id="fixedChild" style="margin-bottom: 50px"></div></div></div>
<div class="box block-start" id="start"><div id="startWrap" style="margin-top: 20px"><div class="child" id="startChild" style="margin-top: 50px"></div></div></div>
<div class="box" id="staleOff" style="margin-trim: none; border: 1px solid #008000"><div id="soMid" style="margin-top: 30px; margin-bottom: 30px"><div class="child" id="soLeaf" style="height: 50px; margin-top: 20px; margin-bottom: 20px"></div></div></div>
<div class="box" id="staleOn" style="border: 1px solid #008000"><div id="snMid" style="margin-top: 30px; margin-bottom: 30px"><div class="child" id="snLeaf" style="height: 50px; margin-top: 20px; margin-bottom: 20px"></div></div></div>
<div class="edge" id="bsCtl"><div id="bsCtlFirst" style="margin-top: 10px; margin-bottom: 20px"></div><div class="child" style="height: 30px"></div></div>
<div class="edge" id="bsTr" style="margin-trim: block-start"><div id="bsTrFirst" style="margin-top: 10px; margin-bottom: 20px"></div><div class="child" style="height: 30px"></div></div>
<div class="nest" id="nest"><div id="nestMid"><div class="child" id="nestA" style="height: 50px; margin-bottom: 40px"></div><div id="nestB" style="margin-top: 50px; height: 0"></div><div id="nestC" style="margin-top: 50px; height: 0"></div></div></div>
<div class="nest" id="nestws">
  <div id="nestwsMid">
    <div class="child" id="nestwsA" style="height: 50px; margin-bottom: 40px"></div>
    <div id="nestwsB" style="margin-top: 50px; height: 0"></div>
    <div id="nestwsC" style="margin-top: 50px; height: 0"></div>
  </div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const css = (id: string, prop: string): string => getComputedStyle(document.getElementById(id)!).getPropertyValue(prop);
const h = (id: string): number => Math.round(document.getElementById(id)!.getBoundingClientRect().height);
console.log("OUT plain=" + h("plain") + "|" + css("plainChild", "margin-block-start") + "|" + css("plainChild", "margin-block-end"));
console.log("OUT open=" + h("open") + "|" + css("openWrap", "margin-block-end") + "|" + css("openChild", "margin-block-end"));
console.log("OUT bordered=" + h("bordered") + "|" + css("borderedWrap", "margin-block-end") + "|" + css("borderedChild", "margin-block-end"));
console.log("OUT fixed=" + h("fixed") + "|" + css("fixedWrap", "margin-block-end") + "|" + css("fixedChild", "margin-block-end"));
console.log("OUT start=" + h("start") + "|" + css("startWrap", "margin-block-start") + "|" + css("startChild", "margin-block-start"));
const el = (id: string): HTMLElement => document.getElementById(id)!;
const boxH = (id: string): number => Math.round(el(id).getBoundingClientRect().height);
const leafY = (box: string, leaf: string): number =>
  Math.round(el(leaf).getBoundingClientRect().y - el(box).getBoundingClientRect().y);
const beforeOff = boxH("staleOff") + "," + leafY("staleOff", "soLeaf");
el("staleOff").style.setProperty("margin-trim", "block");
const afterOff = boxH("staleOff") + "," + leafY("staleOff", "soLeaf");
const beforeOn = boxH("staleOn") + "," + leafY("staleOn", "snLeaf");
el("staleOn").style.setProperty("margin-trim", "none");
const afterOn = boxH("staleOn") + "," + leafY("staleOn", "snLeaf");
console.log("OUT staleOff=" + beforeOff + "->" + afterOff);
console.log("OUT staleOn=" + beforeOn + "->" + afterOn);
const firstAt = (box: string, first: string): number =>
  Math.round(el(first).getBoundingClientRect().y - el(box).getBoundingClientRect().y);
console.log("OUT blockStart=" + boxH("bsCtl") + "," + firstAt("bsCtl", "bsCtlFirst") +
  "->" + boxH("bsTr") + "," + firstAt("bsTr", "bsTrFirst"));
const offY = (box: string, id: string): number =>
  Math.round(el(id).getBoundingClientRect().y - el(box).getBoundingClientRect().y);
console.log("OUT nest=" + boxH("nest") + "," + offY("nest", "nestA") + "," + offY("nest", "nestB") + "," + offY("nest", "nestC"));
console.log("OUT nestws=" + boxH("nestws") + "," + offY("nestws", "nestwsA") + "," + offY("nestws", "nestwsB") + "," +
  offY("nestws", "nestwsC"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-margin-trim-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const out: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^OUT (\w+)=(.*)$/.exec(line.trim());
  if (m !== null) out[m[1]] = m[2];
}

check("both block margins of a lone child are trimmed for layout", out.plain === "50|50px|50px", out.plain);
check("an open wrapper does not stop the trim", out.open === "50|20px|50px", out.open);
check("a border stops the trim at the wrapper", out.bordered === "101|20px|50px", out.bordered);
check("a definite height stops the trim at the wrapper", out.fixed === "100|20px|50px", out.fixed);
check("block-start trimming follows the same rules", out.start === "50|20px|50px", out.start);
check("turning margin-trim on drops a child layout cached without it", out.staleOff === "112,31->52,1", out.staleOff);
check("turning margin-trim off brings the cached margins back", out.staleOn === "52,1->112,31", out.staleOn);
check("a trimmed block-start edge takes a self-collapsing first child's block-end margin with it",
  out.blockStart === "52,11->32,1", out.blockStart);
check("a trimmed block-end edge follows an open nested container",
  out.nest === "50,0,50,50", out.nest);
// The same page written with the white space a hand-written page has between elements: a blank run
// draws no line box, so it must not stop the trim from reaching the last child.
check("white space between the elements does not stop the trim",
  out.nestws === "50,0,50,50", out.nestws);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
