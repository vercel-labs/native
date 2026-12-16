// A WPT page may define a global `function reset()` — css-scroll-snap/scroll-padding-focus.html
// does. The runner's page reset must not call that function: resetPage() has to reach the window's
// own reset even when the previous page's script shadowed it, or the next page in the batch runs
// the page's script against a document that is already gone and the runner dies.
//   node tests/wpt-page-reset-name.ts

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-wpt-reset-name-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "a"));
mkdirSync(join(root, "b"));
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

// The first page shadows window.reset with its own global function, as the scroll-snap test does,
// and that function reads an element that is gone by the time the next page resets the window.
writeFileSync(join(root, "a", "page.html"), `<!doctype html>
<title>a</title>
<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>
<script>
function reset() { document.getElementById("gone").focus(); }
test(function () { assert_true(true, "first page"); }, "first page test");
</script>`);
writeFileSync(join(root, "b", "page.html"), `<!doctype html>
<title>b</title>
<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>
<script>
test(function () { assert_true(true, "second page"); }, "second page test");
</script>`);

const out = join(root, "results.json");
const r = spawnSync("node", ["compiler/cli.ts", "wpt", "run", "a", "b", "--jobs", "1", "--batch", "10", "--out", out], {
  encoding: "utf8",
  timeout: 600000,
  env: { ...process.env, NATIVE_WPT: root },
});
if (r.status !== 0) {
  console.error(r.stdout + r.stderr);
  process.exit(1);
}
const results = JSON.parse(readFileSync(out, "utf8")).results;
const first = results.find((x: { path: string }) => x.path === "a/page.html");
const second = results.find((x: { path: string }) => x.path === "b/page.html");
const ok = first?.status === "pass" && second?.status === "pass";
console.log(`${ok ? "ok  " : "FAIL"} a page's global reset() does not replace the runner's page reset`);
if (!ok) console.log(`  got ${JSON.stringify({ first, second })}\n`);
process.exit(ok ? 0 : 1);
