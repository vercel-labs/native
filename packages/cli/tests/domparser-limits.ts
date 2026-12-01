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

// Chrome's XML parser is libxml2, which refuses a document nested past 256 open elements with
// "Excessive depth in document: 256 use XML_PARSE_HUGE option". A deep document used to be built
// and then stamped recursively, which ran the native stack out; it is now refused before any of
// the tree exists.
function repeatTag(tag: string, n: number): string {
  let s = tag;
  while (s.length < tag.length * n) s = s + s;
  return s.slice(0, tag.length * n);
}
function deepXml(n: number): string { return "<root>" + repeatTag("<a>", n) + repeatTag("</a>", n) + "</root>"; }
const atLimit = parser.parseFromString(deepXml(255), "application/xml");
console.log("256 open elements ok=" + (atLimit.documentElement.localName === "root"));
const over = parser.parseFromString(deepXml(256), "application/xml");
console.log("257 open elements parsererror=" + (over.documentElement.localName === "parsererror"));
console.log("depth message=" + (over.documentElement.textContent.indexOf("Excessive depth in document: 256 use XML_PARSE_HUGE option") >= 0));
const deep50 = parser.parseFromString(deepXml(50000), "application/xml");
console.log("50k deep parsererror=" + (deep50.documentElement.localName === "parsererror"));
const deep200 = parser.parseFromString(deepXml(200000), "application/xml");
console.log("200k deep parsererror=" + (deep200.documentElement.localName === "parsererror"));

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
check("a document just under the depth limit parses", r.stdout.includes("256 open elements ok=true"));
check("a document past the depth limit gets the parsererror document", r.stdout.includes("257 open elements parsererror=true"));
check("the depth parsererror names the limit", r.stdout.includes("depth message=true"));
check("a 50,000-deep document gets the parsererror document", r.stdout.includes("50k deep parsererror=true"),
  r.stdout.split("\n").filter((l) => /50k/i.test(l)).join(" | "));
check("a 200,000-deep document gets the parsererror document", r.stdout.includes("200k deep parsererror=true"),
  r.stdout.split("\n").filter((l) => /200k/i.test(l)).join(" | "));
check("autofocus in a parsed document does not take focus", r.stdout.includes("inert autofocus does not take focus=true"),
  r.stdout.split("\n").filter((l) => /inert|active/i.test(l)).join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
