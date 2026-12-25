// Name-defining at-rules at runtime: the `@property` and `@keyframes` rules of the build and of the
// runtime sheets resolve in one cascade. A name takes the rule in the highest-priority layer, then
// the one in the sheet that comes last in document order, then the last one in that sheet; only a
// rule whose sheet applies takes part (in the document or adopted, not disabled, its media and its
// own @media condition holding), and the name is settled again when that changes. A script's
// registerProperty() registration stays above every rule (CSS Cascade 5, §6.1 and §6.4; CSS
// Properties and Values API 1, §2.1; CSSOM, §6.1).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const prop = (name: string, value: string): string =>
  `@property ${name} { syntax: '<length>'; inherits: false; initial-value: ${value}; }`;
const frames = (name: string, opacity: string): string =>
  `@keyframes ${name} { from { opacity: ${opacity}; } to { opacity: ${opacity}; } }`;

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
@layer base, top;
@layer base { ${prop("--a", "1px")} }
@layer top { ${prop("--b", "4px")} }
${prop("--d", "8px")}
@layer top { ${frames("k1", "0.75")} }
@layer base { ${frames("k2", "0.25")} }
@layer base { ${prop("--q", "11px")} ${frames("k3", "0.25")} }
@layer base { ${prop("--r", "13px")} }
@layer base { ${prop("--m", "20px")} }
@media (min-width: 10000px) { @layer top { ${prop("--m", "21px")} } }
</style>
<style id="cs">@layer top { ${prop("--q", "10px")} ${frames("k3", "0.75")} }</style>
<style media="(min-width: 10000px)">${prop("--r", "12px")}</style>
<style id="rw">${prop("--s", "14px")}</style>
<style id="ea">${prop("--u", "17px")} ${frames("k5", "0.25")}</style>
<style id="eb">${prop("--u", "18px")} ${frames("k5", "0.75")}</style>
</head><body>
<div id="probe"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
const probe = document.getElementById("probe") as HTMLElement;
function v(name: string): string { return getComputedStyle(probe).getPropertyValue(name).trim(); }
function P(name: string, value: string): string {
  return "@property " + name + " { syntax: '<length>'; inherits: false; initial-value: " + value + "; }";
}
function K(name: string, opacity: string): string {
  return "@keyframes " + name + " { from { opacity: " + opacity + "; } to { opacity: " + opacity + "; } }";
}
function add(css: string): HTMLStyleElement {
  const st = document.createElement("style") as HTMLStyleElement;
  st.textContent = css;
  document.head.appendChild(st);
  return st;
}
// A fresh element animating \`name\`, halfway through: its opacity is the definition's.
function opacityOf(name: string): string {
  const el = document.createElement("div") as HTMLElement;
  document.body.appendChild(el);
  el.style.animationName = name;
  el.style.animationDuration = "100s";
  el.style.animationDelay = "-50s";
  el.style.animationTimingFunction = "linear";
  return getComputedStyle(el).opacity;
}

// One cascade: a runtime rule in a higher layer beats the build's, a lower one does not.
const before = v("--a");
const top = new CSSStyleSheet();
top.replaceSync("@layer top { " + P("--a", "2px") + " }");
document.adoptedStyleSheets = [top];
log("a " + before + " " + v("--a"));
add("@layer base { " + P("--b", "3px") + " }");
log("b " + v("--b"));

// Deleting a rule that lost leaves the winner registered.
const dup = new CSSStyleSheet();
dup.replaceSync("@layer top { " + P("--c", "6px") + " } @layer base { " + P("--c", "5px") + " }");
document.adoptedStyleSheets = [top, dup];
const first = v("--c");
function indexOf(sheet: CSSStyleSheet, initial: string): number {
  for (let i = 0; i < sheet.cssRules.length; i++) {
    const rule = sheet.cssRules[i];
    if (rule.initialValue === initial) return i;
  }
  return -1;
}
dup.deleteRule(indexOf(dup, "5px"));
const afterLoser = v("--c");
dup.deleteRule(indexOf(dup, "6px"));
log("c " + first + " " + afterLoser + " [" + v("--c") + "]");

// A script's registration stays above every rule.
let threw = "no";
try {
  CSS.registerProperty({ name: "--d", syntax: "<length>", inherits: false, initialValue: "7px" });
} catch (e) {
  threw = "yes";
}
const scripted = v("--d");
add(P("--d", "9px"));
log("d " + threw + " " + scripted + " " + v("--d"));

// @keyframes: the build's higher layer beats a runtime lower one; a runtime unlayered rule wins.
add("@layer base { " + K("k1", "0.25") + " } " + K("k2", "0.5"));
log("k1 " + opacityOf("k1") + " k2 " + opacityOf("k2"));

// A disabled sheet of the build hands its names to the rules it beat, and takes them back.
const cs = (document.getElementById("cs") as HTMLStyleElement).sheet as CSSStyleSheet;
const q0 = v("--q");
const k30 = opacityOf("k3");
cs.disabled = true;
const q1 = v("--q");
const k31 = opacityOf("k3");
cs.disabled = false;
log("q " + q0 + " " + q1 + " " + v("--q") + " k3 " + k30 + " " + k31 + " " + opacityOf("k3"));

// Conditions: a sheet's media and a rule's @media gate it, in the build and at runtime.
add("@media (min-width: 10000px) { @layer top { " + P("--n", "31px") + " } } @layer base { " + P("--n", "30px") + " }");
log("media " + v("--r") + " " + v("--m") + " " + v("--n"));

// A constructed sheet competes only while it is adopted.
const lone = new CSSStyleSheet();
lone.replaceSync("@layer top { " + P("--a", "40px") + " }");
const unadopted = v("--a");
document.adoptedStyleSheets = [top, dup, lone];
const adopted = v("--a");
document.adoptedStyleSheets = [top, dup];
log("adopt " + unadopted + " " + adopted + " " + v("--a"));

// A disabled runtime sheet stops competing, and competes again once enabled.
const x = add("@layer top { " + P("--b", "50px") + " }");
const b0 = v("--b");
(x.sheet as CSSStyleSheet).disabled = true;
const b1 = v("--b");
(x.sheet as CSSStyleSheet).disabled = false;
log("disabled " + b0 + " " + b1 + " " + v("--b"));

// Within a layer the sheet later in the document wins, whatever order the sheets were parsed in.
const later = add("@layer top { " + P("--o", "2px") + " }");
const earlier = document.createElement("style") as HTMLStyleElement;
earlier.textContent = "@layer top { " + P("--o", "1px") + " }";
document.head.insertBefore(earlier, later);
log("order " + v("--o"));

// Within a sheet the later rule wins, across two blocks of one layer.
const pad = "/*" + "x".repeat(200) + "*/";
add("@layer top { " + pad + P("--p", "1px") + K("k4", "0.25") + " } @layer top { " + P("--p", "2px") + K("k4", "0.75") + " }");
log("ordinal " + v("--p") + " " + opacityOf("k4"));

// Rewriting a <style> of the build replaces its rules; emptying it drops them.
const rw = document.getElementById("rw") as HTMLStyleElement;
const s0 = v("--s");
rw.textContent = P("--s", "15px");
const s1 = v("--s");
rw.textContent = "";
log("rewrite " + s0 + " " + s1 + " [" + v("--s") + "]");

// Rewriting an earlier sheet of the build leaves its document position alone, so the later sheet
// in the same layer keeps the name.
const ea = document.getElementById("ea") as HTMLStyleElement;
const u0 = v("--u") + " " + opacityOf("k5");
ea.textContent = P("--u", "19px") + K("k5", "0.5");
log("rewrite-order " + u0 + " " + v("--u") + " " + opacityOf("k5"));

// A <style> taken out and put back defines its names again.
const back = add(P("--t", "16px"));
const t0 = v("--t");
back.remove();
const t1 = v("--t");
add("#probe { color: red; }");
const t2 = v("--t");
document.head.appendChild(back);
log("reinsert " + t0 + " [" + t1 + "] [" + t2 + "] " + v("--t"));
log("done");
`;

const EXPECTED = [
  // The build registered --a from its base layer; the runtime top layer takes it over.
  "a 1px 2px",
  // The build's top-layer --b stays over a runtime base-layer rule.
  "b 4px",
  // The winner survives the loser's deletion; deleting the winner too unregisters the name.
  "c 6px 6px []",
  // registerProperty() does not collide with the build's @property, and a later rule can't move it.
  "d no 7px 7px",
  "k1 0.75 k2 0.5",
  // The build's top-layer sheet is disabled: its base-layer losers apply, then it wins again.
  "q 10px 11px 10px k3 0.75 0.25 0.75",
  // Sheet media and @media conditions that don't hold leave the base-layer rules in place.
  "media 13px 20px 30px",
  "adopt 2px 40px 2px",
  "disabled 50px 4px 50px",
  "order 2px",
  "ordinal 2px 0.75",
  "rewrite 14px 15px []",
  // A rewritten earlier sheet keeps its place: the later sheet of the same layer still wins.
  "rewrite-order 18px 0.75 18px 0.75",
  "reinsert 16px [] [] 16px",
  "done",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-layered-name-rules-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
