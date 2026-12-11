// A custom property that reads an animated one — "--derived: var(--value)" — resolves from the
// animated value, and setting animation-name: none gives the cascade's values back in the same
// read, not only on a later frame.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>anim-custom-derived</title><style>
@keyframes once { from { --value: blue; } to { --value: green; } }
#d { --value: red; --derived: var(--value); color: var(--derived); animation: once 200ms linear both; }
</style></head><body>
<div id="d">d</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const el = document.getElementById("d") as HTMLElement;
const cs = getComputedStyle(el);
log("first " + cs.color + " " + JSON.stringify(cs.getPropertyValue("--derived")));
el.style.animationName = "none";
// The canceled run asks for another style pass; the frame after next is when it lands.
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const again = getComputedStyle(el);
    log("after-none " + again.color + " " + JSON.stringify(again.getPropertyValue("--derived")));
  });
});
`;

const EXPECTED_LOG = [
  // The paused run fills backwards, and the derived custom property is resolved from it.
  'first rgb(0, 0, 255) "blue"',
  // Without the animation, the cascade's values come back in this read.
  'after-none rgb(255, 0, 0) "red"',
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-anim-derived-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0|frame 50|frame 100|frame 150" } });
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
