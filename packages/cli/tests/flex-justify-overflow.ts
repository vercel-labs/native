// A flex line with negative free space: justify-content's spacing modes fall back to the
// alignment they name, so space-around and space-evenly pack the items at the main-start edge
// instead of spacing them out with negative room, which would make adjacent items overlap. The
// fallbacks are `safe center` (which the overflow puts at the start) and `flex-start`, and the
// same rules give a lone overflowing item the start edge (CSS Align 5.4).
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Each row holds four 20px items; the containers are 120px wide (40px of free space) or 60px
// wide (20px short), and the column containers are the same in the block axis. Every container
// carries 10px of padding on the main-start side, so a packed line starts 10px in.
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
body { margin: 0; font: 10px/1 sans-serif; }
.row { display: flex; width: 120px; height: 10px; padding-left: 10px; }
.tight { width: 60px; }
.item { flex: 0 0 20px; height: 10px; background: rgb(0, 0, 0); }
.col { display: flex; flex-direction: column; width: 20px; height: 120px; padding-top: 10px; }
.col .item { flex: 0 0 20px; width: 20px; }
.tall { height: 60px; }
</style></head><body>
<!-- Room to spare: half a share on either end for space-around, a full share for space-evenly,
     and the space spread between the items for space-between. -->
<div class="row" id="around" style="justify-content: space-around">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<div class="row" id="evenly" style="justify-content: space-evenly">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<div class="row" id="between" style="justify-content: space-between">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<!-- Overflow: every one of them packs at the main-start edge, overflowing the end edge only. -->
<div class="row tight" id="aroundTight" style="justify-content: space-around">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<div class="row tight" id="evenlyTight" style="justify-content: space-evenly">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<div class="row tight" id="betweenTight" style="justify-content: space-between">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<!-- A lone overflowing item takes the edge its fallback names, not a negative offset. -->
<div class="row tight" id="oneAround" style="justify-content: space-around">
  <div class="item" style="flex-basis: 80px"></div>
</div>
<!-- The same rules in the block axis. -->
<div class="col" id="colAround" style="justify-content: space-around">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<div class="col tall" id="colEvenlyTight" style="justify-content: space-evenly">
  <div class="item"></div><div class="item"></div><div class="item"></div><div class="item"></div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `const round = (n: number): number => Math.round(n * 100) / 100;
function row(id: string): void {
  const box = document.getElementById(id) as HTMLElement;
  const base = box.getBoundingClientRect();
  const parts: string[] = [];
  for (let i = 0; i < box.children.length; i++) {
    parts.push(String(round((box.children[i] as HTMLElement).getBoundingClientRect().left - base.left)));
  }
  console.log("row " + id + " " + parts.join(","));
}
function col(id: string): void {
  const box = document.getElementById(id) as HTMLElement;
  const base = box.getBoundingClientRect();
  const parts: string[] = [];
  for (let i = 0; i < box.children.length; i++) {
    parts.push(String(round((box.children[i] as HTMLElement).getBoundingClientRect().top - base.top)));
  }
  console.log("col " + id + " " + parts.join(","));
}
row("around"); row("evenly"); row("between");
row("aroundTight"); row("evenlyTight"); row("betweenTight"); row("oneAround");
col("colAround"); col("colEvenlyTight");
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-flex-justify-overflow-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 1" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = `${r.stdout}${r.stderr}`;

const got = (prefix: string, id: string): number[] => {
  const line = out.split("\n").find((l) => l.startsWith(`${prefix} ${id} `));
  if (line === undefined) throw new Error(`no ${prefix} ${id} in:\n${out}`);
  return line.trim().split(" ")[2].split(",").map(Number);
};

/** Whether every position is within `tolerance` of the one expected, in order. */
function near(actual: number[], expected: number[], tolerance = 0.5): boolean {
  return actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
}

/** Whether no item starts before the one before it ends, the overlap the bug produced. */
function apart(positions: number[], size = 20): boolean {
  return positions.every((v, i) => i === 0 || v >= positions[i - 1] + size);
}

// 40px of free space over four items: space-around puts 5px at each edge and 10px between, while
// space-evenly puts a 40/5 = 8px share at each edge and between every pair.
check("space-around spreads half shares to the edges when the line has room",
  near(got("row", "around"), [15, 45, 75, 105]), String(got("row", "around")));
check("space-evenly spreads full shares, edges included, when the line has room",
  near(got("row", "evenly"), [18, 46, 74, 102]), String(got("row", "evenly")));
check("space-between keeps the end edges flush when the line has room",
  near(got("row", "between"), [10, 43.33, 76.67, 110], 0.02), String(got("row", "between")));

// 20px short: all three spacing modes fall back, and nothing overlaps.
const aroundTight = got("row", "aroundTight");
const evenlyTight = got("row", "evenlyTight");
const betweenTight = got("row", "betweenTight");
check("an overflowing space-around line packs at the main-start edge",
  near(aroundTight, [10, 30, 50, 70]), String(aroundTight));
check("an overflowing space-evenly line packs at the main-start edge",
  near(evenlyTight, [10, 30, 50, 70]), String(evenlyTight));
check("an overflowing space-between line packs at the main-start edge",
  near(betweenTight, [10, 30, 50, 70]), String(betweenTight));
check("no overflowing line overlaps two adjacent items",
  apart(aroundTight) && apart(evenlyTight) && apart(betweenTight),
  `${aroundTight} / ${evenlyTight} / ${betweenTight}`);
check("a lone overflowing item under space-around takes the start edge",
  near(got("row", "oneAround"), [10]), String(got("row", "oneAround")));

// The block axis reads the same way.
const colAround = got("col", "colAround");
const colEvenlyTight = got("col", "colEvenlyTight");
check("space-around in a column spreads half shares to the edges", near(colAround, [15, 45, 75, 105]),
  String(colAround));
check("an overflowing space-evenly column packs at the block-start edge",
  near(colEvenlyTight, [10, 30, 50, 70]), String(colEvenlyTight));
check("no column overlaps two adjacent items", apart(colAround) && apart(colEvenlyTight),
  `${colAround} / ${colEvenlyTight}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
