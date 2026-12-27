// offsetLeft/offsetTop subtract the offsetParent's own border on the matching axis: offsetLeft
// the left border, offsetTop the top border. Chrome's values are the reference; the repro below
// has a 20px top border and a 2px left border, so a horizontal offset that subtracts the top
// border comes out 18px short.
//   npm test
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
html, body { margin: 0; }
#p { position: relative; border-top: 20px solid black; border-left: 2px solid black;
     border-right: 6px solid black; border-bottom: 4px solid black; width: 100px; height: 100px; }
#abs { position: absolute; left: 10px; top: 10px; width: 10px; height: 10px; }
#flow { width: 10px; height: 10px; margin: 10px; }
</style></head><body>
<div id="p"><div id="abs"></div><div id="flow"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };

const p = document.getElementById("p") as HTMLElement;
const abs = document.getElementById("abs") as HTMLElement;
const flow = document.getElementById("flow") as HTMLElement;

requestAnimationFrame(() => {
  // An absolutely positioned child: left/top are measured from the padding edge already, so the
  // offsets match them once each border is subtracted on its own axis.
  log("abs offset " + abs.offsetLeft + " " + abs.offsetTop +
    " parent " + String(abs.offsetParent === (p as unknown as Element)));
  // An in-flow child: its margin from the padding edge, again per axis.
  log("flow offset " + flow.offsetLeft + " " + flow.offsetTop +
    " parent " + String(flow.offsetParent === (p as unknown as Element)));
});
`;

const EXPECTED_LOG = [
  "abs offset 10 10 parent true",
  "flow offset 10 10 parent true",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-geometry-offset-borders-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
const want = EXPECTED_LOG;
check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got.slice(want.length))}`);
const n = Math.min(got.length, want.length);
for (let i = 0; i < n; i++) check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
