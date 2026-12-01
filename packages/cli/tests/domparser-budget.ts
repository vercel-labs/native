// DOMParser: the entity budget belongs to the document, not to one text node — a reference split
// across many elements cannot reset it — and an autofocus element put into a parsed HTML document
// never moves the page's focus.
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
function repeatTag(tag: string, n: number): string {
  let s = tag;
  while (s.length < tag.length * n) s = s + s;
  return s.slice(0, tag.length * n);
}
const MB = 1024 * 1024;

// One reference expands to 1 MB, which is inside the budget on its own.
const one = parser.parseFromString('<!DOCTYPE d [<!ENTITY big "' + repeatTag("y", MB) + '">]><root><e>&big;</e></root>', "application/xml");
console.log("one entity under the budget ok=" + (one.documentElement.localName === "root"));

// Twelve references, each inside the budget, expand to 12 MB together: the document's budget, not
// a text node's, is what the expansion is held to.
const split = parser.parseFromString('<!DOCTYPE d [<!ENTITY big "' + repeatTag("x", MB) + '">]><root>' + repeatTag("<e>&big;</e>", 12) + '</root>', "application/xml");
console.log("twelve references parse=" + (split.documentElement.localName === "root"));

// A real bomb is refused as an entity that grew too big, as Chrome's parser refuses it.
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
console.log("bomb message=" + (bombDoc.documentElement.textContent.indexOf("Entity too big") >= 0));

// An autofocus element inserted into a parsed HTML document is that document's, not the page's.
const parsed = parser.parseFromString('<html><body><p id="host"></p></body></html>', "text/html");
const host = parsed.getElementById("host");
let parsedInput: any = null;
if (host !== null) {
  parsedInput = parsed.createElement("input");
  parsedInput.setAttribute("autofocus", "autofocus");
  host.appendChild(parsedInput);
}
requestAnimationFrame(function () {
  const active = document.activeElement;
  console.log("page active after the flush=" + (active === null ? "null" : String(active.localName)));
  console.log("parsed autofocus did not take the page's focus=" + (active !== parsedInput));
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-domparser-budget-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
check("one entity under the budget parses", r.stdout.includes("one entity under the budget ok=true"),
  r.stdout.split("\n").filter((l) => /budget|entity/i.test(l)).join(" | "));
check("twelve 1 MB references parse", r.stdout.includes("twelve references parse=true"),
  r.stdout.split("\n").filter((l) => /twelve|reference/i.test(l)).join(" | "));
check("an entity bomb is refused as Entity too big", r.stdout.includes("bomb parsererror=true") && r.stdout.includes("bomb message=true"),
  r.stdout.split("\n").filter((l) => /bomb/i.test(l)).join(" | "));

check("autofocus in a parsed document does not take the page's focus", r.stdout.includes("parsed autofocus did not take the page's focus=true"),
  r.stdout.split("\n").filter((l) => /active|autofocus/i.test(l)).join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
