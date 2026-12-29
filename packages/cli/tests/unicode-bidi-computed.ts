// unicode-bidi computes to the keyword it was given, does not inherit, and is read and written
// through the CSSOM; the UA sheet isolates a <bdi>, a block element, an <output> and an element
// with a dir attribute, and gives a <bdo> `isolate-override`, as Chrome's does; an explicit `inherit` copies the
// parent's value while `unset` returns `normal`, an invalid value is ignored, and `all` leaves the
// property alone on both an authored declaration and a CSSOM write.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>unicode-bidi</title></head><body>
<span id="plain">x</span>
<bdi id="bdi">x</bdi>
<div id="block">x</div>
<p id="para">x</p>
<span id="dirRtl" dir="rtl">x</span>
<span id="dirLtr" dir="ltr">x</span>
<output id="output">x</output>
<bdo id="bdo">x</bdo>
<bdo id="bdoDir" dir="rtl">x</bdo>
<div id="blockAuthored" style="unicode-bidi: normal">x</div>
<div id="override" style="unicode-bidi: bidi-override">x</div>
<div id="parent" style="unicode-bidi: plaintext"><span id="child">x</span></div>
<div id="inheritParent" style="unicode-bidi: plaintext"><span id="inherit" style="unicode-bidi: inherit">x</span></div>
<div id="unsetParent" style="unicode-bidi: plaintext"><span id="unset" style="unicode-bidi: unset">x</span></div>
<span id="bad" style="unicode-bidi: sideways">x</span>
<div id="scripted" style="unicode-bidi: embed">x</div>
<div id="allAuthored" style="text-transform: uppercase; unicode-bidi: embed; all: initial">x</div>
<div id="allScripted">x</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const value = (id: string): string => getComputedStyle(document.getElementById(id)!).unicodeBidi;
log("plain " + value("plain"));
log("bdi " + value("bdi"));
for (const id of ["block", "para", "dirRtl", "dirLtr", "output", "bdo", "bdoDir", "blockAuthored"]) {
  log(id + " " + value(id));
}
log("override " + value("override"));
log("child " + value("child"));
log("inherit " + value("inherit"));
log("unset " + value("unset"));
log("invalid " + value("bad"));
const scripted = document.getElementById("scripted") as HTMLElement;
log("before " + value("scripted"));
scripted.style.unicodeBidi = "isolate-override";
log("written " + value("scripted") + " " + scripted.style.getPropertyValue("unicode-bidi"));
log("longhand " + getComputedStyle(scripted).getPropertyValue("unicode-bidi"));
const allAuthored = document.getElementById("allAuthored") as HTMLElement;
log("allAuthored " + value("allAuthored") + " " + getComputedStyle(allAuthored).textTransform);
const allScripted = document.getElementById("allScripted") as HTMLElement;
allScripted.style.textTransform = "uppercase";
allScripted.style.unicodeBidi = "embed";
allScripted.style.setProperty("all", "initial");
log("allScripted " + value("allScripted") + " " + getComputedStyle(allScripted).textTransform);
`;

const EXPECTED_LOG = [
  "plain normal",
  "bdi isolate",
  // Chrome's UA sheet isolates a block element, an element with a dir attribute and an <output>
  // too, and a <bdo> is isolate-override whether or not it carries a dir; an author value wins.
  "block isolate",
  "para isolate",
  "dirRtl isolate",
  "dirLtr isolate",
  "output isolate",
  "bdo isolate-override",
  "bdoDir isolate-override",
  "blockAuthored normal",
  "override bidi-override",
  // unicode-bidi is not inherited: a child that doesn't set its own value starts at normal, not
  // at the parent's plaintext.
  "child normal",
  // An explicit inherit copies the parent value; unset on this non-inherited property is normal.
  "inherit plaintext",
  "unset normal",
  // An unsupported value is dropped, so the element starts at the initial normal.
  "invalid normal",
  "before embed",
  "written isolate-override isolate-override",
  "longhand isolate-override",
  // `all: initial` leaves unicode-bidi alone (it is one of the two properties `all` doesn't reset)
  // while an ordinary property, here text-transform, resets to its initial none.
  "allAuthored embed none",
  // The same exception holds for a CSSOM write of all.
  "allScripted embed none",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-unicode-bidi-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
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
