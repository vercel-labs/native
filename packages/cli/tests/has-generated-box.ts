// A box a pseudo-element generates is not a child of the tree. `:has()` looks at the element's own
// descendants, so an empty `::before` must not make `:has(:empty)` match, while a real empty child
// still does. The dynamic-rule pass and the DOM's own matching both walk the tree, and both used to
// walk a generated box as if it were a child.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>has generated box</title><style>
#a:has(:empty) { color: rgb(7, 7, 7); }
#a::before { content: ""; }
#b:has(> span:empty) { color: rgb(8, 8, 8); }
#b::after { content: "x"; }
</style></head><body>
<div id="a"><span>x</span></div>
<div id="b"><span></span></div>
<script>
const a = document.getElementById("a")!;
const b = document.getElementById("b")!;
console.log("match a=" + a.matches("#a:has(:empty)"));
console.log("match b=" + b.matches("#b:has(> span:empty)"));
console.log("color a=" + getComputedStyle(a).color);
console.log("color b=" + getComputedStyle(b).color);
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-has-box-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "snap.png") } });
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);
const got = new Map<string, string>();
for (const line of run.stdout.split("\n")) {
  const m = /^(\w+) ([\w-]+)=(.*)$/.exec(line);
  if (m !== null) got.set(`${m[1]} ${m[2]}`, m[3]);
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// What Chrome computes for the same page: #a has no empty descendant (`:empty` is false), while
// #b's span is a real empty child.
const want: [string, string][] = [
  ["match a", "false"],
  ["match b", "true"],
  ["color a", "rgb(0, 0, 0)"],
  ["color b", "rgb(8, 8, 8)"],
];
for (const [key, value] of want) {
  const have = got.get(key);
  check(`${key} is ${value}`, have === value, have === undefined ? "missing" : `got ${have}`);
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
