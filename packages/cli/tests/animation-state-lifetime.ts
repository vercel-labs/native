// An element's animation state lives only as long as its element does: a subtree mounted and
// dropped over and over does not leave one state entry per element in the runtime's map, and the
// map returns to its baseline after each removal.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "native-anim-state-"));

writeFileSync(join(dir, "index.html"), `<!doctype html>
<html><head><title>anim state lifetime</title>
<style>.row { color: rgb(1, 2, 3); }</style>
</head><body>
<div id="root"></div>
<script>
let n = 0;
let frame = 0;
const root = document.getElementById('root');
function loop() {
  frame++;
  if (frame % 4 === 0) {
    if (n % 2 === 0) {
      for (let i = 0; i < 100; i++) {
        const d = document.createElement('div');
        d.className = 'row';
        d.textContent = 'row';
        root.appendChild(d);
      }
    } else {
      while (root.firstChild !== null) root.removeChild(root.firstChild);
    }
    n++;
  }
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);
</script></body></html>`);

const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) {
  console.error(b.stderr);
  process.exit(1);
}

// Toggles every fourth frame: frame 4 mounts the 100 rows (n=1), frame 8 drops them (n=2), and so
// on through frame 56 (n=13, dropped); frame 60 mounts again. `animstats` reports the animation
// state map's size after a mount and after two drops.
const steps: string[] = [];
for (let i = 1; i <= 60; i++) {
  steps.push("frame " + String(16 * i));
  if (i === 4 || i === 8 || i === 56) steps.push("animstats");
}

// The page's own states, before any row exists (the document and its generated boxes).
const base = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0 | animstats" } });
const baseline = Number(/^animation states=(\d+)$/m.exec(base.stdout)?.[1] ?? -1);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps.join(" | ") } });
const counts = r.stdout
  .split("\n")
  .map((line) => /^animation states=(\d+)$/.exec(line))
  .filter((m) => m !== null)
  .map((m) => Number(m![1]));

const mounted = counts[0] ?? -1;
const firstDrop = counts[1] ?? -1;
const lastDrop = counts[2] ?? -1;
// A mounted page holds its rows' states; a dropped subtree leaves the map at the page's baseline,
// however many times the cycle ran.
const ok = r.status === 0 && baseline >= 0 && mounted >= baseline + 100 &&
  firstDrop <= baseline + 10 && lastDrop <= baseline + 10 && lastDrop === firstDrop;
console.log(`${ok ? "ok  " : "FAIL"} a dropped subtree leaves no animation state behind`);
if (!ok) console.log(`  baseline ${baseline}, got ${JSON.stringify(counts)} (want mounted >= baseline + 100, both drops <= baseline + 10 and equal)\n${r.stderr}`);
console.log(ok ? "\nall passed" : "\n1 failed");
process.exit(ok ? 0 : 1);
