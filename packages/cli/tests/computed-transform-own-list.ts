// The resolved value of `transform` is the matrix of the `transform` list alone: the individual
// `translate`, `rotate` and `scale` properties compose outside that list, so they move the box
// without showing up in getComputedStyle().transform, which reads `none` when the list holds no
// function. A list whose matrix is a 2D matrix serializes as matrix(), one that isn't as
// matrix3d(), as CSS Transforms Level 2 § 2.1 says.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
.box { position: absolute; left: 0; top: 0; width: 20px; height: 20px; }
#tr { translate: 40px 10px; }
#sc { scale: 2; rotate: 30deg; }
#both { transform: rotate(90deg); translate: 40px; scale: 2; }
#list { transform: translateX(10px) scale(2); }
#none { transform: none; translate: 10px; }
#flat3d { transform: matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1); }
#z { transform: translateZ(10px); }
#ry { transform: rotateY(30deg); translate: 40px; }
#per { transform: perspective(10px); }
#orig { transform: rotate(45deg); transform-origin: 0 0; }
#mix3d { transform: rotateY(30deg); scale: 3; }
</style></head><body>
<div class="box" id="tr"></div>
<div class="box" id="sc"></div>
<div class="box" id="both"></div>
<div class="box" id="list"></div>
<div class="box" id="none"></div>
<div class="box" id="flat3d"></div>
<div class="box" id="z"></div>
<div class="box" id="ry"></div>
<div class="box" id="per"></div>
<div class="box" id="orig"></div>
<div class="box" id="mix3d"></div>
<script>
for (const id of ["tr", "sc", "none", "both", "list", "flat3d", "z", "ry", "per", "orig", "mix3d"]) {
  console.log(id + "=" + getComputedStyle(document.getElementById(id) as HTMLElement).transform);
}
</script>
</body></html>`;

const EXPECTED_LOG = [
  // No transform list at all: the individual properties are not part of its resolved value.
  "tr=none",
  "sc=none",
  "none=none",
  // The list alone, as written, with no share of the individual properties.
  "both=matrix(0, 1, -1, 0, 0, 0)",
  "list=matrix(2, 0, 0, 2, 10, 0)",
  // A 2D matrix is one matrix() call whichever function wrote it.
  "flat3d=matrix(1, 0, 0, 1, 0, 0)",
  // A matrix that leaves the plane serializes as matrix3d(), its sixteen entries by column.
  "z=matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 10, 1)",
  "ry=matrix3d(0.866025, 0, -0.5, 0, 0, 1, 0, 0, 0.5, 0, 0.866025, 0, 0, 0, 0, 1)",
  "per=matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -0.1, 0, 0, 0, 1)",
  // transform-origin turns the painted box, not the resolved matrix.
  "orig=matrix(0.707107, 0.707107, -0.707107, 0.707107, 0, 0)",
  "mix3d=matrix3d(0.866025, 0, -0.5, 0, 0, 1, 0, 0, 0.5, 0, 0.866025, 0, 0, 0, 0, 1)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-computed-transform-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0 | frame 16" } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);

const got = r.stdout.split("\n").filter((line) => line.includes("="));
check(`log lines (${EXPECTED_LOG.length})`, got.length === EXPECTED_LOG.length,
  `got ${got.length}: ${JSON.stringify(got)}`);
for (let i = 0; i < Math.min(got.length, EXPECTED_LOG.length); i++) {
  check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
}

if (failed > 0) {
  console.error(`\n${failed} check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall computed transform checks passed");
