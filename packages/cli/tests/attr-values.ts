// attr() in a property's value: the attribute's text stands for the value at computed-value time,
// checked against the type the reference gives, with a fallback when the attribute is missing.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; }
  #typed { width: attr(data-w type(<length>)); }
  #fallback { width: attr(data-missing, 30px); }
  #typed-fallback { width: attr(data-missing type(<length>), 40px); }
  #unit { width: attr(data-n px); }
  #plain::before { content: attr(data-x); }
  #wrong-type { width: attr(data-word type(<length>), 50px); }
  #color { color: attr(data-c type(<color>)); }
  #cols { columns: attr(data-n number); }
</style></head><body>
<div id="typed" data-w="100px"></div>
<div id="fallback"></div>
<div id="typed-fallback"></div>
<div id="unit" data-n="70"></div>
<div id="plain" data-x="hello"></div>
<div id="wrong-type" data-word="wide"></div>
<div id="color" data-c="rgb(0, 128, 0)">x</div>
<div id="cols" data-n="3"></div>
<script>
  const w = (id: string): string => String((document.getElementById(id) as HTMLElement).getBoundingClientRect().width);
  console.log("widths " + w("typed") + " " + w("fallback") + " " + w("typed-fallback") + " " + w("unit") + " " + w("wrong-type"));
  console.log("content " + JSON.stringify(getComputedStyle(document.getElementById("plain") as HTMLElement, "::before").content));
  console.log("columns " + getComputedStyle(document.getElementById("cols") as HTMLElement).columnCount);
  console.log("color " + getComputedStyle(document.getElementById("color") as HTMLElement).color);
  // An inline declaration written through the CSSOM takes attr() too, and reads it back as written.
  const inline = document.createElement("div") as HTMLElement;
  inline.setAttribute("data-w", "90px");
  document.body.appendChild(inline);
  inline.style.width = "attr(data-w type(<length>))";
  console.log("inline " + inline.style.width + " " + String(inline.getBoundingClientRect().width));
</script>
</body></html>`;

const EXPECTED_LOG = [
  // 100px from the attribute, 30px and 40px from the fallbacks, 70px from the px unit, 80px
  // untyped, and 50px because "wide" is not a length.
  "widths 100 30 40 70 50",
  // An untyped attr() is a string token, so content gets the attribute's text quoted.
  'content "\\"hello\\""',
  "columns 3",
  "color rgb(0, 128, 0)",
  'inline attr(data-w type(<length>)) 90',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-attr-values-"));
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
