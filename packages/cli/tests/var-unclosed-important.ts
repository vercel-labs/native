// A trailing !important is the declaration's flag only when it sits outside every function.
// Inside a var() fallback it is part of the value, and a top-level ! there makes the declaration
// invalid, which is what Chrome does: "color: var(--missing, red !important" is dropped, while
// "color: var(--missing, red) !important" is an important red.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>var-unclosed-important</title></head><body>
<div id="a" style="color: var(--missing, red !important">a</div>
<div id="b" style="color: var(--missing, red) !important">b</div>
<div id="c" style="color: var(--missing, red">c</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
for (const id of ["a", "b", "c"]) {
  const el = document.getElementById(id) as HTMLElement;
  log(id + " " + getComputedStyle(el).color + " " + JSON.stringify(el.style.getPropertyPriority("color")));
}
`;

const EXPECTED_LOG = [
  // The invalid declaration is dropped entirely.
  'a rgb(0, 0, 0) ""',
  // A flag outside the function still counts.
  'b rgb(255, 0, 0) "important"',
  // An unclosed function closes at the end, and the fallback substitutes.
  'c rgb(255, 0, 0) ""',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-var-unclosed-imp-"));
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
