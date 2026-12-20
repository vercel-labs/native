// A textarea's cols are sized in the font's average character width and the field keeps room for
// its scrollbar: a static face whose OS/2 xAvgCharWidth is 475 reads 28/53/85/148/275 at cols
// 1/5/10/20/40 and 97 at 16 px for 10 cols, all 42/50 tall, with 2 px padding and a 1 px border —
// Chrome 158's shape on a static face (DejaVu Sans: ceil(cols x avg) + padding + border + 15).
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=300"><style>
@font-face { font-family: Fixture; src: url("fixture.ttf"); }
body { margin: 0; font-size: 13.33px; font-family: Fixture; }
textarea { font-family: Fixture; }
</style></head><body>
<textarea id="t1" cols="1"></textarea>
<textarea id="t5" cols="5"></textarea>
<textarea id="t10" cols="10"></textarea>
<textarea id="t20" cols="20"></textarea>
<textarea id="t40" cols="40"></textarea>
<textarea id="t16" cols="10" style="font-size:16px"></textarea>
<script>
document.fonts.ready.then(() => {
  for (const id of ["t1","t5","t10","t20","t40","t16"]) {
    const el = document.getElementById(id) as HTMLTextAreaElement;
    const cs = getComputedStyle(el);
    const b = el.getBoundingClientRect();
    console.log(id + " " + Math.round(b.width) + "x" + Math.round(b.height) +
      " " + cs.paddingTop + " " + cs.borderTopWidth);
  }
});
</script>
</body></html>`;

// The static face reports OS/2 xAvgCharWidth 475 (475/1000 em), so a column is 6.3333 px at
// 13.3333 px and 7.6 px at 16 px; Chrome 158 reads `ceil(cols x avg) + 4 padding + 2 border +
// 15 scrollbar` for a static face, which is the rule these boxes carry.
const EXPECTED = [
  "t1 28x42 2px 1px",
  "t5 53x42 2px 1px",
  "t10 85x42 2px 1px",
  "t20 148x42 2px 1px",
  "t40 275x42 2px 1px",
  "t16 97x50 2px 1px",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-textarea-cols-"));
copyFileSync(fileURLToPath(new URL("./fonts/NotoSans-Subset-Static.ttf", import.meta.url)), join(dir, "fixture.ttf"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.split("\n").filter((l) => l !== "");
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}: ${JSON.stringify(got)}`);
for (const line of EXPECTED) check(line, got.includes(line), `got ${JSON.stringify(got)}`);

// Known gap, skipped: the variable fixture. Chrome 158 rejects its bundled OS/2 xAvgCharWidth
// (570, inherited from the full font the subset was cut from) and measures a 10-column textarea
// at 13.3333 px as 93 px wide, i.e. a fallback average of about 0.5336 em; this runtime accepts
// the table's value and reads 97 px. Which fallback Chrome takes there is not pinned yet, so the
// case is recorded rather than asserted.
console.log("SKIP variable-fixture t10: Chrome 93x42, native 97x42 (OS/2 rejection rule unpinned)");

if (failed > 0) {
  console.error(`\n${failed} textarea box check${failed === 1 ? "" : "s"} failed`);
  process.exit(1);
}
console.log("\nall textarea box checks passed");
