// CSS Nesting selectors and nested rules, in a compiled <style> and in sheets a script writes:
// `&` stands for the parent's whole selector list as :is() (so `.a, #b { &.c {} }` weighs an id
// for either element, and `.outer .inner { .mid & {} }` finds .mid anywhere above), `&div` is
// invalid, nested @media inside nested @media holds, :has() can't nest, and a runtime sheet keeps
// nested style rules, nested @media/@supports blocks and nested declarations both in the cascade
// and in the CSSOM (CSSStyleRule.cssRules, CSSNestedDeclarations). A `{}` block in a custom
// property's value stays part of the value, `&` under a pseudo-element matches nothing while
// nested declarations still style it, a nested list with an invalid item drops the whole rule
// (only :is()/:where() forgive), and changing a nested @media's condition keeps its child rules.
// Editing a nested @media block through the CSSOM re-renders in a sheet a script wrote and in the
// sheet the build compiled, whose compiled copies stand down once the CSSOM takes the sheet over.
//   node tests/css-nesting-selectors.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200">
<style>
.a, #b { &.c { color: rgb(0, 128, 0); } }
div.a.c.x { color: rgb(255, 0, 0); }
.outer .inner { .mid & { color: rgb(0, 0, 255); } }
.foo { &div { color: rgb(255, 0, 0); } div& { background-color: rgb(0, 128, 0); } }
.m { @media all { @media all { color: rgb(255, 0, 255); } } }
ul { background-color: rgb(0, 128, 0); }
li:has(strong) { :has(> &) { background-color: rgb(255, 0, 0); } }
.cp { --foo: { color: red; }; color: rgb(0, 128, 0); }
.pe::before { content: "x"; color: rgb(0, 0, 255); & { color: rgb(255, 0, 0); } background-color: rgb(0, 128, 0); }
.inv { & span, ? { color: rgb(255, 0, 0); } :is(b, ?) { color: rgb(0, 128, 0); } }
.cmq { @media (width > 1px) { color: rgb(0, 128, 0); } }
</style>
</head><body>
<div id="spec" class="a c x">spec</div>
<div class="outer"><div class="mid"><div id="mid" class="inner">mid</div></div></div>
<div id="foo" class="foo">foo</div>
<div id="m" class="m">m</div>
<ul id="ul"><li><strong>s</strong></li></ul>
<div id="r1" class="r1 c">r1</div>
<div class="router"><div class="rmid"><div id="r2" class="rinner">r2</div></div></div>
<div id="r3" class="r3">r3</div>
<div id="r4" class="r4">r4</div>
<div id="cp" class="cp">cp</div>
<div id="pe" class="pe">pe</div>
<div class="inv"><span id="inv">inv</span><b id="invb">b</b></div>
<div id="rcp" class="rcp">rcp</div>
<div id="rpe" class="rpe">rpe</div>
<div class="rinv"><span id="rinv">rinv</span><b id="rinvb">b</b></div>
<div id="mq" class="mq">mq</div>
<div id="cmq" class="cmq">cmq</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
function colour(id: string): string {
  return getComputedStyle(document.getElementById(id) as HTMLElement).color;
}
function bg(id: string): string {
  return getComputedStyle(document.getElementById(id) as HTMLElement).backgroundColor;
}
log("compiled spec " + colour("spec"));
log("compiled mid " + colour("mid"));
log("compiled foo " + colour("foo") + " " + bg("foo"));
log("compiled media " + colour("m"));
log("compiled has " + bg("ul"));
function before(id: string): string {
  const cs = getComputedStyle(document.getElementById(id) as HTMLElement, "::before");
  return cs.color + " " + cs.backgroundColor;
}
function foo(id: string): string {
  return "[" + getComputedStyle(document.getElementById(id) as HTMLElement).getPropertyValue("--foo").trim() + "]";
}
log("compiled custom block " + colour("cp") + " " + foo("cp"));
log("compiled pseudo " + before("pe"));
log("compiled invalid list " + colour("inv") + " " + colour("invb"));

const made = document.createElement("style");
made.textContent = ".r1, #r1 { &.c { color: rgb(0, 128, 0); } }\\n" +
  "div.r1.c { color: rgb(255, 0, 0); }\\n" +
  ".router .rinner { .rmid & { color: rgb(0, 0, 255); } }\\n" +
  ".r3 { color: rgb(1, 1, 1); @media all { @media all { color: rgb(255, 0, 255); } } }\\n" +
  ".r4 { @supports (display: block) { background-color: rgb(0, 128, 0); } & { color: rgb(2, 2, 2); } color: rgb(0, 0, 255); }";
document.head.appendChild(made);
log("runtime spec " + colour("r1"));
log("runtime mid " + colour("r2"));
log("runtime media " + colour("r3"));
log("runtime supports " + bg("r4") + " " + colour("r4"));

const fixes = document.createElement("style");
fixes.textContent = ".rcp { --foo: { color: red; }; color: rgb(0, 128, 0); }" +
  ".rpe::before { content: 'x'; color: rgb(0, 0, 255); & { color: rgb(255, 0, 0); } background-color: rgb(0, 128, 0); }" +
  ".rinv { & span, ? { color: rgb(255, 0, 0); } :is(b, ?) { color: rgb(0, 128, 0); } }" +
  ".mq { @media (width > 1px) { & { color: rgb(1, 1, 1); } } }";
document.head.appendChild(fixes);
log("runtime custom block " + colour("rcp") + " " + foo("rcp"));
const fixSheet = fixes.sheet as CSSStyleSheet;
const cpRule = fixSheet.cssRules[0] as CSSRule;
log("runtime custom block kids " + String(cpRule.cssRules.length) + " [" + cpRule.style.getPropertyValue("--foo").trim() + "]");
log("runtime pseudo " + before("rpe"));
log("runtime invalid list " + colour("rinv") + " " + colour("rinvb") + " kids " +
  String((fixSheet.cssRules[2] as CSSRule).cssRules.length));
const mqGroup = (fixSheet.cssRules[3] as CSSRule).cssRules[0] as CSSMediaRule;
mqGroup.insertRule("& { color: rgb(0, 128, 0); }", 1);
mqGroup.deleteRule(0);
const mqKid = mqGroup.cssRules[0];
mqGroup.media.mediaText = "(width > 2px)";
log("runtime media change " + String(mqGroup.cssRules.length) + " " + (mqGroup.cssRules[0] === mqKid ? "same" : "replaced") +
  " " + colour("mq"));
mqGroup.media.mediaText = "(width > 100000px)";
log("runtime media change off " + colour("mq"));
mqGroup.media.mediaText = "all";
log("runtime media change back " + colour("mq") + " " + mqGroup.cssText.split("\\n").join("|"));

const s = new CSSStyleSheet();
s.replaceSync(".p { --a: 1; > .q { --b: 2; } @media (width > 1px) { --c: 3; .r { } } --d: 4; &div { } }");
const outer = s.cssRules[0] as CSSRule;
log("cssom kids " + String(outer.cssRules.length));
log("cssom 0 " + outer.cssRules[0].cssText);
log("cssom 1 " + outer.cssRules[1].cssText.split("\\n").join("|"));
log("cssom 2 " + (outer.cssRules[2] instanceof CSSNestedDeclarations ? "nested-decls " : "other ") + outer.cssRules[2].cssText);
log("cssom outer " + outer.cssText.split("\\n").join("|"));
const at = outer.insertRule("width: 10px; height: 20px;", 0);
log("cssom insert " + String(at) + " " + String(outer.cssRules.length) + " " + outer.cssRules[0].cssText);
let threw = "no";
try { outer.insertRule("xwidth: 1px;", 0); } catch (e) { threw = "yes"; }
log("cssom invalid insert threw " + threw);

// A compiled <style>'s rules live in the build's tables: a change through the CSSOM only reaches
// the cascade once the sheet stops being compiled, or the compiled copies keep applying.
const compiledSheet = document.styleSheets[0] as CSSStyleSheet;
let cmqRule: CSSRule | null = null;
for (let i = 0; i < compiledSheet.cssRules.length; i++) {
  const one = compiledSheet.cssRules[i] as CSSRule;
  if (one.selectorText === ".cmq") cmqRule = one;
}
const cmqBlock = (cmqRule as CSSRule).cssRules[0] as CSSMediaRule;
log("compiled cssom media before " + colour("cmq") + " " + cmqBlock.cssText.split("\\n").join("|"));
cmqBlock.media.mediaText = "(width > 100000px)";
log("compiled cssom media off " + colour("cmq"));
cmqBlock.media.mediaText = "all";
log("compiled cssom media back " + colour("cmq"));
cmqBlock.deleteRule(0);
log("compiled cssom media deleted " + colour("cmq"));
cmqBlock.insertRule("& { color: rgb(0, 0, 255); }", 0);
log("compiled cssom media inserted " + colour("cmq"));
`;

const EXPECTED = [
  "compiled spec rgb(0, 128, 0)",
  "compiled mid rgb(0, 0, 255)",
  "compiled foo rgb(0, 0, 0) rgb(0, 128, 0)",
  "compiled media rgb(255, 0, 255)",
  "compiled has rgb(0, 128, 0)",
  "compiled custom block rgb(0, 128, 0) [{ color: red; }]",
  "compiled pseudo rgb(0, 0, 255) rgb(0, 128, 0)",
  "compiled invalid list rgb(0, 0, 0) rgb(0, 128, 0)",
  "runtime spec rgb(0, 128, 0)",
  "runtime mid rgb(0, 0, 255)",
  "runtime media rgb(255, 0, 255)",
  "runtime supports rgb(0, 128, 0) rgb(0, 0, 255)",
  "runtime custom block rgb(0, 128, 0) [{ color: red; }]",
  "runtime custom block kids 0 [{ color: red; }]",
  "runtime pseudo rgb(0, 0, 255) rgb(0, 128, 0)",
  "runtime invalid list rgb(0, 0, 0) rgb(0, 128, 0) kids 1",
  "runtime media change 1 same rgb(0, 128, 0)",
  "runtime media change off rgb(0, 0, 0)",
  "runtime media change back rgb(0, 128, 0) @media all {|  & { color: rgb(0, 128, 0); }|}",
  "cssom kids 3",
  "cssom 0 & > .q { --b: 2; }",
  "cssom 1 @media (width > 1px) {|  --c: 3;|  & .r { }|}",
  "cssom 2 nested-decls --d: 4;",
  "cssom outer .p {|  --a: 1;|  & > .q { --b: 2; }|  @media (width > 1px) {|  --c: 3;|  & .r { }|}|  --d: 4;|}",
  "cssom insert 0 4 width: 10px; height: 20px;",
  "cssom invalid insert threw yes",
  "compiled cssom media before rgb(0, 128, 0) @media (width > 1px) {|  color: rgb(0, 128, 0);|}",
  "compiled cssom media off rgb(0, 0, 0)",
  "compiled cssom media back rgb(0, 128, 0)",
  "compiled cssom media deleted rgb(0, 0, 0)",
  "compiled cssom media inserted rgb(0, 0, 255)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-css-nesting-selectors-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
check("the build reports '&div' and a nested :has() as invalid, not unsupported",
  !build.stderr.includes("is not supported yet"), build.stderr.slice(0, 400));
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 3" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
EXPECTED.forEach((want, i) => check(want, got[i] === want, `got ${JSON.stringify(got[i])}`));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
