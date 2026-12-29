// Damage-limited painting: a change nested inside a box can grow that box, and the box's growth
// moves the boxes after it. The frame's damage has to reach those siblings even though the change
// is not the box itself — the walk up from the changed node has to compare the box it climbs
// through, not the node it started from.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=320"><style>
html, body { margin: 0; background: #ffffff; }
/* A fixed-size panel: the growth inside it must not relayout the page, so the frame can stay
   damage-limited instead of falling back to a full layout. */
#panel { position: absolute; left: 10px; top: 10px; width: 200px; height: 200px; background: #ffffff; }
/* The box that grows is #inner, and the change is made in its child: the marked node is #grow. */
/* The growth is the nested box's, and the padding under it keeps #after out of the grown box's
   own damage (which reaches 24px past it), so only the box that grew can cover #after. */
#inner { width: 200px; padding-bottom: 40px; }
#grow { width: 200px; height: 30px; background: #ff0000; }
#after { width: 200px; height: 30px; background: #00aa00; }
</style></head><body>
<div id="panel"><div id="inner"><div id="grow"></div></div><div id="after"></div></div>
<script src="app.ts"></script>
</body></html>`;

// On the second frame the nested box grows by 40px, so #inner grows with it and #after — its
// following sibling — moves down by the same amount. The padding box under the grown box keeps
// #after out of the grown box's own damage (which reaches 24px past it), so only the box that
// grew can cover #after's new place.
const SCRIPT = `
let n = 0;
function tick(): void {
  n++;
  if (n === 2) {
    const grow = document.getElementById("grow") as HTMLElement;
    grow.style.height = "70px";
  }
  if (n < 6) requestAnimationFrame(tick);
}
requestAnimationFrame(tick);
`;

const dir = mkdtempSync(join(tmpdir(), "native-damage-nested-"));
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

// #panel is at (10,10); #grow is 70px tall after the change with 40px of padding under it, so
// #inner is 110px and the box after it, #after, sits at y 120..150, its middle around (110, 135).
const afterNew = [110, 135];
const anyFrame = frames[frames.length - 1] ?? [];
check("the nested growth stayed damage-limited", frames.length > 0,
  `${frames.length} damaged frames`);
check("the damage reaches the sibling the growth moved",
  anyFrame.some((rect) => covers(rect, afterNew[0], afterNew[1])),
  `damage ${JSON.stringify(anyFrame)}, #after at ${JSON.stringify(afterNew)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
