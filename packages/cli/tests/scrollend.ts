// scrollend: a scroller that stops moving fires the event once, after its last scroll — on the box
// that scrolled, and on the document and window when the page itself moved.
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
</style></head><body>
<div class="sc" id="sc"><div class="inner"></div></div>
<div class="tall" id="tall"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const sc = document.getElementById("sc")!;
const say = (what: string): void => console.log("OUT " + what);
sc.addEventListener("scroll", () => say("scroll"));
sc.addEventListener("scrollend", () => say("element"));
document.addEventListener("scrollend", () => say("document"));
window.addEventListener("scrollend", () => say("window"));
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
// Two wheel steps in one gesture, then a second gesture, then the page itself scrolls.
const steps = "wheel #sc 60 | wheel #sc 60 | wait 250 | wheel #sc 60 | wait 250 | wheel #tall 300 | wait 250";
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = r.stdout.split("\n").map((l) => l.trim());
const at = (what: string): number[] => {
  const hits: number[] = [];
  for (let i = 0; i < out.length; i++) if (out[i] === `OUT ${what}`) hits.push(i);
  return hits;
};
const scrolls = at("scroll");
const ends = at("element");
const docs = at("document");
const wins = at("window");
check("the wheel scrolled the box", scrolls.length >= 3, `${scrolls.length} scroll events`);
check("two steps of one gesture fire one scrollend", ends.length === 2, `${ends.length} scrollend events`);
check("a second gesture fires its own scrollend", ends.length === 2, `${ends.length} scrollend events`);
check("the page's own scroll fires scrollend on the document and the window",
  docs.length === 1 && wins.length === 1, `document ${docs.length}, window ${wins.length}`);
check("the box stays quiet for the page's scroll",
  docs.length === 0 || wins.length === 0 || (ends[ends.length - 1] < Math.min(...docs, ...wins)),
  `element ${ends}, document ${docs}, window ${wins}`);

if (failed > 0) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
