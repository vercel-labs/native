// A page whose own markup drives a custom element constructor into unbounded recursion is reported
// as an error for that page, and the pages beside it are still measured: the runtime turns the
// stack exhaustion into the page's error, so the program never dies before its first page and the
// batch is not split. (The batch-splitting path, for a program that dies before its first page, is
// no longer reachable from page script: a page can exhaust the stack, and that is caught; it would
// take a native fault. The rows below assert the contract a page can exercise.)
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-wpt-startup-crash-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
// The runner supplies the testharness API itself; the files only have to exist in the checkout.
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

// A classic script whose custom element constructor never returns: the element in the page's own
// markup is upgraded while the program starts, the constructor recurses without bound, and the
// compiled runner dies before its first page.
writeFileSync(join(root, "pages", "crash.html"), `<!doctype html>
<title>crash</title>
${HARNESS}
<x-boom></x-boom>
<script>
class XBoom extends HTMLElement {
  constructor() { super(); new XBoom(); }
}
customElements.define("x-boom", XBoom);
test(function () { assert_true(true); }, "the crashing page's own test");
</script>`);

// The page that used to be the crash: a custom element defined for a tag already in the DOM, which
// once overflowed the runner's stack while the program started and now runs like any other page.
writeFileSync(join(root, "pages", "runs.html"), `<!doctype html>
<title>runs</title>
${HARNESS}
<div id="fg"><fg-item tabindex="0"></fg-item></div>
<script>
class FgItem extends HTMLElement {
  constructor() { super(); this.textContent = "Item"; }
}
customElements.define("fg-item", FgItem);
test(function () { assert_true(true); }, "the page that used to crash runs");
</script>`);

writeFileSync(join(root, "pages", "fine.html"), `<!doctype html>
<title>fine</title>
${HARNESS}
<script>
test(function () { assert_true(true, "the page beside the crash still runs"); }, "a page beside the crash");
</script>`);

const out = join(root, "results.json");
const r = spawnSync("node", ["compiler/cli.ts", "wpt", "run", "pages", "--jobs", "1", "--batch", "5", "--out", out], {
  encoding: "utf8",
  timeout: 2400000,
  env: { ...process.env, NATIVE_WPT: root },
});
const log = (r.stdout ?? "") + (r.stderr ?? "");
if (r.status !== 0) {
  console.error(log);
  process.exit(1);
}

const results: { path: string; status: string; reason?: string }[] = JSON.parse(readFileSync(out, "utf8")).results;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
const crash = results.find((x) => x.path === "pages/crash.html");
check("a page that exhausts the stack is reported as its own error", crash !== undefined && crash.status === "error" &&
  /Maximum call stack size exceeded/.test(crash.reason ?? ""), crash === undefined ? "missing" : `${crash.status}: ${crash.reason ?? ""}`);
const fine = results.find((x) => x.path === "pages/fine.html");
check("the page beside it is still measured", fine !== undefined && fine.status === "pass",
  fine === undefined ? "missing" : `${fine.status}: ${fine.reason ?? ""}`);
const runs = results.find((x) => x.path === "pages/runs.html");
check("the page that used to crash the runner now runs", runs !== undefined && runs.status === "pass",
  runs === undefined ? "missing" : `${runs.status}: ${runs.reason ?? ""}`);
// Any split is a failure: the runner says "splitting in halves" when a program dies before its
// first page and "splitting to find the page" when a program fails to build, and either means the
// page under test did not run as one program with its neighbours.
check("the runner never died, so the batch was not split", !/splitting/.test(log) && !/one per program/.test(log));
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
