// A @keyframes block may set a custom property. An unregistered one animates discretely: the
// value holds until the middle of the interval and flips there, as Chrome does, and the property
// it feeds follows through var(). A paused run with fill both shows the from value.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>anim-custom-keyframes</title><style>
@keyframes valueanim { from { --value: blue; } to { --value: green; } }
#t { animation-name: valueanim; animation-duration: 1s; animation-play-state: paused; animation-fill-mode: both; --value: red; color: var(--value); }
</style></head><body>
<div id="t">x</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const el = document.getElementById("t") as HTMLElement;
const log = (s: string): void => { console.log(s); };
const value = (): string => getComputedStyle(el).getPropertyValue("--value").trim();
log("start --value " + value());
el.addEventListener("animationend", () => log("end --value " + value()));
el.style.animationPlayState = "running";
`;

const EXPECTED_LOG = [
  // The paused run fills backwards with the from keyframe.
  "start --value blue",
  // The end fills forwards with the to keyframe.
  "end --value green",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-anim-custom-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const steps = ["frame 0", "frame 400", "frame 600", "frame 1000", "frame 1200"].join("|");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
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
