// setLineDash takes a sequence<unrestricted double>, as the canvas API's IDL says: the value has
// to be an object with an iterator, and each item converts with ToNumber. A string, a number, a
// boolean, null, a plain object and an array-like without an iterator are TypeErrors, as Chrome
// 158 gives them; arrays, typed arrays, Sets and generators are sequences.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-canvas-dash-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

const page = (title: string, body: string): string => `<!doctype html>
<title>${title}</title>
${HARNESS}
${body}`;

writeFileSync(join(root, "pages", "dash-sequence.html"), page("dash sequence", `<canvas id="c"></canvas>
<script>
function isTypeError(e) { return e instanceof TypeError || (e !== null && e.name === "TypeError"); }
function refused(fn) {
  try { fn(); } catch (e) { return isTypeError(e) ? "type" : "other"; }
  return "none";
}
test(function () {
  var ctx = document.getElementById("c").getContext("2d");
  // A sequence that converts, and the pattern it leaves.
  ctx.setLineDash([5, 5]);
  assert_equals(ctx.getLineDash().join(","), "5,5", "an array is a sequence");
  ctx.setLineDash(new Float32Array([4, 2]));
  assert_equals(ctx.getLineDash().join(","), "4,2", "a typed array is a sequence");
  ctx.setLineDash(new Set([3, 1]));
  assert_equals(ctx.getLineDash().join(","), "3,1", "a Set is a sequence");
  var gen = { [Symbol.iterator]: function* () { yield 2; yield 2; } };
  ctx.setLineDash(gen);
  assert_equals(ctx.getLineDash().join(","), "2,2", "an iterator is a sequence");
  ctx.setLineDash([]);
  assert_equals(ctx.getLineDash().join(","), "", "an empty sequence is one");
  ctx.setLineDash(["6"]);
  assert_equals(ctx.getLineDash().join(","), "6,6", "items convert with ToNumber");

  // Values the sequence conversion refuses.
  assert_equals(refused(function () { ctx.setLineDash("5"); }), "type", "a string is a TypeError");
  assert_equals(refused(function () { ctx.setLineDash({ length: 2, 0: 5, 1: 5 }); }), "type", "an array-like without an iterator is a TypeError");
  assert_equals(refused(function () { ctx.setLineDash(null); }), "type", "null is a TypeError");
  assert_equals(refused(function () { ctx.setLineDash(5); }), "type", "a number is a TypeError");
  assert_equals(refused(function () { ctx.setLineDash(true); }), "type", "a boolean is a TypeError");
  assert_equals(refused(function () { ctx.setLineDash({}); }), "type", "a plain object is a TypeError");
}, "setLineDash converts a sequence like a browser");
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
for (const name of ["dash-sequence"]) {
  const got = results.find((x) => x.path === `pages/${name}.html`);
  check(`pages/${name}.html`, got !== undefined && got.status === "pass",
    got === undefined ? "missing" : `${got.status}: ${got.reason ?? ""}`);
}
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
