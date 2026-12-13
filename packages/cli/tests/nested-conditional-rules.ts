// Grouping rules nest: a runtime sheet keeps one rule tree, each child pointing at the block it sits
// in, and a rule cascades only when every block around it lets it.
// - A `@supports` block whose condition doesn't hold stays inactive inside one that does, after the
//   text is rewritten and after rules are inserted around it (CSS Conditional 3 §2, §6).
// - A grouping rule's insertRule() takes a grouping rule too (CSSOM §6.4.4 CSSGroupingRule).
// - A `@container` block inside another one is kept, and each queries its own container
//   (CSS Conditional 5 §2).
// - A prelude that doesn't parse drops the block from the text, and insertRule() refuses it with a
//   SyntaxError; one that parses but doesn't hold stays as a rule that never applies (CSS
//   Conditional 3 §6.1).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; }
  #outer { container-type: inline-size; width: 300px; }
  #inner { container-type: inline-size; width: 100px; }
</style></head><body>
<div id="a">a</div><div id="b">b</div><div id="d">d</div>
<div id="outer"><div id="inner"><div id="c1">c1</div><div id="c2">c2</div></div></div>
<script type="module">
requestAnimationFrame(() => {
  const log = (s: string): void => { console.log(s); };
  const colour = (id: string): string => getComputedStyle(document.getElementById(id) as HTMLElement).color;
  const threw = (fn: () => void): string => {
    try { fn(); return "none"; } catch (e) { return String((e as Error).message).split(":")[0]; }
  };

  // A false @supports nested in a true one keeps its rule out of the cascade.
  const style = document.createElement("style");
  style.textContent = "@supports (width: 0px) { #a { color: rgb(0, 128, 0); } @supports (width: -1px) { #b { color: rgb(255, 0, 0); } } }";
  document.head.appendChild(style);
  const sheet = style.sheet as CSSStyleSheet;
  const outer = sheet.cssRules[0] as CSSSupportsRule;
  const inner = outer.cssRules[1] as CSSSupportsRule;
  log("tree " + sheet.cssRules.length + " " + outer.cssRules.length + " " + inner.type + " " + String(inner.parentRule === outer) +
    " " + String(outer.parentRule === null) + " " + String((inner.cssRules[0] as CSSRule).parentRule === inner));
  log("source " + colour("a") + " " + colour("b"));
  // Rewriting the text, then inserting rules at the top and inside the outer block, keeps it off.
  style.textContent = style.textContent + " ";
  sheet.insertRule("#d { color: rgb(0, 0, 255); }", 0);
  (sheet.cssRules[1] as CSSSupportsRule).insertRule("#d { background-color: rgb(1, 2, 3); }", 0);
  log("edited " + colour("a") + " " + colour("b") + " " + colour("d"));
  const ctor = new CSSStyleSheet();
  ctor.replaceSync("@supports (width: 0px) { @supports (width: -1px) { #b { color: rgb(255, 0, 0); } } }");
  document.adoptedStyleSheets = [ctor];
  ctor.insertRule("#a { color: rgb(0, 128, 0); }", 1);
  log("replaced " + colour("b"));

  // A grouping rule takes a grouping rule through insertRule(), and its rules apply.
  const group = ctor.cssRules[0] as CSSSupportsRule;
  const at = group.insertRule("@media all { #d { color: rgb(0, 128, 0); } }", 0);
  const media = group.cssRules[at] as CSSMediaRule;
  log("grouping " + at + " " + media.type + " " + String(media.parentRule === group) + " " + colour("d") + " " + colour("b"));
  group.deleteRule(at);
  log("deleted " + group.cssRules.length + " " + colour("d"));

  // Nested @container blocks: each condition is asked of its own nearest container.
  const cq = new CSSStyleSheet();
  cq.replaceSync("@container (width > 50px) { @container (width > 200px) { #c1 { color: rgb(255, 0, 0); } }" +
    " @container (width > 80px) { #c2 { color: rgb(0, 128, 0); } } }");
  document.adoptedStyleSheets = [ctor, cq];
  const cOuter = cq.cssRules[0] as CSSContainerRule;
  const cInner = cOuter.cssRules[0] as CSSContainerRule;
  log("container " + cOuter.cssRules.length + " " + cInner.type + " " + JSON.stringify(cInner.conditionText) + " " +
    String(cInner.parentRule === cOuter));
  log("nested " + colour("c1") + " " + colour("c2"));
  cOuter.insertRule("@container (width > 10px) { #c1 { background-color: rgb(4, 5, 6); } }", 0);
  log("inserted " + cOuter.cssRules.length + " " + colour("c1") + " " +
    getComputedStyle(document.getElementById("c1") as HTMLElement).backgroundColor);

  // Preludes that don't parse drop the block; ones that parse but don't hold stay as rules.
  const bad = new CSSStyleSheet();
  bad.replaceSync("@supports (display: block) garbage { #a { color: red; } }" +
    "@container ??? { #a { color: red; } }" +
    "@supports screen { #a { color: red; } }" +
    "@supports (width: 0px) and (height: 0px) or (top: 0px) { #a { color: red; } }" +
    "@supports (unknown-property: 1) { #a { color: red; } }" +
    "@container (unknown-feature) { #a { color: red; } }" +
    "@container card { #a { color: red; } }");
  log("dropped " + bad.cssRules.length + " " + (bad.cssRules[0] as CSSSupportsRule).type + " " +
    (bad.cssRules[1] as CSSContainerRule).type + " " + JSON.stringify((bad.cssRules[2] as CSSContainerRule).containerName));
  log("throws " + threw(() => bad.insertRule("@supports (display: block) garbage { #a { color: red; } }", 0)) + " " +
    threw(() => bad.insertRule("@container ??? { #a { color: red; } }", 0)) + " " +
    threw(() => (bad.cssRules[0] as CSSSupportsRule).insertRule("@container ??? { }", 0)) + " " +
    threw(() => bad.insertRule("@supports not (unknown-property: 1) { #a { color: rgb(0, 128, 0); } }", 0)) + " " +
    bad.cssRules.length);
});
</script>
</body></html>`;

const EXPECTED_LOG = [
  // One top-level block holding a rule and a nested block, each pointing at its parent.
  "tree 1 2 12 true true true",
  "source rgb(0, 128, 0) rgb(0, 0, 0)",
  // The nested false block stays off after the text is rewritten and rules are inserted.
  "edited rgb(0, 128, 0) rgb(0, 0, 0) rgb(0, 0, 255)",
  "replaced rgb(0, 0, 0)",
  // MEDIA_RULE (4) inside the supports block; its rule applies, the nested false block's doesn't.
  "grouping 0 4 true rgb(0, 128, 0) rgb(0, 0, 0)",
  "deleted 1 rgb(0, 0, 255)",
  // CONTAINER_RULE (20) nested in another one.
  'container 2 20 "(width > 200px)" true',
  // #inner is 100px wide: the inner query (width > 200px) fails, (width > 80px) holds.
  "nested rgb(0, 0, 0) rgb(0, 128, 0)",
  "inserted 3 rgb(0, 0, 0) rgb(4, 5, 6)",
  // Three blocks stay: the false @supports, the unknown container feature, and the name-only query.
  'dropped 3 12 20 "card"',
  // Invalid preludes throw SyntaxError; a valid one is taken.
  "throws SyntaxError SyntaxError SyntaxError none 4",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-nested-conditional-"));
writeFileSync(join(dir, "index.html"), PAGE);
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
