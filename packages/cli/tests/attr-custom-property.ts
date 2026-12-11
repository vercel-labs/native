// attr() inside a custom property is substituted where the property is declared, so a child that
// inherits it reads the declaring element's attribute, not its own; a value that cannot resolve
// drops the property, and an inline declaration reads the element's own attribute.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; }
  #p { --t: attr(data-x); }
  #c::before { content: var(--t); }
  #s { --u: attr(data-y); }
  #s::before { content: var(--u); }
  #m { --n: attr(data-missing); }
  #m::before { content: var(--n); }
  /* Reference elements declare and use the same property on themselves, so the check does not
     depend on how an untyped attr() spells its value. */
  #ref { --t: attr(data-x); }
  #ref::before { content: var(--t); }
  #sref { --u: attr(data-y); }
  #sref::before { content: var(--u); }
  /* An attr() in a fallback that is never used leaves the property alone. */
  #y { --y: 1px; --x: var(--y, attr(data-missing)); width: var(--x); }
  /* A typed attr() that cannot resolve makes the property guaranteed-invalid here, so the var()
     takes its own fallback instead of the parent's value. */
  #pp { --z: 50px; }
  #cc { --z: attr(data-missing type(<length>)); width: var(--z, 7px); }
  /* A property that reads a failing attr() through var() takes its fallback. */
  #d { --a: attr(data-missing type(<length>)); --b: var(--a, 5px); width: var(--b); }
</style></head><body>
<div id="p" data-x="'parent'"><div id="c" data-x="'child'">c</div></div>
<div id="s" data-y="'inline'">s</div>
<div id="m">m</div>
<div id="ref" data-x="'parent'">r</div>
<div id="sref" data-y="'inline'">r</div>
<div id="y">y</div><div id="d">d</div>
<div id="pp"><div id="cc">c</div></div>
<script>
  const before = (id: string): string => JSON.stringify(getComputedStyle(document.getElementById(id) as HTMLElement, "::before").content);
  console.log("inherited " + (before("c") === before("ref")));
  console.log("inline " + (before("s") === before("sref")));
  console.log("missing " + before("m"));
  console.log("unused " + String((document.getElementById("y") as HTMLElement).getBoundingClientRect().width));
  console.log("invalid " + String((document.getElementById("cc") as HTMLElement).getBoundingClientRect().width));
  console.log("chain " + String((document.getElementById("d") as HTMLElement).getBoundingClientRect().width));
</script>
</body></html>`;

const EXPECTED_LOG = [
  // The child's own data-x is ignored: the property was declared on #p.
  // The child's own data-x is ignored: its value is the one the declaring element's attr() took,
  // whichever way an untyped attr() spells it (Chrome: "'parent'" and "'inline'").
  "inherited true",
  "inline true",
  // No attribute, no fallback: the custom property is invalid and content is unset.
  // A missing untyped attr() is the empty string, so the custom property is valid and empty.
  "missing " + JSON.stringify('""'),
  // The unused fallback leaves --x as 1px; the failing typed attr() leaves --z invalid so the
  // var() takes 7px rather than the parent's 50px.
  "unused 1",
  "invalid 7",
  // --a is invalid, so --b's var() fallback gives 5px.
  "chain 5",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-attr-custom-"));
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
