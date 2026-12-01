// A transform list needs no whitespace between its functions: `translateY(40px)scaleX(.5)` is one
// list of two functions, as a browser reads it, while junk between functions is still rejected.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  body { margin: 0; font-size: 16px; }
  #adj { transform: translateY(40px)scaleX(.5); }
  #mixed { transform: translateX(10px)  scaleY(2); }
  #calc { transform: translateX(calc(10px + 2em))scaleY(1); }
  #trail { transform: translateX(5px) ; }
  #junk { transform: translateX(1px)junk; }
</style></head><body>
<div id="adj"></div><div id="mixed"></div><div id="calc"></div><div id="trail"></div><div id="junk"></div>
<script>
  const t = (id: string): string => getComputedStyle(document.getElementById(id) as HTMLElement).transform;
  console.log("adj " + t("adj"));
  console.log("mixed " + t("mixed"));
  console.log("calc " + t("calc"));
  console.log("trail " + t("trail"));
  console.log("junk " + t("junk"));
</script>
</body></html>`;

const EXPECTED_LOG = [
  // No space between functions: both apply.
  "adj matrix(0.5, 0, 0, 1, 0, 40)",
  "mixed matrix(1, 0, 0, 2, 10, 0)",
  // A calc() inside the list, and a trailing space.
  "calc matrix(1, 0, 0, 1, 42, 0)",
  "trail matrix(1, 0, 0, 1, 5, 0)",
  // Junk after a function is not a function, so the declaration is invalid.
  "junk none",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-transform-list-"));
writeFileSync(join(dir, "index.html"), PAGE);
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
