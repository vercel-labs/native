// The focus fixup rule runs before the first selector a page matches after the focused element is
// hidden, whichever selector API makes that match. Each read below is the first one after the
// hiding style change: Element.matches() with a selector that reaches the focus through an `of S`
// filter or a complex :not() argument (Selectors 4 §4.3, §14.3.1), and the querySelector family of
// a Document, a DocumentFragment and a ShadowRoot (DOM §4.2.6 ParentNode).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>focus-fixup-queries</title></head><body>
<div id="wrapper"><input id="input"></div>
<div id="host"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const input = document.getElementById("input") as HTMLElement;
const wrapper = document.getElementById("wrapper") as HTMLElement;
const host = document.getElementById("host") as HTMLElement;
const shadow = host.attachShadow({ mode: "open" });
const sinput = document.createElement("input");
sinput.id = "sinput";
shadow.appendChild(sinput);
const tpl = document.createElement("template");
tpl.innerHTML = "<div><span id='fs'></span></div>";
const fragment = tpl.content;
const active = (): string => {
  const a = document.activeElement;
  return a === null ? "null" : (a.id !== "" ? a.id : a.tagName.toLowerCase());
};
// The focus moves back into a rendered control before each case hides it again, so every read
// below starts from a live focus that a style change has just made unrenderable.
const refocus = (): void => {
  wrapper.style.display = "block";
  input.focus();
};
const refocusShadow = (): void => {
  sinput.style.display = "block";
  sinput.focus();
};
refocus();
log("control " + (document.querySelector(":focus") === input) + " " + document.querySelectorAll(":focus").length + " " + active());

wrapper.style.display = "none";
log("matches-not " + input.matches(":not(body :focus)") + " " + active());

refocus();
wrapper.style.display = "none";
log("matches-nth " + input.matches(":nth-child(1 of :focus)") + " " + active());

refocus();
wrapper.style.display = "none";
const docOne = document.querySelector(":focus");
log("document-one " + (docOne === null ? "null" : (docOne as HTMLElement).id) + " " + active());

refocus();
wrapper.style.display = "none";
log("document-all " + document.querySelectorAll(":focus").length + " " + active());

refocusShadow();
sinput.style.display = "none";
const shadowOne = shadow.querySelector(":focus");
log("shadow-one " + (shadowOne === null ? "null" : (shadowOne as HTMLElement).id) + " " + active());

refocusShadow();
sinput.style.display = "none";
log("shadow-all " + shadow.querySelectorAll(":focus").length + " " + active());

refocus();
wrapper.style.display = "none";
const fragOne = fragment.querySelector(":focus");
log("fragment-one " + (fragOne === null ? "null" : (fragOne as HTMLElement).id) + " " + active());

refocus();
wrapper.style.display = "none";
log("fragment-all " + fragment.querySelectorAll(":focus").length + " " + active());

refocus();
log("shown " + input.matches(":focus") + " " + active());
`;

const EXPECTED_LOG = [
  "control true 1 input",
  "matches-not true body",
  "matches-nth false body",
  "document-one null body",
  "document-all 0 body",
  "shadow-one null body",
  "shadow-all 0 body",
  "fragment-one null body",
  "fragment-all 0 body",
  "shown true input",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-focus-fixup-queries-"));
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
