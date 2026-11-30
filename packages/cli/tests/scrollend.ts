// scrollend: a gesture fires it once when the wheel stops, a scripted scroll fires one per scroll
// task (as Chrome does), and a smooth journey fires one when it lands — on the box that scrolled,
// and on the document and window when the page itself moved.
//   node tests/scrollend.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
.sc { width: 100px; height: 100px; overflow: auto; }
.inner { height: 600px; background: #008000; }
.tall { height: 1200px; }
button { position: absolute; left: 0; width: 40px; height: 20px; }
#burst { top: 0; }
#smooth { top: 24px; }
</style></head><body>
<div class="sc" id="sc"><div class="inner"></div></div>
<div class="tall" id="tall"></div>
<button id="burst">b</button>
<button id="smooth">s</button>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const sc = document.getElementById("sc")!;
const say = (what: string): void => console.log("OUT " + what);
sc.addEventListener("scrollend", () => say("element"));
document.addEventListener("scrollend", () => say("document"));
window.addEventListener("scrollend", () => say("window"));
// Four scripted scrolls, each in its own task 20 ms apart: Chrome reports four scrollends.
document.getElementById("burst")!.addEventListener("click", () => {
  say("burst-start");
  let n = 0;
  const step = (): void => {
    n++;
    sc.scrollTop = sc.scrollTop + 10;
    if (n < 4) setTimeout(step, 20);
    else setTimeout(() => say("burst-end"), 40);
  };
  setTimeout(step, 0);
});
// One smooth journey: one scrollend, when it lands.
document.getElementById("smooth")!.addEventListener("click", () => {
  say("smooth-start");
  sc.scrollTo({ top: 400, behavior: "smooth" });
  setTimeout(() => say("smooth-end"), 100);
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-scrollend-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
// A wheel gesture (two steps), a second gesture, a page scroll; then the scripted burst; then a
// smooth journey, whose frames advance the animation while the waits let its timers run.
const steps = [
  "wheel #sc 60", "wheel #sc 60", "wait 250",
  "wheel #sc 60", "wait 250",
  "wheel #tall 300", "wait 250",
  "click #burst", "wait 400",
  "click #smooth", "frame 20", "frame 60", "frame 140", "frame 240", "frame 340", "frame 440", "wait 100",
].join(" | ");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = r.stdout.split("\n").map((l) => l.trim());
const at = (what: string): number[] => {
  const hits: number[] = [];
  for (let i = 0; i < out.length; i++) if (out[i] === `OUT ${what}`) hits.push(i);
  return hits;
};
const between = (what: string, from: number, to: number): string[] =>
  out.filter((l, i) => l === `OUT ${what}` && i > from && i < to);

const ends = at("element");
const burst = out.indexOf("OUT burst-start");
const smooth = out.indexOf("OUT smooth-start");
check("the wheel moved the box", at("scroll").length >= 3, `${at("scroll").length} scroll events`);
check("two wheel steps in one gesture fire one scrollend",
  between("element", -1, burst).length === 2, `${between("element", -1, burst).length} before the burst`);
check("the page's own scroll fires scrollend on the document and the window",
  between("document", -1, burst).length === 1 && between("window", -1, burst).length === 1,
  `document ${between("document", -1, burst).length}, window ${between("window", -1, burst).length}`);
check("the box stays quiet for the page's scroll",
  between("element", -1, burst).length === 2, `${between("element", -1, burst).length}`);
// Chrome 158: four instant scripted scrolls in four tasks report four scrollends, not one.
check("four scripted scrolls in four tasks fire four scrollends",
  between("element", burst, smooth).length === 4, `${between("element", burst, smooth).length} for the burst`);
check("a smooth journey fires one scrollend when it lands",
  between("element", smooth, Number.MAX_SAFE_INTEGER).length === 1,
  `${between("element", smooth, Number.MAX_SAFE_INTEGER).length} for the smooth journey`);
check("the burst and the journey ran", burst >= 0 && smooth > burst && ends.length > 0,
  `burst ${burst} smooth ${smooth} ends ${ends.length}`);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
