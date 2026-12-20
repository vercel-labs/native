// A style attribute written by script, seen from below. A transform write restyles the box and not
// its descendants, because a transform cannot reach a descendant's computed style; but a page that
// tests the style attribute from an ancestor chain, or with :has(), can see the write, and then the
// descendants are restyled as they always were.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; background: #ffffff; }
#a, #c { position: absolute; left: 0; width: 100px; height: 40px; }
#a > span, #c > span { color: #000000; }
/* An attribute test on the ancestor chain can see the style attribute from below. */
#a[style*="transform"] > span { color: #ff0000; }
/* :has() looks down at a descendant's style attribute. */
#c:has(span[style*="transform"]) { background-color: #00ff00; }
#d { position: absolute; left: 0; top: 100px; width: 40px; height: 40px; background: #0000ff; }
</style></head><body>
<div id="a"><span id="b">x</span></div>
<div id="c"><span id="e">y</span></div>
<div id="d"></div>
<script type="module">
const a = document.querySelector("#a");
const b = document.querySelector("#b");
const c = document.querySelector("#c");
const e = document.querySelector("#e");
const d = document.querySelector("#d");
const prop = (el, name) => getComputedStyle(el, "").getPropertyValue(name);
const log = (name, value) => console.log(name + " " + value);
requestAnimationFrame(() => {
  log("b-before", prop(b, "color"));
  log("c-before", prop(c, "background-color"));
  // A transform on the ancestor: a rule testing [style*=transform] on the chain must still apply.
  a.style.transform = "translateX(10px)";
  // A transform written on a descendant that :has() is watching.
  e.style.transform = "translateY(1px)";
  // A transform on a box of its own: it still moves.
  d.style.transform = "translateX(20px)";
  requestAnimationFrame(() => {
    log("b-after", prop(b, "color"));
    log("c-after", prop(c, "background-color"));
    log("d-transform", prop(d, "transform"));
    log("a-transform", prop(a, "transform"));
  });
});
</script></body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-inline-style-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) {
  console.error(built.stdout + built.stderr);
  process.exit(1);
}
const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0 | frame 16 | frame 32" } });
if (run.status !== 0) {
  console.error(run.stdout + run.stderr);
  process.exit(1);
}
const out: Record<string, string> = {};
for (const line of run.stdout.split("\n")) {
  const at = line.indexOf(" ");
  if (at > 0) out[line.slice(0, at)] = line.slice(at + 1).trim();
}
ok("a descendant keeps its own colour before the write", out["b-before"] === "rgb(0, 0, 0)", out["b-before"]);
ok("an attribute test on the ancestor chain sees the style write", out["b-after"] === "rgb(255, 0, 0)", out["b-after"]);
ok(":has() sees a descendant's style write", out["c-after"] === "rgb(0, 255, 0)", out["c-after"]);
ok("the box itself still takes the transform", out["a-transform"] !== undefined && out["a-transform"] !== "none", out["a-transform"]);
ok("a transformed box keeps its own transform", out["d-transform"] !== undefined && out["d-transform"] !== "none", out["d-transform"]);
if (failed > 0) process.exit(1);
