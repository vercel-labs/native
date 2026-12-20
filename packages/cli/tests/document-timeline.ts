// document.timeline is the clock the document's animations run on: one object for every read,
// currentTime moving with each animation frame (the value WPT's helpers compare between frames),
// and no duration, since a document timeline runs as long as its document does.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; font: 13px monospace; }
</style></head><body>
<div id="d"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
const timeline = document.timeline;
log("same " + String(timeline === document.timeline));
log("duration " + String(timeline.duration));
log("tag " + Object.prototype.toString.call(timeline));
const first = timeline.currentTime;
log("first number " + String(typeof first === "number" && isFinite(first)) + " nonnegative " + String(first >= 0));
// The value a frame callback sees is that frame's time, and it moves between frames.
function frame(): void {
  const seen = timeline.currentTime;
  log("frame number " + String(typeof seen === "number" && isFinite(seen)));
  log("moved " + String(seen > first));
  // An animation the page starts shares that time: its start time is the frame's.
  const a = document.getElementById("d")!.animate([{ offset: 0, opacity: "0" }, { offset: 1, opacity: "1" }],
    { duration: 1000, fill: "forwards" });
  a.pause();
  a.currentTime = 500;
  log("half " + getComputedStyle(document.getElementById("d")!).opacity);
  log("done");
}
requestAnimationFrame(frame);
`;

const EXPECTED = [
  "same true",
  "duration null",
  "tag [object DocumentTimeline]",
  "first number true nonnegative true",
  "frame number true",
  "moved true",
  "half 0.5",
  "done",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-document-timeline-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1 | wait 50 | frame 2 | wait 50 | frame 3" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
