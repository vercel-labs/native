// `@property` in a runtime sheet: the rule registers its custom property (syntax, inherits, initial
// value), the CSSOM shows it as a CSSPropertyRule, and deleting the rule drops the registration.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>property-rule</title></head><body>
<div id="container"><div id="target">t</div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const sheet = new CSSStyleSheet();
sheet.replaceSync("@property --length { syntax: \\"<length>\\"; inherits: false; initial-value: 30px; } " +
  "#container { container-name: --c; color: lime; } " +
  "#target { color: lime; } " +
  "@container --c style(--length: 30px) { #target { color: green; } }");
document.adoptedStyleSheets = [sheet];
const rule = sheet.cssRules[0];
log("first " + rule.type + " " + JSON.stringify(rule.name) + " " + JSON.stringify(rule.syntax) + " " +
  rule.inherits + " " + JSON.stringify(rule.initialValue));
const color = (): string => getComputedStyle(document.getElementById("target") as HTMLElement).color;
log("matched " + color());
sheet.deleteRule(0);
log("after delete " + color());
log("rules left " + sheet.cssRules.length);
`;

const EXPECTED_LOG = [
  // PROPERTY_RULE (18), its name, syntax, inherits and initial value.
  'first 18 "--length" "<length>" false "30px"',
  // The registered initial value makes the style query match.
  "matched rgb(0, 128, 0)",
  // With the rule gone the property is not registered, so the query does not match.
  "after delete rgb(0, 255, 0)",
  "rules left 3",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-property-rule-"));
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
