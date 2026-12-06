// The overlay scrollbar fades about a second after a scroll stops. The fade is a composited
// alpha edit of the fill the paint recorded: the page — and the retained list a scroll is
// compositing from — is not touched, so a gesture that starts after the bar faded still
// composites at the display's rate. When the bar has to be painted (a damage-limited list, or no
// retained picture), only its own strip is damaged, never the box or the page.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-fade-"));
// A tall list whose rows have no hover styling: after the wheel, the only thing that changes is
// the bar fading, so any paint there is the fade's.
writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>fade</title>
<style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 system-ui; }
#pane { height: 300px; overflow-y: auto; }
.row { height: 20px; padding: 0 6px; }
</style>
</head><body>
<div id="pane"></div>
<script type="module" src="app.ts"></script>
</body></html>`);
writeFileSync(join(dir, "app.ts"), `const pane = document.getElementById("pane")!;
for (let i = 0; i < 300; i++) {
  const row = document.createElement("div");
  row.className = "row";
  row.textContent = "Row " + String(i + 1);
  pane.appendChild(row);
}
`);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) {
  console.error(build.stderr);
  process.exit(1);
}

const steps = "frame 16 | wheel #pane 300 | frame 16 | wait 1200 | frame 16 | frame 16 | paintstats";

function run(env: NodeJS.ProcessEnv): { stderr: string; stdout: string } {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_FRAME_TIMES: "1", ...env, NATIVE_STEPS: steps },
  });
  if (r.status !== 0) {
    console.error(r.stderr);
    process.exit(1);
  }
  return { stderr: String(r.stderr), stdout: String(r.stdout) };
}

const damaged = run({ NATIVE_DAMAGE_STATS: "1" });

ok("no frame repainted the whole page", !/reason=too-big/.test(damaged.stderr),
  (damaged.stderr.split("\n").find((l) => l.includes("reason=too-big")) ?? "").trim());
// The wheel paints its scrollport — a paint that culled rows this overlay-bar list never recorded
// for a scroll can't composite one (#1039, noteScrollCulled) — and the fade that follows has no
// full list to composite over either: it paints the bar's strip into the retained picture (a
// composited fade there would re-present the damaged list on a compositing window; see
// tests/fade-after-damage.ts). Neither frame is a fallback or a whole-page paint.
ok("the fade painted, not composited", /composited 0 fallbacks 0/.test(damaged.stdout), damaged.stdout.trim());
// If a fade ever has to paint, it names the bar's strip: the last damage after the first limited
// one is small, and no whole-page paint follows.
const painted = damaged.stderr.split("\n").filter((l) => /^native: damage /.test(l) && !/ area=0$/.test(l));
let sawLimited = false;
const spread: string[] = [];
for (const line of painted) {
  if (/ limited=1 /.test(line)) sawLimited = true;
  else if (sawLimited) spread.push(line.trim());
}
ok("no paint after the fade asked for the whole page", spread.length === 0, spread.slice(0, 3).join("; "));

if (failed > 0) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
