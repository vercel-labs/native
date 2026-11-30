// A dialog's focusing steps: show() and showModal() focus the first descendant with an autofocus
// attribute, else the first focusable descendant, else the dialog itself; close() gives the focus
// back to where the dialog took it from, and leaves a focus the page moved out of the dialog.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-dialog-focus-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

const page = (title: string, body: string): string => `<!doctype html>
<title>${title}</title>
${HARNESS}
${body}`;

// showModal() focuses the autofocus descendant, and close() gives the focus back.
writeFileSync(join(root, "pages", "autofocus.html"), page("autofocus", `<button id="before">before</button>
<dialog id="d"><button id="a" autofocus>a</button><button id="b">b</button></dialog>
<script>
test(function () {
  var before = document.getElementById("before");
  before.focus();
  var d = document.getElementById("d");
  d.showModal();
  assert_equals(document.activeElement.id, "a", "the autofocus button took the focus");
  d.close();
  assert_equals(document.activeElement, before, "closing gave the focus back");
}, "a dialog focuses its autofocus element and gives the focus back");
</script>`));

// Without an autofocus the first focusable descendant takes the focus; without one at all, the
// dialog itself does.
writeFileSync(join(root, "pages", "fallbacks.html"), page("fallbacks", `<button id="before">before</button>
<dialog id="first"><div id="x" tabindex="0">x</div><button id="y">y</button></dialog>
<dialog id="keyboard"><button id="minus" tabindex="-1">minus</button><button id="plus" tabindex="0">plus</button></dialog>
<dialog id="minusonly"><button id="only" tabindex="-1">only</button></dialog>
<dialog id="empty"><p>text</p></dialog>
<script>
test(function () {
  document.getElementById("before").focus();
  var first = document.getElementById("first");
  first.showModal();
  assert_equals(document.activeElement.id, "x", "the first focusable descendant took the focus");
  first.close();
  var keyboard = document.getElementById("keyboard");
  keyboard.showModal();
  assert_equals(document.activeElement.id, "plus", "an element Tab reaches comes before one it cannot");
  keyboard.close();
  var minusonly = document.getElementById("minusonly");
  minusonly.showModal();
  assert_equals(document.activeElement.id, "only", "a tabindex -1 element still takes it when it is all there is");
  minusonly.close();
  var empty = document.getElementById("empty");
  empty.showModal();
  assert_equals(document.activeElement, empty, "the dialog itself took the focus");
  empty.close();
}, "a dialog falls back to its first focusable element, then to itself");
</script>`));

// show() runs the same steps as showModal().
writeFileSync(join(root, "pages", "show.html"), page("show", `<button id="before">before</button>
<dialog id="d"><button id="in">in</button></dialog>
<script>
test(function () {
  var before = document.getElementById("before");
  before.focus();
  var d = document.getElementById("d");
  d.show();
  assert_equals(document.activeElement.id, "in", "show() took the focus into the dialog");
  d.close();
  assert_equals(document.activeElement, before, "closing gave the focus back");
}, "show() focuses into the dialog too");
</script>`));

// A dialog that carries autofocus itself takes the focus, ahead of anything inside it.
writeFileSync(join(root, "pages", "dialog-autofocus.html"), page("dialog-autofocus", `<button id="before">before</button>
<dialog id="d" autofocus><button id="in">in</button></dialog>
<script>
test(function () {
  var before = document.getElementById("before");
  before.focus();
  var d = document.getElementById("d");
  d.showModal();
  assert_equals(document.activeElement, d, "the dialog itself took the focus");
  d.close();
  assert_equals(document.activeElement, before, "closing gave the focus back");
}, "a dialog's own autofocus names it");
</script>`));

// A focus the page moves outside the dialog is left there when the dialog closes.
writeFileSync(join(root, "pages", "outside.html"), page("outside", `<button id="before">before</button>
<button id="outside">outside</button>
<dialog id="d"><button id="in">in</button></dialog>
<script>
test(function () {
  document.getElementById("before").focus();
  var d = document.getElementById("d");
  d.show();
  document.getElementById("outside").focus();
  d.close();
  assert_equals(document.activeElement.id, "outside", "the focus outside the dialog stayed");
}, "closing leaves a focus the page moved outside the dialog");
</script>`));

// A later open runs the focusing steps again, autofocus included.
writeFileSync(join(root, "pages", "reopen.html"), page("reopen", `<dialog id="d"><button id="a" autofocus>a</button></dialog>
<script>
test(function () {
  var a = document.getElementById("a");
  var seen = 0;
  a.addEventListener("focus", function () { seen++; });
  var d = document.getElementById("d");
  d.showModal();
  d.close();
  d.showModal();
  assert_equals(document.activeElement, a, "the autofocus button took the focus again");
  assert_equals(seen, 2, "its focus event fired on each open");
  d.close();
}, "reopening a dialog focuses it again");
</script>`));

// A nested dialog gives the focus back to the element the outer dialog held.
writeFileSync(join(root, "pages", "nested.html"), page("nested", `<button id="before">before</button>
<dialog id="outer"><button id="o">o</button>
  <dialog id="inner"><button id="i">i</button></dialog>
</dialog>
<script>
test(function () {
  document.getElementById("before").focus();
  var outer = document.getElementById("outer");
  outer.showModal();
  assert_equals(document.activeElement.id, "o", "the outer dialog's button took the focus");
  var inner = document.getElementById("inner");
  inner.showModal();
  assert_equals(document.activeElement.id, "i", "the inner dialog's button took the focus");
  inner.close();
  assert_equals(document.activeElement.id, "o", "closing the inner dialog gave the focus back");
  outer.close();
  assert_equals(document.activeElement.id, "before", "closing the outer dialog gave it back too");
}, "nested dialogs give the focus back in turn");
</script>`));

// An inert dialog runs no focusing steps and takes no focus.
writeFileSync(join(root, "pages", "inert.html"), page("inert", `<button id="before">before</button>
<dialog id="d"><button id="a" autofocus>a</button></dialog>
<script>
test(function () {
  var before = document.getElementById("before");
  before.focus();
  var d = document.getElementById("d");
  d.inert = true;
  d.showModal();
  assert_equals(document.activeElement, before, "the focus stayed where it was");
  assert_equals(d.open, true, "the dialog is open all the same");
  d.close();
  assert_equals(document.activeElement, before, "closing it changed nothing");
}, "an inert dialog takes no focus");
</script>`));

const out = join(root, "results.json");
const r = spawnSync("node", ["compiler/cli.ts", "wpt", "run", "pages", "--jobs", "1", "--batch", "20", "--out", out], {
  encoding: "utf8",
  timeout: 2400000,
  env: { ...process.env, NATIVE_WPT: root },
});
if (r.status !== 0) {
  console.error(r.stdout + r.stderr);
  process.exit(1);
}

const results: { path: string; status: string; reason?: string }[] = JSON.parse(readFileSync(out, "utf8")).results;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
for (const name of ["autofocus", "fallbacks", "show", "outside", "reopen", "nested", "inert", "dialog-autofocus"]) {
  const got = results.find((x) => x.path === `pages/${name}.html`);
  check(`pages/${name}.html`, got !== undefined && got.status === "pass",
    got === undefined ? "missing" : `${got.status}: ${got.reason ?? ""}`);
}
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
