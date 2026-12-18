// A button centers its content vertically, as browsers do, and that centering is the same
// alignment align-content asks for (CSS Box Alignment 3 §5.4). An align-content of the button's
// own therefore replaces it: the two must not add up, or `align-content: center` would put the
// content past the middle and `end` would push it out of the button.
//
// Every button is 100 tall and holds one 20px child, so the middle is 40 below its top edge, the
// block-start edge is 0 and the block-end edge is 80.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=400"><style>
html, body { margin: 0; padding: 0; background: #ffffff; }
.b { position: absolute; left: 10px; width: 100px; height: 100px; padding: 0; border: 0;
     margin: 0; background: #eeeeee; font: 16px monospace; line-height: 20px; }
#b-default { top: 10px; }
#b-center { top: 120px; align-content: center; }
#b-start { top: 230px; align-content: start; }
#b-end { top: 340px; align-content: end; }
.k { width: 20px; height: 20px; background: #333333; }
</style></head><body>
<button class="b" id="b-default"><div class="k"></div></button>
<button class="b" id="b-center"><div class="k"></div></button>
<button class="b" id="b-start"><div class="k"></div></button>
<button class="b" id="b-end"><div class="k"></div></button>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const one = (v: number): number => Math.round(v * 10) / 10;
    for (const id of ["b-default", "b-center", "b-start", "b-end"]) {
      const el = document.getElementById(id) as Element;
      const box = el.getBoundingClientRect();
      const child = el.firstElementChild!.getBoundingClientRect();
      console.log(id + " shift=" + one(child.top - box.top));
    }
  });
});
`;

const EXPECTED: [string, string, number][] = [
  ["a button with no align-content centers its content once", "b-default", 40],
  ["align-content: center replaces that centering instead of adding to it", "b-center", 40],
  ["align-content: start keeps the content at the block-start edge", "b-start", 0],
  ["align-content: end puts the content at the block-end edge", "b-end", 80],
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-button-align-content-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const rejected = `${b.stdout}${b.stderr}`.split("\n").find((l) => l.includes("'align-content'"));
if (rejected !== undefined) throw new Error(`the build rejects align-content: ${rejected}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const shift = new Map<string, number>();
for (const line of r.stdout.split("\n")) {
  const m = /^(\S+) shift=(-?[\d.]+)$/.exec(line);
  if (m !== null) shift.set(m[1], Number(m[2]));
}

for (const [name, id, want] of EXPECTED) {
  const got = shift.get(id);
  check(name, got !== undefined && Math.abs(got - want) <= 0.1, `want ${want}, got ${got}`);
}

if (failed > 0) {
  console.error(`\n${failed} button align-content check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall button align-content checks passed");
