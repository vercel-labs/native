// text-wrap: balance measures the visible words. A run of collapsed newlines is one space on the
// screen, so a balanced block must lay it out (and finish) as if the newlines were spaces: the
// empties white-space collapsing drops must not reach the least-squares split, where they would
// turn a hundred thousand characters into a hundred thousand words and freeze the app.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

if (process.platform !== "darwin" && process.platform !== "linux") {
  console.log("ok   skipped: needs the native app build");
  console.log("\nall passed");
  process.exit(0);
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=400"><style>
body { margin: 0; font: 16px Helvetica; line-height: 20px; color: black; }
.row { width: 200px; }
</style></head><body>
<div class="row" id="n" style="text-wrap: balance"></div>
<div class="row" id="s" style="text-wrap: balance"></div>
<div class="row" id="w"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
// 100,000 newlines between the first two words: white-space: normal collapses them to one space,
// so the block still wraps to the few lines balance works on. The text is set after the parse so
// the same run reaches the layout as a text-node mutation.
const words = ["alfa", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
               "india", "juliet", "kilo", "lima", "mike"];
const rest = words.slice(1).join(" ");
(document.getElementById("n") as HTMLElement).textContent = "alfa" + "\\n".repeat(100000) + rest;
(document.getElementById("s") as HTMLElement).textContent = words.join(" ");
(document.getElementById("w") as HTMLElement).textContent = words.join(" ");

interface Line { left: number; width: number; }
function lines(id: string): Line[] {
  const el = document.getElementById(id)!;
  const range = document.createRange();
  range.selectNodeContents(el);
  const out: Line[] = [];
  for (const r of range.getClientRects()) out.push({ left: r.left, width: r.width });
  return out;
}
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    for (const id of ["n", "s", "w"]) {
      console.log(id + "w=" + lines(id).map((l) => l.width.toFixed(1)).join(","));
      console.log(id + "h=" + (document.getElementById(id) as HTMLElement).getBoundingClientRect().height);
    }
  });
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-balance-newlines-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stdout ?? ""}\n${b.stderr}`);

const png = join(dir, "out.png");
const started = Date.now();
const r = spawnSync(exe, [], {
  encoding: "utf8", timeout: 15000,
  env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame | frame" },
});
const elapsed = Date.now() - started;
check("the balanced block with 100,000 collapsed newlines renders without stalling",
  r.status === 0 && elapsed < 5000, `status ${r.status}, ${elapsed} ms\n${r.stderr.slice(-800)}`);
if (r.status !== 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}

const logged: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^([a-z]+)=([-\d.,]*)$/.exec(line.trim());
  if (m) logged[m[1]] = m[2];
}
const widths = (id: string): number[] => (logged[id + "w"] ?? "").split(",").filter(Boolean).map(Number);
const height = (id: string): number => Number(logged[id + "h"] ?? "0");
const spread = (ws: number[]): number => Math.max(...ws) - Math.min(...ws);

// One space and 100,000 collapsed newlines are the same line-breaking input.
check("the collapsed newlines give the space layout's line widths",
  widths("n").length === widths("s").length &&
  widths("n").every((w, i) => Math.abs(w - widths("s")[i]) <= 0.2),
  `${widths("n").join("/")} against ${widths("s").join("/")}`);
// The visible words wrap to a few lines, so balance applies; and it never leaves a block more
// uneven than the ordinary breaker did (Chrome balances the same words the same way).
check("the block wraps to a few lines, so balance applies",
  widths("s").length >= 2 && widths("s").length <= 6 && height("s") > 0,
  `${widths("s").length} lines, ${height("s")}px tall`);
check("balance does not leave the block more uneven than wrapping did",
  spread(widths("s")) <= spread(widths("w")),
  `balanced ${widths("s").map((w) => w.toFixed(0)).join("/")} against wrapped ${widths("w").map((w) => w.toFixed(0)).join("/")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
