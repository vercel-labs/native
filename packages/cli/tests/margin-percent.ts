// A percentage margin's computed value is the pixels it resolves to, as CSSOM's resolved value and
// Chrome report it. A margin resolves its percentage against the containing block's inline size.
//   node tests/margin-percent.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
body { margin: 0; }
#wide { width: 200px; }
#narrow { width: 100px; }
#kid { margin-top: 10%; margin-left: 10%; height: 10px; }
#kid2 { margin-top: 25%; height: 10px; }
#fixed { margin-top: 20px; height: 10px; }
</style></head><body>
<div id="wide"><div id="kid"></div><div id="fixed"></div></div>
<div id="narrow"><div id="kid2"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const el = (id: string): HTMLElement => document.getElementById(id)!;
const say = (what: string, v: unknown): void => console.log("OUT " + what + "=" + String(v));
const cs = (id: string, prop: string): string => getComputedStyle(el(id)).getPropertyValue(prop);
say("wide", cs("kid", "margin-top") + "," + cs("kid", "margin-left"));
say("narrow", cs("kid2", "margin-top"));
say("fixed", cs("fixed", "margin-top"));
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-margin-percent-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", timeout: 120000, env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png") } });
if (r.error !== undefined) throw new Error(`render failed or timed out: ${r.error.message}\n${r.stdout}`);
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = new Map<string, string>();
for (const line of r.stdout.split("\n")) {
  const m = /^OUT (\w+)=(.*)$/.exec(line.trim());
  if (m !== null) got.set(m[1], m[2]);
}
for (const [k, v] of got) console.log(`     ${k}=${v}`);
if (got.size === 0) console.log(`     raw: ${JSON.stringify(r.stdout.slice(0, 300))}`);
// Chrome 158: 10% of a 200px containing block reads 20px, 25% of 100px reads 25px.
check("a percentage margin reads as the resolved pixels", got.get("wide") === "20px,20px", got.get("wide"));
check("the base is the containing block's inline size", got.get("narrow") === "25px", got.get("narrow"));
check("a length margin is unchanged", got.get("fixed") === "20px", got.get("fixed"));

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
