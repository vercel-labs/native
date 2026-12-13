// A math function nested inside min()/max()/clamp()/round() is its own expression row, not a
// length the size of that row's id, and an argument may be a bare sum without a calc() around it
// (CSS Values 4 §10.2, §10.8): the layout evaluates both against the percentage base and the
// viewport, and the declared value serializes back without an `undefined` in it, a nested sum
// written bare with its terms in canonical order (§10.13).
//   node tests/nested-math-exprs.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=300"><style>
body { margin: 0; }
div { height: 4px; }
#nest { width: min(100%, calc(100vw - 32px)); }
#bare { width: min(180px, -24px + 80vw); }
#maxmin { width: max(10px, min(50%, 60px)); }
#clampnest { width: clamp(10px, calc(50% + 10px), 150px); }
#roundnest { width: round(down, calc(50% + 7px), 10px); }
#bareprod { width: max(20px, 2 * 30px); }
#outer { width: 100px; }
#inner { width: min(100%, calc(100% - 10px)); }
#badsum { width: 40px; width: min(10px, 1 + 2); }
/* Inside a math function a unitless 0 is a <number>, which can't be added to a <length>. */
#zerosum { width: 40px; width: min(40px, 10px + 0); }
#zerocalc { width: 40px; width: calc(10px + 0); }
/* A nested math function of numbers is a number, so it scales a length. */
#numprod { width: min(40px, 10px * max(2, 3)); }
#numclamp { width: calc(4px * clamp(1, 10 / 2, 3) + round(down, 7.5, 2) * 1px); }
#lenprod { width: 40px; width: calc(2px * min(1px, 2px)); }
#numwidth { width: 40px; width: max(2, 3); }
#barezero { width: 40px; width: 0; }
</style></head><body>
<div id="nest"></div><div id="bare"></div><div id="maxmin"></div><div id="clampnest"></div>
<div id="roundnest"></div><div id="bareprod"></div><div id="outer"><div id="inner"></div></div>
<div id="badsum"></div><div id="zerosum"></div><div id="zerocalc"></div><div id="numprod"></div>
<div id="numclamp"></div><div id="lenprod"></div><div id="numwidth"></div><div id="barezero"></div>
<div id="s1" style="width: min(100%, calc(100vw - 32px))"></div>
<div id="s2" style="width: min(180px, -24px + 80vw)"></div>
<div id="s3"></div>
<div id="s4" style="width: max(10px, calc(80vw - 24px + 1em))"></div>
<script type="module">
const el = (sel: string): HTMLElement => document.querySelector(sel) as HTMLElement;
const log = (name: string, value: string): void => { console.log(name + " " + value); };

el("#s3").style.width = "max(10px, min(50%, 60px))";
log("s1", el("#s1").style.width);
log("s2", el("#s2").style.width);
log("s3", el("#s3").style.width);
log("s4", el("#s4").style.width);
log("badsum", getComputedStyle(el("#badsum"), "").width);
for (const id of ["zerosum", "zerocalc", "lenprod", "numwidth", "barezero"]) {
  log(id, getComputedStyle(el("#" + id), "").width);
}
el("#s3").style.width = "min(40px, 10px + 0)";
log("s3zero", el("#s3").style.width);
el("#s3").style.width = "max(10px, min(50%, 60px))";

requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const w = (sel: string): string => el(sel).getBoundingClientRect().width + "";
    for (const id of ["nest", "bare", "maxmin", "clampnest", "roundnest", "bareprod", "inner", "numprod", "numclamp", "s1", "s2", "s3"]) {
      log(id, w("#" + id));
    }
  });
});
</script>
</body></html>`;

const EXPECTED_LOG = [
  "s1 min(100%, -32px + 100vw)",
  "s2 min(180px, -24px + 80vw)",
  "s3 max(10px, min(50%, 60px))",
  "s4 max(10px, 1em - 24px + 80vw)",
  "badsum 40px",
  "zerosum 40px",
  "zerocalc 40px",
  "lenprod 40px",
  "numwidth 40px",
  "barezero 0px",
  "s3zero max(10px, min(50%, 60px))",
  "nest 168",
  "bare 136",
  "maxmin 60",
  "clampnest 110",
  "roundnest 100",
  "bareprod 60",
  "inner 90",
  "numprod 30",
  "numclamp 18",
  "s1 168",
  "s2 136",
  "s3 60",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-nested-math-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png"), NATIVE_STEPS: "frame | frame" },
});
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
check(`log lines (${EXPECTED_LOG.length})`, got.length === EXPECTED_LOG.length,
  `got ${got.length}: ${JSON.stringify(got.slice(EXPECTED_LOG.length))}`);
const n = Math.min(got.length, EXPECTED_LOG.length);
for (let i = 0; i < n; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);

// A bare sum is accepted, so the build doesn't report it; a sum of numbers is no length.
check("the build takes the bare sum", !b.stderr.includes("-24px + 80vw"), b.stderr);
check("the build reports min(10px, 1 + 2)", b.stderr.includes("min(10px, 1 + 2)"), b.stderr);
// Each type error is reported as an invalid value, and the valid nested numbers aren't reported.
for (const v of ["min(40px, 10px + 0)", "calc(10px + 0)", "calc(2px * min(1px, 2px))", "max(2, 3)"]) {
  check(`the build reports ${v} invalid`, b.stderr.includes(`invalid value '${v}'`), b.stderr);
}
check("the build takes 10px * max(2, 3)", !b.stderr.includes("max(2, 3))"), b.stderr);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
