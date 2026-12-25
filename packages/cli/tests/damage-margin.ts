// Damage-limited painting: a box whose bottom margin grows moves the boxes after it without
// moving its own border box. The frame's damage has to reach the moved siblings, or they are
// repainted in their old places.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=320"><style>
html, body { margin: 0; background: #ffffff; }
/* A fixed-size panel: the margin change inside it must not relayout the page, so the frame can
   stay damage-limited instead of falling back to a full layout. */
#panel { position: absolute; left: 10px; top: 10px; width: 200px; height: 200px; background: #ffffff; }
#a { width: 200px; height: 30px; background: #ff0000; }
#b { width: 200px; height: 30px; background: #0000ff; }
#c { width: 200px; height: 30px; background: #00aa00; }
</style></head><body>
<div id="panel"><div id="a"></div><div id="b"></div><div id="c"></div></div>
<script src="app.ts"></script>
</body></html>`;

// On the second frame the first box's bottom margin grows: its own border box stays where it
// was, while the two boxes after it move down by the margin.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  if (n === 2) {
    const a = document.getElementById("a") as HTMLElement;
    a.style.marginBottom = "40px";
  }
  if (n < 6) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-margin-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const steps = "frame 16 | frame 33 | frame 50 | frame 67 | frame 84 | frame 100";
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_STEPS: steps,
    NATIVE_INCREMENTAL_LAYOUT: "1",
    NATIVE_DAMAGE_STATS: "1",
  },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const frames: number[][][] = [];
for (const line of r.stderr.split("\n")) {
  const m = /^native: damage rects (.+)$/.exec(line);
  if (m === null) continue;
  frames.push(m[1].split(";").map((rect) => rect.split(",").map(Number)));
}

function covers(rect: number[], x: number, y: number): boolean {
  return x >= rect[0] && x <= rect[0] + rect[2] && y >= rect[1] && y <= rect[1] + rect[3];
}

// The panel is at (10,10); the boxes are 30px tall and the margin adds 40px, so after the
// change #b sits at y 80..110 and #c at y 110..140.
const bNew = [110, 95];
const cNew = [110, 125];
const anyFrame = frames[frames.length - 1] ?? [];
check("the margin change stayed damage-limited", frames.length > 0,
  `${frames.length} damaged frames`);
check("the damage reaches the first moved sibling",
  anyFrame.some((rect) => covers(rect, bNew[0], bNew[1])),
  `damage ${JSON.stringify(anyFrame)}, #b at ${JSON.stringify(bNew)}`);
check("the damage reaches the second moved sibling",
  anyFrame.some((rect) => covers(rect, cNew[0], cNew[1])),
  `damage ${JSON.stringify(anyFrame)}, #c at ${JSON.stringify(cNew)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
