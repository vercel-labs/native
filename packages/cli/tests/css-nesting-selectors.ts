// CSS Nesting selectors and nested rules, in a compiled <style> and in sheets a script writes:
// `&` stands for the parent's whole selector list as :is() (so `.a, #b { &.c {} }` weighs an id
// for either element, and `.outer .inner { .mid & {} }` finds .mid anywhere above), `&div` is
// invalid, nested @media inside nested @media holds, :has() can't nest, and a runtime sheet keeps
// nested style rules, nested @media/@supports blocks and nested declarations both in the cascade
// and in the CSSOM (CSSStyleRule.cssRules, CSSNestedDeclarations).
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
`;

const EXPECTED = [
  "compiled spec rgb(0, 128, 0)",
  "compiled mid rgb(0, 0, 255)",
  "compiled foo rgb(0, 0, 0) rgb(0, 128, 0)",
  "compiled media rgb(255, 0, 255)",
  "compiled has rgb(0, 128, 0)",
  "runtime spec rgb(0, 128, 0)",
  "runtime mid rgb(0, 0, 255)",
  "runtime media rgb(255, 0, 255)",
  "runtime supports rgb(0, 128, 0) rgb(0, 0, 255)",
  "cssom kids 3",
  "cssom 0 & > .q { --b: 2; }",
  "cssom 1 @media (width > 1px) {|  --c: 3;|  & .r { }|}",
  "cssom 2 nested-decls --d: 4;",
  "cssom outer .p {|  --a: 1;|  & > .q { --b: 2; }|  @media (width > 1px) {|  --c: 3;|  & .r { }|}|  --d: 4;|}",
  "cssom insert 0 4 width: 10px; height: 20px;",
  "cssom invalid insert threw yes",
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
