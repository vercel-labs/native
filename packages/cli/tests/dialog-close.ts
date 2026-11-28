// A dialog's close(): the steps stop when the dialog is not open, the return value is a DOMString
// that close() writes without running a script's setter, and the close event is queued, trusted
// and neither bubbling nor cancelable.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-dialog-close-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

const page = (title: string, body: string): string => `<!doctype html>
<title>${title}</title>
${HARNESS}
${body}`;

// close() on a dialog that is not open does nothing, the argument included.
writeFileSync(join(root, "pages", "closed.html"), page("closed", `<dialog id="d"></dialog>
<script>
test(function () {
  var d = document.getElementById("d");
  d.close("closedialog");
  assert_equals(d.returnValue, "", "the return value did not move");
  assert_false(d.hasAttribute("open"), "the dialog is still closed");
}, "close() on a closed dialog aborts the steps");
</script>`));

// The return value is a DOMString: null spells "null" and a number its digits.
writeFileSync(join(root, "pages", "return-value.html"), page("return-value", `<dialog id="d"></dialog>
<script>
test(function () {
  var d = document.getElementById("d");
  assert_equals(d.returnValue, "", "a dialog starts with no return value");
  d.returnValue = null;
  assert_equals(d.returnValue, "null", "null spells null");
  d.returnValue = 7;
  assert_equals(d.returnValue, "7", "a number spells its digits");
  d.show();
  d.close("from close");
  assert_equals(d.returnValue, "from close", "close() sets it");
  d.show();
  d.close();
  assert_equals(d.returnValue, "from close", "close() without an argument leaves it");
}, "the return value is a DOMString");
</script>`));

// A dialog that leaves the document leaves the top layer and stays open.
writeFileSync(join(root, "pages", "removed.html"), page("removed", `<dialog id="d"><button id="b">b</button></dialog>
<script>
test(function () {
  var d = document.getElementById("d");
  var parent = d.parentNode;
  d.showModal();
  assert_true(d.isModal, "the dialog is modal");
  d.remove();
  assert_true(d.open, "the removed dialog is still open");
  assert_false(d.isModal, "the removed dialog is not modal");
  parent.appendChild(d);
  assert_false(d.isModal, "re-added, it stays out of the top layer");
  assert_equals(getComputedStyle(d).display, "block", "an open dialog shows in the flow");
  d.close();
}, "a dialog that leaves the document leaves the top layer");
</script>`));

// The close event is queued, trusted, and neither bubbling nor cancelable.
writeFileSync(join(root, "pages", "close-event.html"), page("close-event", `<dialog id="d"></dialog>
<script>
var t = async_test("the close event is queued, trusted and plain");
var d = document.getElementById("d");
var queued = false;
d.addEventListener("close", t.step_func_done(function (e) {
  assert_true(queued, "the event was queued behind the call");
  assert_true(e.isTrusted, "the event is trusted");
  assert_false(e.bubbles, "the event does not bubble");
  assert_false(e.cancelable, "the event is not cancelable");
}));
d.show();
t.step(function () {
  d.close();
  queued = true;
});
</script>`));

// A dialog moved to another parent with moveBefore() stays modal, keeps the focus and its place
// on the top layer: the move carries the state of the subtree it moves.
writeFileSync(join(root, "pages", "moved.html"), page("moved", `<div id="a"><dialog id="d"><button id="b">b</button></dialog></div>
<div id="c"></div>
<script>
test(function () {
  var d = document.getElementById("d");
  d.showModal();
  assert_equals(document.activeElement.id, "b", "the dialog's button took the focus");
  document.getElementById("c").moveBefore(d, null);
  assert_true(d.isModal, "the moved dialog is still modal");
  assert_equals(document.activeElement.id, "b", "the focus stayed with it");
  d.close();
}, "a moved dialog stays on the top layer");
</script>`));

// Closing gives the focus back even when it is inside a shadow tree of a descendant.
writeFileSync(join(root, "pages", "shadow-close.html"), page("shadow close", `<button id="before">before</button>
<dialog id="d"><div id="host"></div></dialog>
<script>
test(function () {
  var host = document.getElementById("host");
  var root = host.attachShadow({ mode: "open" });
  var button = document.createElement("button");
  button.textContent = "in";
  root.appendChild(button);
  var before = document.getElementById("before");
  before.focus();
  var d = document.getElementById("d");
  d.showModal();
  button.focus();
  d.close();
  assert_equals(document.activeElement, before, "the focus came back to the page");
}, "closing gives the focus back from a shadow tree");
</script>`));

const out = join(root, "results.json");
const r = spawnSync("node", ["compiler/cli.ts", "wpt", "run", "pages", "--jobs", "1", "--batch", "10", "--out", out], {
  encoding: "utf8",
  timeout: 1800000,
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
for (const name of ["closed", "return-value", "close-event", "removed", "moved", "shadow-close"]) {
  const got = results.find((x) => x.path === `pages/${name}.html`);
  check(`pages/${name}.html`, got !== undefined && got.status === "pass",
    got === undefined ? "missing" : `${got.status}: ${got.reason ?? ""}`);
}
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
