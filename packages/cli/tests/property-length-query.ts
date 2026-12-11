// A style query on a registered <length> property compares lengths, not text: `2em` on a container
// with a 50px font size matches `100px`, and a root font size change moves a query that reads a rem.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
  @property --len {
    syntax: "<length>";
    inherits: false;
    initial-value: 0px;
  }
  @property --len2 {
    syntax: "<length>";
    inherits: false;
    initial-value: 0px;
  }
  @property --len3 {
    syntax: "<length>";
    inherits: false;
    initial-value: 0px;
  }
  :root { font-size: 16px; line-height: 20px; }
  #c3 { --len3: 100px; }
  #t3 { color: red; }
  @container style(--len3: 10rlh) { #t3 { color: green; } }
  #c { font-size: 50px; --len: 2em; }
  #t { color: red; }
  @container style(--len: 100px) { #t { color: green; } }
  #c2 { --len2: 100px; }
  #t2 { color: red; }
  @container style(--len2: calc(1rem * 10)) { #t2 { color: green; } }
</style></head><body>
<div id="c"><div id="t"></div></div>
<div id="c2"><div id="t2"></div></div>
<div id="c3"><div id="t3"></div></div>
<script type="module">
requestAnimationFrame(() => {
  const color = (id: string): string => getComputedStyle(document.getElementById(id) as HTMLElement).color;
  console.log("initial " + color("t") + " " + color("t2"));
  (document.getElementById("c") as HTMLElement).style.fontSize = "25px";
  console.log("em change " + color("t"));
  document.documentElement.style.fontSize = "10px";
  console.log("rem change " + color("t2"));
  console.log("rlh before " + color("t3"));
  document.documentElement.style.lineHeight = "10px";
  console.log("rlh after " + color("t3"));
});
</script>
</body></html>`;

const EXPECTED_LOG = [
  // 2em at 50px is 100px; 1rem * 10 at a 16px root is 160px.
  "initial rgb(0, 128, 0) rgb(255, 0, 0)",
  // 2em at 25px is 50px again.
  "em change rgb(255, 0, 0)",
  // 1rem * 10 at a 10px root is 100px.
  "rem change rgb(0, 128, 0)",
  // 10rlh at a 20px root line height is 200px; at 10px it is 100px, the container's value.
  "rlh before rgb(255, 0, 0)",
  "rlh after rgb(0, 128, 0)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-property-length-"));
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
