// A select's live options list stays current on its own (no getElements* collection in the page),
// and add() refuses a before element that belongs to another select.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=200"></head><body>
<select id="a"><option>one</option></select>
<select id="b"><option>other</option></select>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const a = document.getElementById("a") as HTMLSelectElement;
const b = document.getElementById("b") as HTMLSelectElement;
const opts = a.options;
console.log("initial length=" + opts.length);
const extra = document.createElement("option");
extra.textContent = "two";
a.appendChild(extra);
console.log("after append length=" + opts.length + " items=" + opts.length);
a.removeChild(extra);
console.log("after remove length=" + opts.length);
let threw = "none";
try {
  opts.add(document.createElement("option"), b.options[0]);
} catch (e) {
  threw = e instanceof Error ? e.message.split(":")[0] : "other";
}
console.log("foreign before threw=" + threw);
console.log("b length=" + b.options.length);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-options-live-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = r.stdout;
check("the live list grows with an appended option", out.includes("after append length=2 items=2"), out.split("\n").filter((l) => /length/.test(l)).join(" | "));
check("the live list shrinks with a removed option", out.includes("after remove length=1"));
check("add() with another select's before element throws NotFoundError", out.includes("foreign before threw=NotFoundError"), out.split("\n").filter((l) => /threw/.test(l)).join(" | "));
check("the other select is untouched", out.includes("b length=1"));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
