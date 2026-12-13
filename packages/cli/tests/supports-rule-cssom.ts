// A `@supports` block written at runtime is a rule the CSSOM shows: CSSSupportsRule with the
// condition it was written with and the rules inside it. Its rules are listed whether or not the
// condition holds, and they cascade only when it does (CSS Conditional 3 §4, §6). insertRule()
// takes a whole `@supports` or `@container` block as one rule, and an empty rule is still a rule.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>supports-rule-cssom</title></head><body>
<div id="a">a</div><div id="b">b</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const colour = (id: string): string => getComputedStyle(document.getElementById(id) as HTMLElement).color;

// A block whose condition holds keeps its rule in the cascade; one whose condition doesn't keeps
// its rule in the CSSOM alone. An empty rule is a rule the sheet lists too.
const style = document.createElement("style");
style.textContent = "@supports (width: 0px) { #a { color: rgb(0, 128, 0); } }" +
  "@supports (width: -1px) { #b { color: rgb(0, 0, 255); } }" +
  "#a { background-color: rgb(1, 2, 3); }#b { }";
document.head.appendChild(style);
const sheet = style.sheet as CSSStyleSheet;
log("rules " + sheet.cssRules.length);
const held = sheet.cssRules[0];
log("held " + held.type + " " + JSON.stringify(held.conditionText) + " " + held.cssRules.length);
const broken = sheet.cssRules[1];
log("broken " + broken.type + " " + JSON.stringify(broken.conditionText) + " " + broken.cssRules.length);
log("empty " + (sheet.cssRules[3] as CSSRule).selectorText);
log("applied " + colour("a") + " " + colour("b"));

// A whole @supports block is one rule for insertRule(), and its condition is readable back.
const built = new CSSStyleSheet();
const at = built.insertRule("@supports (width: 0px) { #b { color: rgb(0, 128, 0); } }", 0);
const block = built.cssRules[at];
log("insert " + at + " " + block.type + " " + JSON.stringify(block.conditionText) + " " + block.cssRules.length);

// A @container block inserted whole reports the conditions it lists, and names none of them when
// the list holds more than one.
const made = new CSSStyleSheet();
const at2 = made.insertRule("@container (width > 10px), Sidebar (height > 5px) { #b { color: rgb(0, 0, 255); } }", 0);
const query = made.cssRules[at2];
log("container " + query.type + " " + JSON.stringify(query.containerName) + " " + JSON.stringify(query.containerQuery) +
  " " + query.cssRules.length);
log("conditions " + query.conditions.length + " " + JSON.stringify(query.conditions[1].name) + " " +
  JSON.stringify(query.conditions[1].query));
`;

const EXPECTED_LOG = [
  // Two @supports blocks, a rule of the sheet's own, and the empty #b rule.
  "rules 4",
  // SUPPORTS_RULE (12), the condition as written, and the one rule inside it.
  'held 12 "(width: 0px)" 1',
  // The condition that doesn't hold keeps its rule in the CSSOM.
  'broken 12 "(width: -1px)" 1',
  // An empty block is still a rule a script reads back.
  "empty #b",
  // The held rule applies, the other one doesn't.
  "applied rgb(0, 128, 0) rgb(0, 0, 0)",
  'insert 0 12 "(width: 0px)" 1',
  // CONTAINER_RULE (20), with no single name or query for a list of two conditions.
  'container 20 "" "" 1',
  'conditions 2 "Sidebar" "(height > 5px)"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-supports-rule-"));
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
