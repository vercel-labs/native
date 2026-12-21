// attr() substitution has an aggregate budget per declaration, at the browser's own 2^21 boundary:
// a page that repeats a reference or points one at a huge attribute gets an invalid declaration
// past it rather than a multi-megabyte string, and a page Chrome renders still works here.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Chrome 158 renders a 1,065,222-character value and a 2,096,000-character one, and drops
// 2,097,152 and 4 MiB; the cap follows it.
const BIG = '"' + "a".repeat(8 * 1024 - 2) + '"';
const OVER = '"' + "y".repeat(4 * 1024 * 1024) + '"';
const AT_EDGE = '"' + "e".repeat(2 * 1024 * 1024 - 2) + '"';
const EDGE_OK = '"' + "f".repeat(2096000 - 2) + '"';
const refs = (n: number): string => Array.from({ length: n }, () => "attr(data-v)").join(" ");
const MANY = refs(130);

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; }
  #many::before { content: ${MANY}; }
  #over::before { content: attr(data-h); }
  #at-edge::before { content: attr(data-e); }
  #edge-ok::before { content: attr(data-f); }
  #normal { width: attr(data-w type(<length>)); }
</style></head><body>
<div id="many" data-v='${BIG}'>m</div>
<div id="over" data-h='${OVER}'>o</div>
<div id="at-edge" data-e='${AT_EDGE}'>a</div>
<div id="edge-ok" data-f='${EDGE_OK}'>e</div>
<div id="normal" data-w="100px"></div>
<script>
  const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
  const before = (id: string): number => getComputedStyle(el(id), "::before").content.length;
  const start = Date.now();
  const many = before("many");
  const over = before("over");
  const atEdge = before("at-edge");
  const edgeOk = before("edge-ok");
  const ms = Date.now() - start;
  // 130 references to 8 KiB render, as they do in Chrome; a 2 MiB attribute is at the edge and a
  // 4 MiB one is past it, both dropped the way Chrome drops them.
  console.log("sizes " + (many > 1000000) + " " + (over < 1000) + " " + (atEdge < 1000) + " " + (edgeOk > 2000000));
  console.log("time " + (ms < 10000));
  console.log("normal " + String(el("normal").getBoundingClientRect().width));
</script>
</body></html>`;

const EXPECTED_LOG = [
  "sizes true true true true",
  "time true",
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
