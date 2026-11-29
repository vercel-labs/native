// Style queries: a `container-name` written by a script turns a named query on for the subtree,
// `unset` matches, and a var() in the query reads the container's own custom properties.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=400"><style>
body { margin: 0; }
:root { container-name: --root; }

/* Renaming the container turns the named query on for everything inside it. */
#c1 { container-name: --bar; --foo: bar; }
#t1 { color: red; }
@container --baz style(--foo: bar) { #t1 { color: green; } }

/* unset always matches, whether or not the container carries the property. */
#t2 { color: red; }
@container --root style(--foo: unset) { #t2 { color: green; } }

/* A var() in the query value reads the container's own custom properties. */
#c3 { --foo: baz; }
#t3 { color: red; }
@container style(--foo: var(--foo)) { #t3 { color: green; } }

/* One that still has no value after that makes the query false. */
#t4 { color: red; }
@container style(--foo: var(--nope)) { #t4 { color: green; } }

/* A style query that reads a real difference stays false. */
#t5 { color: red; }
@container style(--foo: qux) { #t5 { color: green; } }

/* Each item of a comma list names its own container. */
#o2 { container-name: --c2; --foo: qux; }
#o2 #i2 { --foo: baz; }
#t6 { color: red; }
@container style(--foo: qux), --c2 style(--foo: qux) { #t6 { color: green; } }

/* A condition that reads a size axis picks the container for its style feature too. */
#sz { container-type: inline-size; width: 200px; --foo: qux; }
#sz #in { --foo: baz; }
#t7 { color: red; }
@container (inline-size) and style(--foo: qux) { #t7 { color: green; } }
#t8 { color: red; }
@container style(--foo: qux) { #t8 { color: green; } }

/* A bare name asks only that an ancestor be a container with that name. */
#o5 { container-name: --c5; }
#t11 { color: red; }
@container --c5 { #t11 { color: green; } }
#t12 { color: red; }
@container --c6 { #t12 { color: green; } }

/* One invalid name drops the whole comma separated rule. */
#sz2 { container-type: inline-size; width: 100px; }
#t13 { color: red; }
@container #bad, (width > 1px) { #t13 { color: green; } }

/* A top level not opens a condition; it is not a container name. */
#t10 { color: red; }
@container not style(--foo: nope) { #t10 { color: green; } }

/* A name written in front of a comma list belongs to its first item. */
#o3 { container-name: --c3; --foo: qux; }
#o3 #i3 { --foo: baz; }
#t9 { color: red; }
@container --c3 style(--foo: qux), style(--foo: nope) { #t9 { color: green; } }
</style></head><body>
<div id="c1"><div id="t1"></div></div>
<div id="t2"></div>
<div id="c3"><div id="t3"></div></div>
<div id="t4"></div>
<div id="t5"></div>
<div id="o2"><div id="i2"><div id="t6"></div></div></div>
<div id="sz"><div id="in"><div id="t7"></div><div id="t8"></div></div></div>
<div id="o3"><div id="i3"><div id="t9"></div></div></div>
<div id="t10"></div>
<div id="o5"><div id="t11"></div><div id="t12"></div></div>
<div id="sz2"><div id="t13"></div></div>
<script type="module">
requestAnimationFrame(() => {
  const color = (id: string): string => getComputedStyle(document.getElementById(id)!).color;
  const c1 = document.getElementById("c1") as HTMLElement;
  const before = color("t1");
  c1.style.containerName = "--baz";
  console.log("rename " + before + " " + color("t1"));
  console.log("unset " + color("t2"));
  console.log("var " + color("t3"));
  console.log("invalid " + color("t4"));
  console.log("mismatch " + color("t5"));
  console.log("comma " + color("t6"));
  console.log("mixed " + color("t7"));
  console.log("nearest " + color("t8"));
  console.log("first item " + color("t9"));
  console.log("not " + color("t10"));
  console.log("bare " + color("t11"));
  console.log("bare-miss " + color("t12"));
  console.log("invalid-list " + color("t13"));
});
</script>
</body></html>`;

const EXPECTED_LOG = [
  "rename rgb(255, 0, 0) rgb(0, 128, 0)",
  "unset rgb(0, 128, 0)",
  "var rgb(0, 128, 0)",
  "invalid rgb(255, 0, 0)",
  "mismatch rgb(255, 0, 0)",
  "comma rgb(0, 128, 0)",
  "mixed rgb(0, 128, 0)",
  "nearest rgb(255, 0, 0)",
  "first item rgb(0, 128, 0)",
  "not rgb(0, 128, 0)",
  "bare rgb(0, 128, 0)",
  "bare-miss rgb(255, 0, 0)",
  "invalid-list rgb(255, 0, 0)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-style-queries-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
check(`log lines (${EXPECTED_LOG.length})`, got.length === EXPECTED_LOG.length,
  `got ${got.length}: ${JSON.stringify(got.slice(EXPECTED_LOG.length))}`);
const n = Math.min(got.length, EXPECTED_LOG.length);
for (let i = 0; i < n; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
