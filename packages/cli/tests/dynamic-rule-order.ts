// A rule that only starts matching when a script changes an attribute or a class keeps its place
// in the cascade: a later, more specific rule still beats an earlier tag rule, as it does when the
// match was static. The dynamic-rule pass reads its rules from per-tag and per-class buckets, and
// an element's rule list has to come out in the order the build sorted them, not in bucket order.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>rule order</title><style>
p { color: rgb(1, 1, 1); }
[data-hot] { color: rgb(2, 2, 2); }
.hot { color: rgb(4, 4, 4); }
</style></head><body>
<p id="t1">one</p>
<p id="t2">two</p>
<script>
const t1 = document.getElementById("t1")!;
const t2 = document.getElementById("t2")!;
console.log("before t1=" + getComputedStyle(t1).color);
console.log("before t2=" + getComputedStyle(t2).color);
void document.documentElement.offsetTop;
t1.setAttribute("data-hot", "");
void document.documentElement.offsetTop;
console.log("after t1=" + getComputedStyle(t1).color);
t1.removeAttribute("data-hot");
void document.documentElement.offsetTop;
console.log("removed t1=" + getComputedStyle(t1).color);
t2.classList.add("hot");
void document.documentElement.offsetTop;
console.log("hot t2=" + getComputedStyle(t2).color);
t2.classList.remove("hot");
void document.documentElement.offsetTop;
console.log("unhot t2=" + getComputedStyle(t2).color);
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-rule-order-"));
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

// What Chrome computes for the same page: the attribute rule (0,1,0) and the class rule (0,1,0)
// both come after the tag rule (0,0,1) and win, whether the match was there at build time or a
// script made it later.
const want: [string, string][] = [
  ["before t1", "rgb(1, 1, 1)"],
  ["before t2", "rgb(1, 1, 1)"],
  ["after t1", "rgb(2, 2, 2)"],
  ["removed t1", "rgb(1, 1, 1)"],
  ["hot t2", "rgb(4, 4, 4)"],
  ["unhot t2", "rgb(1, 1, 1)"],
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
