// Node.textContent, as the DOM and HTML standards define it: CharacterData (Text, a CDATA
// section, a comment and a processing instruction) is its data, an Element and a
// DocumentFragment give the text of their Text descendants and nothing else, a Document and a
// DocumentType have none, and a <template>'s content is a tree of its own.
//   npm test
//   node tests/suite.ts text-content

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
</style></head><body>
<p id="p">a<span>b</span>c</p>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
// A log line says "null" for null and quotes a string, so an empty string and a missing one read
// differently.
const show = (v: any): string => v === null ? "null" : JSON.stringify(String(v));

// An element's text is its Text descendants': a comment and a processing instruction are none.
const el = document.createElement("div");
el.appendChild(document.createComment(" abc "));
el.appendChild(document.createTextNode("\\tDEF\\t"));
el.appendChild(document.createProcessingInstruction("x", " ghi "));
log("element " + show(el.textContent));

const outer = document.createElement("div");
const inner = document.createElement("div");
outer.appendChild(inner);
inner.appendChild(document.createComment(" abc "));
inner.appendChild(document.createTextNode("\\tDEF\\t"));
inner.appendChild(document.createProcessingInstruction("x", " ghi "));
log("descendants " + show(outer.textContent));

// The text the build kept as the element's own is its content too.
log("parsed " + show((document.getElementById("p") as HTMLElement).textContent));

const df = document.createDocumentFragment();
df.appendChild(document.createComment(" abc "));
df.appendChild(document.createTextNode("\\tDEF\\t"));
df.appendChild(document.createProcessingInstruction("x", " ghi "));
log("fragment " + show(df.textContent));

// A document and a doc type have no text, and writing theirs does nothing.
const root = document.documentElement;
log("document " + show(document.textContent));
document.textContent = "a";
log("document set " + show(document.textContent) + " " + String(document.documentElement === root));

const doctype = document.doctype as DocumentType;
log("doctype " + show(doctype.textContent));
doctype.textContent = "b";
log("doctype set " + show(doctype.textContent) + " " + doctype.name);

// CharacterData is its data, whichever kind it is.
const text = document.createTextNode("abc");
text.textContent = "def";
log("text " + text.textContent + " " + text.data);

const comment = document.createComment("abc");
comment.textContent = "def";
log("comment " + comment.textContent + " " + comment.data);

const pi = document.createProcessingInstruction("x", "abc");
pi.textContent = "def";
log("pi " + pi.textContent + " " + pi.data + " " + pi.target);

// A CDATA section is CharacterData too, in a document made for XML.
const xml = document.implementation.createDocument("", "root", null);
const cdata = xml.createCDATASection("abc");
log("cdata " + show(cdata.textContent));
cdata.textContent = "def";
log("cdata set " + show(cdata.textContent) + " " + cdata.data);
xml.documentElement.appendChild(cdata);
log("cdata in tree " + show(xml.documentElement.textContent));

// A template's content is a tree of its own: the element's text is its own children's, which
// the content isn't, and writing the element's text leaves the content alone.
const t = document.createElement("template") as HTMLTemplateElement;
t.innerHTML = "<b>hi</b>";
log("template " + show(t.textContent) + " " + show(t.content.textContent));
t.textContent = "x";
log("template set " + show(t.textContent) + " " + show(t.content.textContent) + " " +
  t.innerHTML + " " + String(t.childNodes.length));

// Assigning a number, and null, as an element's text.
const num = document.createElement("div");
num.textContent = 42;
log("number " + show(num.textContent) + " " + String(num.childNodes.length) + " " +
  String(num.firstChild instanceof Text));

const nil = document.createElement("div");
nil.appendChild(document.createTextNode(""));
nil.textContent = null;
log("null " + show(nil.textContent) + " " + String(nil.firstChild === null));

// §4.4 sends a CharacterData assignment through replace data, so a live range endpoint inside
// the data that was replaced moves to the start of the replacement instead of keeping an offset
// the new data may not have.
const rangeText = document.createTextNode("abcd");
const textRange = document.createRange();
textRange.setStart(rangeText, 3);
textRange.collapse(true);
rangeText.textContent = "x";
log("range text " + String(textRange.startOffset) + " " + String(textRange.endOffset) + " " +
  rangeText.data);

// A range spanning the replaced stretch collapses at the replacement's start: both endpoints
// were inside it.
const spanText = document.createTextNode("abcd");
const spanRange = document.createRange();
spanRange.setStart(spanText, 1);
spanRange.setEnd(spanText, 4);
spanText.textContent = "xy";
log("range span " + String(spanRange.startOffset) + " " + String(spanRange.endOffset) + " " +
  spanText.data);

const rangeComment = document.createComment("abcd");
const commentRange = document.createRange();
commentRange.setStart(rangeComment, 2);
commentRange.collapse(true);
rangeComment.textContent = "x";
log("range comment " + String(commentRange.startOffset) + " " + rangeComment.data);

const rangePi = document.createProcessingInstruction("x", "abcd");
const piRange = document.createRange();
piRange.setStart(rangePi, 3);
piRange.collapse(true);
rangePi.textContent = "x";
log("range pi " + String(piRange.startOffset) + " " + rangePi.data + " " + rangePi.target);

const rangeCdata = xml.createCDATASection("abcd");
const cdataRange = document.createRange();
cdataRange.setStart(rangeCdata, 2);
cdataRange.collapse(true);
rangeCdata.textContent = "x";
log("range cdata " + String(cdataRange.startOffset) + " " + rangeCdata.data);

// The replacement is a characterData mutation to an observer, as the data assignment is.
const rangeObserver = new MutationObserver(() => {});
rangeObserver.observe(rangeText, { characterData: true, characterDataOldValue: true });
rangeText.textContent = "yz";
const rangeRecords = rangeObserver.takeRecords();
rangeObserver.disconnect();
log("range record " + String(rangeRecords.length) + " " +
  (rangeRecords.length > 0 ? String(rangeRecords[0].type) + " " + String(rangeRecords[0].oldValue) : "-") +
  " " + rangeText.data);
`;

const EXPECTED_LOG = [
  'element "\\tDEF\\t"',
  'descendants "\\tDEF\\t"',
  'parsed "abc"',
  'fragment "\\tDEF\\t"',
  "document null",
  "document set null true",
  "doctype null",
  "doctype set null html",
  "text def def",
  "comment def def",
  "pi def def x",
  'cdata "abc"',
  'cdata set "def" def',
  'cdata in tree "def"',
  'template "" "hi"',
  'template set "x" "hi" <b>hi</b> 1',
  'number "42" 1 true',
  'null "" true',
  "range text 0 0 x",
  "range span 0 0 xy",
  "range comment 0 x",
  "range pi 0 x x",
  "range cdata 0 x",
  "range record 1 characterData x yz",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-text-content-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame" },
});
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
const want = EXPECTED_LOG;
check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got.slice(want.length))}`);
const n = Math.min(got.length, want.length);
for (let i = 0; i < n; i++) check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
