// Animation.onfinish and Animation.effect as a renderer uses them: an assigned onfinish runs once
// when the run reaches its end, oncancel runs when a script cancels it, and assigning null to
// effect (which a renderer does when it aborts a transition) doesn't throw.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; font: 13px monospace; }
#d { width: 40px; height: 40px; background: #f00; opacity: 0.2; }
</style></head><body>
<div id="d"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
const d = document.getElementById("d") as HTMLElement;
const a = d.animate([{ opacity: "0" }, { opacity: "1" }], { duration: 100, fill: "forwards" });
let finishes = 0;
let cancels = 0;
// A renderer's transition ends by removing the element (Svelte does this from onfinish).
a.onfinish = () => { finishes++; log("finish " + a.playState + " " + String(finishes)); d.remove(); };
a.oncancel = () => { cancels++; log("cancel " + a.playState); };
// A renderer drops the effect it no longer watches; this must not throw.
a.effect = null;
log("assigned " + String(a.effect !== null));
// A second animation, cancelled before its end: oncancel, not onfinish.
const b = d.animate([{ opacity: "1" }, { opacity: "0" }], { duration: 100 });
let bFinishes = 0;
b.onfinish = () => { bFinishes++; };
b.oncancel = () => { log("bcancel " + String(bFinishes)); };
let n = 0;
function tick(): void {
  n++;
  if (n === 2) {
    b.cancel();
    log("mid " + String(finishes) + " " + String(cancels));
  }
  if (n === 3) log("after " + String(finishes) + " " + String(cancels));
  if (n < 4) requestAnimationFrame(tick);
  else log("end " + String(finishes) + " " + String(cancels));
}
requestAnimationFrame(tick);
`;

const EXPECTED = [
  // The effect read back is the run's own, after the null assignment didn't take it away.
  "assigned true",
  // The cancelled second animation's onfinish never runs (its oncancel handler reports the count
  // of finishes it saw: none).
  "bcancel 0",
  // Mid-run nothing has finished yet.
  "mid 0 0",
  // The end of the first run is reported after that frame's requestAnimationFrame callbacks.
  "after 0 0",
  "finish finished 1",
  "end 1 0",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-animate-finish-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = {
  ...process.env,
  NATIVE_STEPS: "frame 0 | frame 50 | frame 150 | frame 250",
};
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

// Pixel check: the element is on screen while the transition runs and is gone once onfinish
// removed it. This is the mechanism a framework's transition uses, end to end.
function snapshot(steps: string, path: string): { r: number; g: number; b: number } {
  const env2: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: steps, NATIVE_SNAPSHOT: path };
  const run = spawnSync(exe, [], { encoding: "utf8", env: env2 });
  if (run.status !== 0) throw new Error(`snapshot failed\n${run.stderr}`);
  const img = decodePng(path);
  const at = (10 * img.w + 10) * 4;
  return { r: img.rgba[at], g: img.rgba[at + 1], b: img.rgba[at + 2] };
}
const during = snapshot("frame 0 | frame 50", join(dir, "during.png"));
check("during: red box on screen", during.r > 200 && during.g < 200, JSON.stringify(during));
const after = snapshot("frame 0 | frame 150", join(dir, "after.png"));
check("after: box removed by onfinish", after.r > 240 && after.g > 240 && after.b > 240, JSON.stringify(after));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
