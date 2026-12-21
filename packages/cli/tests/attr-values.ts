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
  #str-raw::before { content: attr(data-r raw-string); }
  #str-typed::before { content: attr(data-r type(<string>)); }
  #str-bare::before { content: attr(data-r string); }
  #miss::before { content: attr(data-missing); }
  #multi::before { content: attr(data-ml); }
  #missfb::before { content: attr(data-missing, "fb"); }
  #q-typed::before { content: attr(data-q type(<string>)); }
  #u-typed::before { content: attr(data-u type(<string>)); }
  #b-fb::before { content: attr(data-b string, "fb"); }
  #b-nofb::before { content: attr(data-b string); }
  #fb-fb { font-family: attr(data-x string, serif); }
  #fb-nofb { font-family: attr(data-x string); }
  #ctrl-serif { font-family: serif; }
  #r-raw-q::before { content: attr(data-q raw-string); }
  #r-raw-u::before { content: attr(data-u raw-string); }
</style></head><body>
<div id="typed" data-w="100px"></div>
<div id="fallback"></div>
<div id="typed-fallback"></div>
<div id="unit" data-n="70"></div>
<div id="plain" data-x="hello"></div>
<div id="wrong-type" data-word="wide"></div>
<div id="color" data-c="rgb(0, 128, 0)">x</div>
<div id="cols" data-n="3"></div>
<div id="str-raw" data-r="abc"></div>
<div id="str-typed" data-r="abc"></div>
<div id="str-bare" data-r="abc"></div>
<div id="miss"></div><div id="multi" data-ml="a&#10;b"></div><div id="missfb"></div>
<div id="q-typed" data-q="'abc'">q</div>
<div id="u-typed" data-u="abc">u</div>
<div id="b-fb" data-b="abc">b</div>
<div id="b-nofb" data-b="abc">b</div>
<div id="fb-fb" data-x="abc">f</div>
<div id="fb-nofb" data-x="abc">f</div>
<div id="ctrl-serif">f</div>
<div id="r-raw-q" data-q="'abc'">r</div>
<div id="r-raw-u" data-u="abc">r</div>
<div id="init"></div>
<script>
  const w = (id: string): string => String((document.getElementById(id) as HTMLElement).getBoundingClientRect().width);
  console.log("widths " + w("typed") + " " + w("fallback") + " " + w("typed-fallback") + " " + w("unit") + " " + w("wrong-type"));
  console.log("content " + JSON.stringify(getComputedStyle(document.getElementById("plain") as HTMLElement, "::before").content));
  console.log("columns " + getComputedStyle(document.getElementById("cols") as HTMLElement).columnCount);
  const before = (id: string): string => JSON.stringify(getComputedStyle(document.getElementById(id) as HTMLElement, "::before").content);
  console.log("strings " + before("str-raw") + " " + before("str-typed") + " " + before("str-bare"));
  console.log("defaulting " + before("miss") + " " + before("multi") + " " + before("missfb"));
  const val = (id: string, prop: string, pseudo?: string): string =>
    getComputedStyle(document.getElementById(id) as HTMLElement, pseudo === undefined ? null : pseudo).getPropertyValue(prop);
  console.log("typed-string " + JSON.stringify(val("q-typed", "content", "::before")) + " " + JSON.stringify(val("u-typed", "content", "::before")));
  console.log("bare-string " + JSON.stringify(val("b-fb", "content", "::before")) + " " + JSON.stringify(val("b-nofb", "content", "::before")) + " " +
    (val("fb-fb", "font-family") === val("ctrl-serif", "font-family")) + " " + (val("fb-nofb", "font-family") === val("init", "font-family")));
  const rawQ = val("r-raw-q", "content", "::before");
  console.log("raw-string " + (rawQ === '"' + "'abc'" + '"') + " " + (val("r-raw-u", "content", "::before") === '"abc"'));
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
  // raw-string and type(<string>) read the text as a string; a bare `string` does not become text
  // (an unset content reads back as `normal` here, where Chrome reports `none`).
  'strings "\\"abc\\"" "normal" "normal"',
  // A missing attribute with no fallback is the empty string; a line break is escaped into one
  // string; a fallback is used when the attribute is missing.
  "defaulting " + JSON.stringify('""') + " " + JSON.stringify('"a\\a b"') + " " + JSON.stringify('"fb"'),
  // type(<string>) parses the attribute text as a string, so a quoted attribute fits and an
  // unquoted one does not.
  'typed-string "\\"abc\\"" "normal"',
  // A bare `string` never fits: the fallback is taken, and with none the property is unset.
  'bare-string "\\"fb\\"" "normal" true true',
  // raw-string quotes the attribute's text as written.
  // raw-string quotes the attribute's text as written, so a single-quoted attribute keeps its quotes.
  "raw-string true true",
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
