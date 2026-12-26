// Blurred box shadows painted again on later frames: the Linux host keeps a blurred shadow's
// finished layer and draws it back when a frame repaints the same shadow, so a run that draws
// kept layers must be the same bytes as a run with them turned off (NATIVE_SHADOW_CACHE=0), which
// blurs every shadow fresh on every frame. Every frame is a full repaint (NATIVE_DAMAGE=0) and one
// box moves away and back, so kept layers are drawn for the shadows that stayed and for the box
// at either place; NATIVE_SHADOW_CACHE_STATS shows they were.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "linux") {
  console.log("skipped: the kept shadow layers are the Linux host's");
  process.exit(0);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=360, height=300"><style>
body { margin: 0; background: #f8fafc; }
.card { position: absolute; width: 120px; height: 70px; background: #ffffff; border-radius: 12px; }
#sm { left: 20px; top: 20px; box-shadow: 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1); }
#lg { left: 200px; top: 20px; box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1); }
#xl { left: 20px; top: 150px; border-radius: 0; box-shadow: 0 25px 50px -12px rgb(79 70 229 / 0.4); }
#turned { left: 210px; top: 170px; transform: scale(1.25); box-shadow: 0 0 12px 2px #0000ff; }
#tick { position: absolute; left: 0; top: 290px; width: 10px; height: 10px; background: #000000; }
</style></head><body>
<div class="card" id="sm"></div>
<div class="card" id="lg"></div>
<div class="card" id="xl"></div>
<div class="card" id="turned"></div>
<div id="tick"></div>
<script src="app.ts"></script>
</body></html>`;

// Each frame flips the marker's colour and moves #lg 30px down on odd frames, back on even ones,
// so after an even number of frames the page is as it started.
const SCRIPT = `
let n = 0;
const tick = document.getElementById("tick") as HTMLElement;
const lg = document.getElementById("lg") as HTMLElement;
const show = (): void => {
  tick.style.backgroundColor = n % 2 === 1 ? "#ff0000" : "#000000";
  lg.style.top = n % 2 === 1 ? "50px" : "20px";
};
show();
const step = (): void => {
  n++;
  show();
  requestAnimationFrame(step);
};
requestAnimationFrame(step);
`;

const dir = mkdtempSync(join(tmpdir(), "native-box-shadow-repaint-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) {
  console.error(`native: build failed\n${b.stderr}`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(1);
}

interface Run {
  png: Buffer;
  drawn: number;
  kept: number;
}

function render(name: string, frames: number, cache: boolean): Run {
  const png = join(dir, `${name}.png`);
  const steps = Array.from({ length: frames }, (_, i) => `frame ${i * 16}`).join(" | ");
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: steps,
                                   NATIVE_DAMAGE: "0", NATIVE_SHADOW_CACHE: cache ? "1" : "0",
                                   NATIVE_SHADOW_CACHE_STATS: "1" };
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  const count = (what: string): number =>
    r.stderr.split("\n").filter((line) => line === `native: shadow layer ${what}`).length;
  return { png: readFileSync(png), drawn: count("drawn"), kept: count("kept") };
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` (${detail})`}`);
}

const freshBack = render("fresh-back", 8, false);
const keptBack = render("kept-back", 8, true);
const freshMoved = render("fresh-moved", 7, false);
const keptMoved = render("kept-moved", 7, true);
check("with the cache off no layer is kept or drawn",
      freshBack.drawn + freshBack.kept + freshMoved.drawn + freshMoved.kept === 0);
check("the repainted frames draw kept layers", keptBack.drawn > 0 && keptMoved.drawn > 0,
      `drawn ${keptBack.drawn} and ${keptMoved.drawn}`);
check("the box that moved is kept at both places", keptBack.kept >= 8 && keptMoved.kept >= 8,
      `kept ${keptBack.kept} and ${keptMoved.kept}`);
check("kept layers paint the bytes of fresh blurs, the box back", keptBack.png.equals(freshBack.png));
check("kept layers paint the bytes of fresh blurs, the box moved", keptMoved.png.equals(freshMoved.png));
check("the two states differ, so the frames did repaint", !freshBack.png.equals(freshMoved.png));

rmSync(dir, { recursive: true, force: true });
process.exit(failed === 0 ? 0 : 1);
