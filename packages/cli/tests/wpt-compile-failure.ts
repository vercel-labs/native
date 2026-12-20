// A page whose script the compiler refuses is a skip with the compile error, not a failure of
// the run: the pages beside it are still measured and the batch is not split.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-wpt-compile-failure-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
// The runner supplies the testharness API itself; the files only have to exist in the checkout.
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

// A classic script with a syntax error: scriptc refuses the page's module, and that has to stay a
// skip with the compiler's error rather than take the runner down or fail the run.
writeFileSync(join(root, "pages", "broken.html"), `<!doctype html>
<title>broken</title>
${HARNESS}
<script>
var broken = ;
</script>`);

// A construct scriptc defers to run time: the build succeeds, and the page's script throws
// "scriptc: not compiled" when it runs. That is the same compile failure reported late, and must
// be the page's skip too, not its crash.
writeFileSync(join(root, "pages", "deferred.html"), `<!doctype html>
<title>deferred</title>
${HARNESS}
<script>
var parts = [65];
var s = String.fromCodePoint(...parts, 66);
test(function () { assert_true(s.length > 0); }, "a deferred construct");
</script>`);

writeFileSync(join(root, "pages", "fine.html"), `<!doctype html>
<title>fine</title>
${HARNESS}
<script>
test(function () { assert_true(true, "the page beside the compile failure still runs"); }, "a page beside the compile failure");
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
const broken = results.find((x) => x.path === "pages/broken.html");
check("a page whose script does not compile is a skip", broken !== undefined && broken.status === "skip",
  broken === undefined ? "missing" : `${broken.status}: ${broken.reason ?? ""}`);
check("its reason is the compiler's error", broken !== undefined && /SC\d+|error/i.test(broken.reason ?? ""),
  broken === undefined ? "missing" : String(broken.reason));
const deferred = results.find((x) => x.path === "pages/deferred.html");
check("a deferred construct is a skip too", deferred !== undefined && deferred.status === "skip",
  deferred === undefined ? "missing" : `${deferred.status}: ${deferred.reason ?? ""}`);
check("its reason names the compiler's gap", deferred !== undefined && /SC\d+|not compiled/i.test(deferred.reason ?? ""),
  deferred === undefined ? "missing" : String(deferred.reason));
const fine = results.find((x) => x.path === "pages/fine.html");
check("the page beside it is still measured", fine !== undefined && fine.status === "pass",
  fine === undefined ? "missing" : `${fine.status}: ${fine.reason ?? ""}`);
// A split means the batch's build failed as a whole instead of singling the page out.
check("the run did not split the batch", !/splitting/.test(log) && !/one per program/.test(log));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
