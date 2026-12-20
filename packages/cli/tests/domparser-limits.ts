// DOMParser: an internal-subset entity bomb gets the parsererror document instead of expanding
// without end, a plain entity still expands, an autofocus inside a parsed document never takes
// focus from the page, and a document nested past the parser's depth limit is refused (a parsed
// document is never deep enough to exhaust the stack of the walks over it).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=200"></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const parser = new DOMParser();
const bomb = '<!DOCTYPE lolz [<!ENTITY lol "lol">' +
  '<!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">' +
  '<!ENTITY lol2 "&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;&lol1;">' +
  '<!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">' +
  '<!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">' +
  '<!ENTITY lol5 "&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;&lol4;">' +
  '<!ENTITY lol6 "&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;&lol5;">' +
  '<!ENTITY lol7 "&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;&lol6;">' +
  '<!ENTITY lol8 "&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;&lol7;">' +
  '<!ENTITY lol9 "&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;&lol8;">' +
  ']><root>&lol9;</root>';
const bombDoc = parser.parseFromString(bomb, "application/xml");
console.log("bomb parsererror=" + (bombDoc.documentElement.localName === "parsererror"));

const plain = '<!DOCTYPE d [<!ENTITY greet "hello">]><root>&greet; world</root>';
const plainDoc = parser.parseFromString(plain, "application/xml");
console.log("plain expanded=" + (plainDoc.documentElement.textContent === "hello world"));

// Chrome's XML parser accepts a document nested 4,096 elements deep and refuses one nested
// about 5,000 with "Excessive node nesting". A deep document used to be built and then stamped
// recursively, which ran the native stack out; the parser now stops at the depth Chrome accepts,
// and every walk over the document it does build (getElementById, querySelector, textContent,
// cloneNode, XMLSerializer, removal) has to take its depth.
function repeatTag(tag: string, n: number): string {
  let s = tag;
  while (s.length < tag.length * n) s = s + s;
  return s.slice(0, tag.length * n);
}
// A document of n open elements: a root, n - 2 plain elements, and a leaf with an id.
function deepXml(n: number): string {
  return "<root>" + repeatTag("<a>", n - 2) + '<a id="leaf">x</a>' + repeatTag("</a>", n - 2) + "</root>";
}
const atLimit = parser.parseFromString(deepXml(4096), "application/xml");
console.log("4096 open elements ok=" + (atLimit.documentElement.localName === "root"));
const over = parser.parseFromString(deepXml(5000), "application/xml");
console.log("5000 open elements parsererror=" + (over.documentElement.localName === "parsererror"));
console.log("depth message=" + (over.documentElement.textContent.indexOf("Excessive node nesting") >= 0));
const deep50 = parser.parseFromString(deepXml(50000), "application/xml");
console.log("50k deep parsererror=" + (deep50.documentElement.localName === "parsererror"));
const deep200 = parser.parseFromString(deepXml(200000), "application/xml");
console.log("200k deep parsererror=" + (deep200.documentElement.localName === "parsererror"));

// Every walk a script takes over the deepest document the parser builds.
const leaf = atLimit.getElementById("leaf");
console.log("walk getElementById=" + (leaf !== null && leaf.textContent === "x"));
const match = atLimit.querySelector("a a");
console.log("walk querySelector=" + (match !== null));
console.log("walk textContent=" + (atLimit.documentElement.textContent === "x"));
const clone = atLimit.documentElement.cloneNode(true) as any;
console.log("walk cloneNode=" + (clone !== null && clone.localName === "root"));
const xml = new XMLSerializer().serializeToString(atLimit);
console.log("walk XMLSerializer=" + (xml.length > 4096));
let removed = 0;
if (leaf !== null && leaf.parentNode !== null) {
  leaf.parentNode.removeChild(leaf);
  removed = atLimit.getElementById("leaf") === null ? 1 : 0;
}
console.log("walk remove=" + (removed === 1));

try {
  const inert = parser.parseFromString('<html><body><input id="x" autofocus></body></html>', "text/html");
  const input = inert.getElementById("x");
  console.log("inert input=" + (input === null ? "null" : "found"));
  if (input !== null) input.setAttribute("autofocus", "autofocus");
  const active = document.activeElement;
  console.log("active=" + (active === null ? "null" : active.localName));
  console.log("inert autofocus does not take focus=" + (active !== input));
} catch (e) {
  console.log("inert section threw " + (e instanceof Error ? e.message : String(e)));
}
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-domparser-limits-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
check("an entity bomb gets the parsererror document", r.stdout.includes("bomb parsererror=true"));
check("a plain entity still expands", r.stdout.includes("plain expanded=true"));
check("a document 4,096 elements deep parses", r.stdout.includes("4096 open elements ok=true"));
check("a document 5,000 elements deep gets the parsererror document", r.stdout.includes("5000 open elements parsererror=true"));
check("the depth parsererror says Excessive node nesting", r.stdout.includes("depth message=true"));
check("getElementById walks the deepest parsed document", r.stdout.includes("walk getElementById=true"));
check("querySelector walks the deepest parsed document", r.stdout.includes("walk querySelector=true"));
check("textContent walks the deepest parsed document", r.stdout.includes("walk textContent=true"));
check("cloneNode walks the deepest parsed document", r.stdout.includes("walk cloneNode=true"));
check("XMLSerializer walks the deepest parsed document", r.stdout.includes("walk XMLSerializer=true"));
check("removal walks the deepest parsed document", r.stdout.includes("walk remove=true"));
check("a 50,000-deep document gets the parsererror document", r.stdout.includes("50k deep parsererror=true"),
  r.stdout.split("\n").filter((l) => /50k/i.test(l)).join(" | "));
check("a 200,000-deep document gets the parsererror document", r.stdout.includes("200k deep parsererror=true"),
  r.stdout.split("\n").filter((l) => /200k/i.test(l)).join(" | "));
check("autofocus in a parsed document does not take focus", r.stdout.includes("inert autofocus does not take focus=true"),
  r.stdout.split("\n").filter((l) => /inert|active/i.test(l)).join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
