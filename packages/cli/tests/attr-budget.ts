// attr() substitution has an aggregate budget per declaration: a page that repeats a reference
// thousands of times, or points one at a huge attribute, gets an invalid declaration rather than a
// multi-megabyte string, and normal use is unchanged.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The attribute below is a quoted 9-character string, so each reference substitutes a valid content
// string; repeated 160,000 times that is well past the 1 MiB budget. The single attribute is a
// quoted 4 MiB string on its own. Both lists are valid CSS if applied, which is what makes the
// budget the thing that stops them.
const SMALL = '"' + "a".repeat(8 * 1024 - 2) + '"';
const HUGE = '"' + "y".repeat(4 * 1024 * 1024) + '"';
const refs = (n: number): string => Array.from({ length: n }, () => "attr(data-v)").join(" ");
const MANY = refs(130);

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; }
  #many::before { content: ${MANY}; }
  #huge::before { content: attr(data-h); }
  #normal { width: attr(data-w type(<length>)); }
</style></head><body>
<div id="many" data-v='${SMALL}'>m</div>
<div id="huge" data-h='${HUGE}'>h</div>
<div id="normal" data-w="100px"></div>
<div id="ctrl"></div>
<script>
  const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
  const start = Date.now();
  const many = getComputedStyle(el("many"), "::before").content.length;
  const huge = getComputedStyle(el("huge"), "::before").content.length;
  const ms = Date.now() - start;
  // Bounded: neither value carries the substituted text, and both reads are quick.
  console.log("budget " + (many < 1000000) + " " + (huge < 1000000) + " " + (ms < 2000));
  console.log("normal " + String(el("normal").getBoundingClientRect().width));
</script>
</body></html>`;

const EXPECTED_LOG = [
  // Both declarations are invalid at computed-value time, and the reads stay fast.
  "budget true true true",
  "normal 100",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-attr-budget-"));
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
