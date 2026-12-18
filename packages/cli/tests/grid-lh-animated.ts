// The lh unit in a grid track size while line-height is moving: a transition or an animation of
// line-height changes the length an lh track measures, so the tracks follow the line height the
// element shows frame by frame rather than keeping the one the cascade named when the list was
// computed (CSS Values 4 §6.1.1; CSS Grid 1 §7.2). Headless time starts at zero and `frame <ms>`
// moves it, so every value here is exact.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-grid-lh-animated-"));

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8"><title>grid lh animated</title>
<style>
body { margin: 0; font-family: sans-serif; }
.g { display: grid; width: 400px; grid-auto-rows: 10px; }
.g > div { height: 10px; }
/* T: a line height a transition moves from 20px to 60px, on a track of one lh beside a fixed one */
.t { font-size: 10px; line-height: 20px; transition: line-height 1s linear; grid-template-columns: 1lh 20px; }
.t.go { line-height: 60px; }
/* A: a number line height an animation moves from 1 to 3 on a 20px font, so one lh runs 20px to 60px */
@keyframes lh { from { line-height: 1; } to { line-height: 3; } }
.a { font-size: 20px; grid-template-columns: 1lh 20px; animation: lh 1s linear forwards; }
/* R: a transitioned line height under a row track, which sizes the grid itself */
.r { font-size: 10px; line-height: 20px; transition: line-height 1s linear; grid-template-rows: 1lh; }
.r.go { line-height: 40px; }
/* D: a line height an additive animation adds 10px to, so one lh of a 20px line height is 30px */
@keyframes addlh { from { line-height: 0px; } to { line-height: 10px; } }
.d { font-size: 10px; line-height: 20px; animation: addlh 1s linear forwards; animation-composition: add;
  grid-template-columns: 1lh 20px; }
/* C: an accumulating line height adds its contribution once per iteration the run has been through */
@keyframes acclh { from { line-height: 0px; } to { line-height: 10px; } }
.c { font-size: 10px; line-height: 20px; animation: acclh 1s linear 2 forwards; animation-composition: accumulate;
  grid-template-columns: 1lh 20px; }
/* N: an additive number line height adds to the multiplier: 1.5 + 0.5 on a 10px font is 20px */
@keyframes numlh { from { line-height: 0; } to { line-height: 1; } }
.n { font-size: 10px; line-height: 1.5; animation: numlh 1s linear forwards; animation-composition: add;
  grid-template-columns: 1lh 20px; }
</style></head><body>
<div class="g t" id="t"><div style="background: #ff0000"></div><div style="background: #00c000"></div></div>
<div class="g a" id="a"><div style="background: #0000ff"></div><div style="background: #0000a0"></div></div>
<div class="g r" id="r"><div style="background: #008080"></div></div>
<div class="g d" id="d"><div style="background: #ff8000"></div><div style="background: #ff9000"></div></div>
<div class="g c" id="c"><div style="background: #800080"></div><div style="background: #900090"></div></div>
<div class="g n" id="n"><div style="background: #000080"></div><div style="background: #000090"></div></div>
<script>
  const el = (id) => document.getElementById(id);
  const track = (id) => getComputedStyle(el(id)).getPropertyValue("grid-template-columns");
  const kid = (id, i) => Math.round(el(id).children[i].getBoundingClientRect().width);
  const rowHeight = () => Math.round(el("r").getBoundingClientRect().height);
  let n = 0;
  function loop() {
    console.log(["f" + n, "t=" + track("t"), "tw=" + kid("t", 0), "a=" + track("a"),
      "aw=" + kid("a", 0), "r=" + rowHeight(), "d=" + track("d"), "c=" + track("c"),
      "n=" + track("n")].join(";"));
    n++;
    requestAnimationFrame(loop);
  }
  el("t").addEventListener("click", () => { el("t").classList.add("go"); el("r").classList.add("go"); });
  requestAnimationFrame(loop);
</script>
</body></html>`);

const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

// The clock starts at zero: nothing has moved at the first frame. The click starts both transitions,
// whose linear run is half done at 500ms and over at 1000ms; the animation starts on the first
// style pass and keeps its last keyframe with a forward fill.
const steps = ["frame 0", "click #t", "frame 0", "frame 500", "frame 1000", "frame 1500"].join(" | ");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png"), NATIVE_STEPS: steps },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
const lines = r.stdout.split("\n").slice(0, -1);

/** The values one logged frame printed, by field label. */
function frame(n: number): Map<string, string> {
  const line = lines.find((l) => l.startsWith(`f${n};`)) ?? "";
  const out = new Map<string, string>();
  for (const field of line.slice(3).split(";")) {
    const at = field.indexOf("=");
    if (at > 0) out.set(field.slice(0, at), field.slice(at + 1));
  }
  return out;
}
const first = frame(0);
check("the frame log has the fields the checks read",
  first.has("t") && first.has("tw") && first.has("a") && first.has("aw") && first.has("r") &&
    first.has("d") && first.has("c") && first.has("n"),
  lines.join(" / "));

// Frames: f0 before the click, f1 at the click's clock of zero, then 500ms, 1000ms and 1500ms.
const f0 = frame(0);
const f1 = frame(1);
const f2 = frame(2);
const f3 = frame(3);
const f4 = frame(4);

// T: the transitioned line height, 20px before the click and 60px after a second.
check("an lh track of a 20px line height is 20px", f0.get("t") === "20px 20px", `got ${f0.get("t")}`);
check("a transition's first frame shows the line height it comes from",
  f1.get("t") === "20px 20px", `got ${f1.get("t")}`);
check("halfway through the transition the track is halfway to the new line height",
  f2.get("t") === "40px 20px", `got ${f2.get("t")}`);
check("at the end of the transition the track is the new line height",
  f3.get("t") === "60px 20px", `got ${f3.get("t")}`);
check("the box in the track follows it while the line height moves",
  f2.get("tw") === "40" && f3.get("tw") === "60", `got ${f2.get("tw")} then ${f3.get("tw")}`);

// A: a number line height the animation multiplies by the 20px font size, so one lh runs 20px to 60px.
check("an animated number line height sets the first frame's track",
  f0.get("a") === "20px 20px", `got ${f0.get("a")}`);
check("the track follows the animated line height", f2.get("a") === "40px 20px", `got ${f2.get("a")}`);
check("and holds the last keyframe under a forward fill", f4.get("a") === "60px 20px", `got ${f4.get("a")}`);
check("the box in the track follows it too",
  f2.get("aw") === "40" && f4.get("aw") === "60", `got ${f2.get("aw")} then ${f4.get("aw")}`);

// R: an lh row track sizes the grid from the transitioned line height, 20px to 40px.
check("a row track of one lh is the line height", f0.get("r") === "20", `got ${f0.get("r")}`);
check("a transitioned line height sizes the row as it moves", f2.get("r") === "30", `got ${f2.get("r")}`);
check("and the row reaches the new line height", f3.get("r") === "40", `got ${f3.get("r")}`);

// D: an additive animation adds its keyframe to the cascaded 20px line height, so one lh is 20px to
// 30px; a track that took the keyframe's contribution alone would read 0px at first and 10px at the
// end.
check("an additive line height starts from the cascaded one", f0.get("d") === "20px 20px", `got ${f0.get("d")}`);
check("an additive line height adds its keyframe to the cascaded one",
  f2.get("d") === "25px 20px", `got ${f2.get("d")}`);
check("and the sum is the whole line height at the last frame",
  f3.get("d") === "30px 20px", `got ${f3.get("d")}`);

// C: the accumulating run adds its keyframe once per iteration it has been through: 20px + 5px on
// the first iteration, 20px + 5px twice on the second.
check("an accumulating line height counts the iterations it has run",
  f2.get("c") === "25px 20px", `got ${f2.get("c")}`);
check("the second iteration accumulates again", f4.get("c") === "30px 20px", `got ${f4.get("c")}`);

// N: a number line height adds as a multiplier, so 1.5 + 0.5 on a 10px font is 20px, not 5px.
check("an additive number line height keeps its multiplier",
  f2.get("n") === "20px 20px", `got ${f2.get("n")}`);
check("and the multiplier sums with the keyframe's", f3.get("n") === "25px 20px", `got ${f3.get("n")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
