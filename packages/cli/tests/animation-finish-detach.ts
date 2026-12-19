// Two CSS transitions end in the same frame and the first onfinish handler removes their element:
// every settled handler still runs, in transition-property order, and the frame update survives the
// detach (the element's whole transition list is cleared by the removal). Chrome 158 order is
// opacity then transform, both fired.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; background: #fff; }
#d { width: 20px; height: 20px; background: rgb(255, 0, 0); transition: opacity 100ms linear, transform 100ms linear; }
</style></head><body>
<div id="d"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
const d = document.getElementById("d") as HTMLElement;
const order: string[] = [];
let ended = false;
requestAnimationFrame(() => {
  d.style.opacity = "0";
  d.style.transform = "translateX(10px)";
  const anims = d.getAnimations();
  log("count " + String(anims.length));
  for (const a of anims) {
    (a as any).onfinish = () => {
      order.push((a as any).transitionProperty);
      log("finish " + (a as any).transitionProperty);
      if (order.length === 1) d.remove();
      if (order.length === 2 && !ended) {
        ended = true;
        log("end " + order.join(","));
      }
    };
  }
});
`;

const EXPECTED = [
  // Both transitions started; the handler order below is Chrome 158's.
  "count 2",
  "finish opacity",
  "finish transform",
  "end opacity,transform",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-animation-finish-detach-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0 | frame 50 | frame 150 | frame 300" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

// Pixel check: once both handlers ran and the first removed the box, the pixel is background.
const shot = join(dir, "after.png");
const env2: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "frame 0 | frame 50 | frame 150 | frame 300", NATIVE_SNAPSHOT: shot };
const run2 = spawnSync(exe, [], { encoding: "utf8", env: env2 });
if (run2.status !== 0) throw new Error(`snapshot failed\n${run2.stderr}`);
const img = decodePng(shot);
const at = (10 * img.w + 10) * 4;
const pixel = { r: img.rgba[at], g: img.rgba[at + 1], b: img.rgba[at + 2] };
check("element removed after both finishes", pixel.r > 240 && pixel.g > 240 && pixel.b > 240, JSON.stringify(pixel));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
