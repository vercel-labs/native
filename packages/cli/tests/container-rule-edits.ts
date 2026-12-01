// Editing a sheet that holds a `@container` block: deleting the block takes its rules out of the
// cascade, and a rule inserted after it lands in the order the CSSOM index names.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; }
  #c { container-type: inline-size; width: 200px; }
  #t1 { color: lime; }
  #t2 { color: lime; }
  #c { --q: yes; }
  #f { color: lime; }
  #t3 { color: lime; }
  @container style(--q: attr(data-q, yes)) { #f { color: green; } }
  @container (min-width: 100px) { #t3 { color: red; } }
</style></head><body>
<div id="c"><div id="t1"></div><div id="t2"></div><div id="f"></div><div id="t3"></div></div>
<script type="module">
requestAnimationFrame(() => {
  const color = (id: string): string => getComputedStyle(document.getElementById(id) as HTMLElement).color;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("@container (min-width: 100px) { #t1 { color: red; } }");
  document.adoptedStyleSheets = [sheet];
  const before = color("t1");
  sheet.deleteRule(0);
  console.log("delete " + before + " " + color("t1"));
  // A rule inserted at index 1, after the @property entry, goes before the style rule that follows
  // it: that rule is later in the cascade and keeps winning.
  const ordered = new CSSStyleSheet();
  ordered.replaceSync("@property --p { syntax: \\"*\\"; inherits: false; } #t2 { color: red; }");
  ordered.insertRule("#t2 { color: green; }", 1);
  document.adoptedStyleSheets = [ordered];
  console.log("insert " + color("t2"));
  // Only the query functions are lower-cased: a container name and a style() value keep their case.
  const cased = new CSSStyleSheet();
  cased.replaceSync("@container Foo STYLE(--X: Bar) { }");
  const casedRule = cased.cssRules[0];
  console.log("case " + JSON.stringify(casedRule.containerName) + " " + JSON.stringify(casedRule.containerQuery));
  // With the attribute missing, the fallback stands as written and matches the container's value.
  console.log("fallback " + color("f"));
  // Deleting a block from a build-compiled <style> takes its compiled styles out too.
  const page = document.styleSheets[0];
  const compiled = color("t3");
  page.deleteRule(page.cssRules.length - 1);
  console.log("compiled " + compiled + " " + color("t3"));
  // A named size query keeps its name out of the condition.
  const named = new CSSStyleSheet();
  named.replaceSync("@container Sidebar (width > 100px) { }");
  const namedRule = named.cssRules[0];
  console.log("named " + JSON.stringify(namedRule.containerName) + " " + JSON.stringify(namedRule.containerQuery) +
    " " + JSON.stringify(namedRule.conditionText) + " " + JSON.stringify(namedRule.cssText));
});
</script>
</body></html>`;

const EXPECTED_LOG = [
  // The block's rule applies, then stops applying once the block is deleted.
  "delete rgb(255, 0, 0) rgb(0, 255, 0)",
  // The rule that follows the insertion still wins.
  "insert rgb(255, 0, 0)",
  'case "Foo" "style(--X: Bar)"',
  "fallback rgb(0, 128, 0)",
  // A block deleted from a build-compiled <style> stops applying too.
  "compiled rgb(255, 0, 0) rgb(0, 255, 0)",
  // A named size query keeps the name out of containerQuery, and conditionText names both, as
  // Chrome 158 serializes them.
  'named "Sidebar" "(width > 100px)" "Sidebar (width > 100px)" "@container Sidebar (width > 100px) {\\n}"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-container-rule-edits-"));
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
