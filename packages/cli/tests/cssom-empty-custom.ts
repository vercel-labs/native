// An existing empty custom property serializes as one space, so a script can tell it from a
// property that isn't there; an empty string passed to setProperty removes it, a whitespace-only
// value keeps it. The cases are the four in WPT's empty-custom-property-serialization.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>cssom-empty-custom</title></head><body>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const q = (v: string): string => JSON.stringify(v);
let style = (document.createElement("div") as HTMLElement).style;
style.cssText = "--empty:;";
log("a " + q(style.getPropertyValue("--empty")) + " " + q(style.getPropertyValue("--absent")) + " " + style.length);
style = (document.createElement("div") as HTMLElement).style;
style.cssText = "--empty:;";
style.setProperty("--empty", style.getPropertyValue("--empty"));
log("b " + q(style.getPropertyValue("--empty")) + " " + style.length);
style = (document.createElement("div") as HTMLElement).style;
style.cssText = "--empty:;";
log("c " + q(style.removeProperty("--empty")) + " " + q(style.getPropertyValue("--empty")) + " " + style.length);
style = (document.createElement("div") as HTMLElement).style;
style.setProperty("--empty", " ");
log("d1 " + q(style.getPropertyValue("--empty")));
style.setProperty("--empty", "");
log("d2 " + q(style.getPropertyValue("--empty")) + " " + style.length);
`;

const EXPECTED_LOG = [
  // One space for an existing empty property, "" for an absent one, and it counts in length.
  'a " " "" 1',
  'b " " 1',
  'c " " "" 0',
  'd1 " "',
  'd2 "" 0',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-cssom-empty-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
if (got.length === EXPECTED_LOG.length) {
  for (let i = 0; i < got.length; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
} else {
  check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
