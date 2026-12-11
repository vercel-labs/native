// offsetTop/offsetLeft when the body is the offsetParent: a static body measures from the
// initial containing block (so its margin, border and padding all show), while a positioned body
// measures from its border box origin. Chrome's values are the reference:
//   static   flow 23 23  abs 20 30
//   relative flow 15 15  abs 25 35
//   npm test
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
html { margin: 0; }
body { margin: 8px; border: 5px solid black; padding: 10px; }
#flow { height: 5px; }
#abs { position: absolute; top: 20px; left: 30px; width: 5px; height: 5px; }
</style></head><body>
<div id="flow"></div>
<div id="abs"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };

const body = document.body as HTMLElement;
const flow = document.getElementById("flow") as HTMLElement;
const abs = document.getElementById("abs") as HTMLElement;
const values = (): string =>
  flow.offsetTop + " " + flow.offsetLeft + " " + abs.offsetTop + " " + abs.offsetLeft;

requestAnimationFrame(() => {
  // A static body: offsets are page coordinates, so its margin, border and padding show.
  log("static " + values() + " parents " +
    String(flow.offsetParent === (body as unknown as Element)) + " " +
    String(abs.offsetParent === (body as unknown as Element)));
  body.style.setProperty("position", "relative");
  requestAnimationFrame(() => {
    // A positioned body: offsets are measured from its border box origin, without its page
    // offset (Chrome's behavior; the WPT cssom-view offset tests are the reference).
    log("relative " + values() + " parents " +
      String(flow.offsetParent === (body as unknown as Element)) + " " +
      String(abs.offsetParent === (body as unknown as Element)));
  });
});
`;

const EXPECTED_LOG = [
  "static 23 23 20 30 parents true true",
  "relative 15 15 25 35 parents true true",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-geometry-offset-body-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame | frame" },
});
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
const want = EXPECTED_LOG;
check(`log lines (${want.length})`, got.length === want.length, `got ${got.length}: ${JSON.stringify(got.slice(want.length))}`);
const n = Math.min(got.length, want.length);
for (let i = 0; i < n; i++) check(want[i], got[i] === want[i], `got ${JSON.stringify(got[i])}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
