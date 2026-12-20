// A held options list on a module-script page stays current: an imported module script has no
// prelude, so the page never constructs an HTMLCollection, and the refresh on a mutation must not
// depend on one being live.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=320, height=200"></head><body>
<select id="a"><option>one</option></select>
<script type="module" src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const a = document.getElementById("a") as HTMLSelectElement;
if (a !== null) {
  const opts = a.options;
  const extra = document.createElement("option");
  extra.textContent = "two";
  a.appendChild(extra);
  // Read through the held collection only: reading select.options again would refresh it even
  // when the mutation did not.
  console.log("held after append=" + opts.length);
  a.removeChild(extra);
  console.log("held after remove=" + opts.length);
}
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-options-module-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
check("a held options list on a module page grows with an appended option", r.stdout.includes("held after append=2"),
  r.stdout.split("\n").filter((l) => /held/.test(l)).join(" | "));
check("a held options list on a module page shrinks with a removed option", r.stdout.includes("held after remove=1"),
  r.stdout.split("\n").filter((l) => /held/.test(l)).join(" | "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
