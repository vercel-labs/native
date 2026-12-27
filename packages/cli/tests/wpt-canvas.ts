// A WPT page gets a drawing context from its canvas: the runner compiles pages outside an app
// build, so it links and installs both context implementations rather than scan the page and
// guess. A canvas the page makes from script must work as well as one in its markup.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-wpt-canvas-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
// The runner supplies the testharness API itself; the files only have to exist in the checkout.
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

// The canvas is made from script, so a scan of the markup alone cannot see it; the second one is
// in the markup. Both must get a 2D context, and the same one again on a second request.
writeFileSync(join(root, "pages", "canvas-context.html"), `<!doctype html>
<title>canvas context</title>
${HARNESS}
<canvas id="markup"></canvas>
<script>
test(function () {
  const made = document.createElement("canvas");
  const ctx = made.getContext("2d");
  assert_not_equals(ctx, null, "a canvas made from script gets a 2D context");
  assert_true(made.getContext("2d") === ctx, "a second request is the same context");
  ctx.fillStyle = "#ff0000";
  ctx.fillRect(0, 0, 2, 2);
  assert_equals(ctx.getImageData(0, 0, 1, 1).data[0], 255, "the context draws");
  const inMarkup = document.getElementById("markup").getContext("2d");
  assert_not_equals(inMarkup, null, "a canvas in the markup gets a 2D context");
}, "a canvas gets a 2D context");
</script>`);

const out = join(root, "results.json");
const r = spawnSync("node", ["compiler/cli.ts", "wpt", "run", "pages", "--jobs", "1", "--batch", "10", "--out", out], {
  encoding: "utf8",
  timeout: 600000,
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
const got = results.find((x) => x.path === "pages/canvas-context.html");
check("pages/canvas-context.html", got !== undefined && got.status === "pass",
  got === undefined ? "missing" : `${got.status}: ${got.reason ?? ""}`);
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
