// A @container block is a rule the CSSOM shows: CSSContainerRule with the name it queries, the
// condition it was written with, and the rules inside it. WPT's container-query tests read all
// three back, and without them a whole directory could not even run.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>container-rule-cssom</title></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const sheet = new CSSStyleSheet();
sheet.replaceSync("@container sidebar STYLE(--foo: bar) { div { color: green; } } @media print { }");
const rule = sheet.cssRules[0];
log("first " + rule.type + " " + JSON.stringify(rule.containerName) + " " + JSON.stringify(rule.containerQuery) + " " + JSON.stringify(rule.conditionText) + " " + rule.cssRules.length);
const bare = new CSSStyleSheet();
bare.replaceSync("@container style(--x: 1) { }");
const b = bare.cssRules[0];
log("bare " + JSON.stringify(b.containerName) + " " + JSON.stringify(b.containerQuery) + " " + bare.cssRules.length);
`;

const EXPECTED_LOG = [
  // CONTAINER_RULE (20), the name, the lower-cased condition, and its one rule.
  'first 20 "sidebar" "style(--foo: bar)" "sidebar style(--foo: bar)" 1',
  // A bare condition has no name, and an empty block is still a rule.
  'bare "" "style(--x: 1)" 1',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-container-rule-"));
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
