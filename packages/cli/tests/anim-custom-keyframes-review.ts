// The four review cases for custom properties in @keyframes: a child's animation does not leak
// into its parent's map, color: var(--value) follows the animated value, a run without forwards
// fill puts the cascade's value back, and animation-timing-function is applied before the discrete
// midpoint rule, so step-end holds the starting value to the end.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>anim-custom-review</title><style>
@keyframes once { from { --v: blue; } to { --v: green; } }
@keyframes leak { from { --leak: blue; } to { --leak: blue; } }
#p { --leak: red; }
#sib { color: var(--leak); }
#child { animation: leak 200ms linear both; }
#cols { animation: once 200ms linear both; --v: red; color: var(--v); }
#nofill { animation: once 100ms linear; --v: red; }
#step { animation: once 200ms step-end both; --v: red; }
</style></head><body>
<div id="p"><span id="sib">s</span><span id="child">c</span></div>
<div id="cols">x</div><div id="nofill">y</div><div id="step">z</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const cs = (id: string): CSSStyleDeclaration => getComputedStyle(document.getElementById(id) as HTMLElement);
const val = (id: string): string => cs(id).getPropertyValue("--v").trim();
// The first read happens before any frame: the paused runs fill backwards, so the from value is
// used, and the declaration reading it through var() shows it in the same pass.
log("first " + cs("cols").color + " " + val("cols") + " " + JSON.stringify(cs("p").getPropertyValue("--leak")) + " " + cs("sib").color);
let mid = false;
const tick = (t: number): void => {
  if (!mid && t >= 150) {
    mid = true;
    log("mid " + JSON.stringify(val("step")));
  }
  if (t < 400) {
    requestAnimationFrame(tick);
    return;
  }
  log("late " + cs("cols").color + " " + JSON.stringify(val("nofill")) + " " + JSON.stringify(val("step")));
};
requestAnimationFrame(tick);
`;

const EXPECTED_LOG = [
  // The from value fills backwards, and color: var(--v) follows it; the child's run does not
  // leak its --leak up to #p, and #sib still reads #p's red.
  'first rgb(0, 0, 255) blue "red" rgb(255, 0, 0)',
  // step-end holds the from value through the middle of the run; linear would be green at 150ms.
  'mid "blue"',
  // The linear run ends green and fills forwards; the run without forwards fill gives --v back;
  // the step-end run ends green.
  'late rgb(0, 128, 0) "red" "green"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-anim-review-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0|frame 100|frame 150|frame 200|frame 300|frame 400|frame 500" } });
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
