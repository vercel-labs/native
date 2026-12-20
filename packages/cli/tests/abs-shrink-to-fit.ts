// An absolutely positioned box shrinks to fit: width = min(max(preferred minimum, available),
// preferred) (CSS 2.1 10.3.7), so a box narrower than its min-content is still min-content wide.
//   node tests/abs-shrink-to-fit.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=300"><style>
body { margin: 0; font: 12px monospace; }
.post { position: absolute; top: 20px; height: 200px; }
.flag { position: absolute; left: 6px; padding: 3px 7px; }
</style></head><body>
<div class="post" style="width:2px;left:20px">
  <div class="flag" id="a" style="top:10px;white-space:nowrap">REC</div>
  <div class="flag" id="b" style="top:50px;letter-spacing:.1em;white-space:nowrap">REC</div>
  <div class="flag" id="c" style="top:90px">REC</div>
  <div class="flag" id="d" style="top:130px;white-space:nowrap">REC now</div>
  <div class="flag" id="e" style="top:170px">REC now</div>
</div>
<div class="post" style="width:60px;left:220px">
  <div class="flag" id="f" style="top:10px;white-space:nowrap">REC now and then</div>
  <div class="flag" id="g" style="top:50px">REC now and then</div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
for (const id of ["a","b","c","d","e","f","g"]) {
  const el = document.getElementById(id)!;
  out.push(id + "=" + Math.round(el.getBoundingClientRect().width));
}
console.log(out.join(" "));
`;

const dir = mkdtempSync(join(tmpdir(), "native-abs-stf-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const got = r.stdout.trim();
// Chrome 158 draws these widths on the same page.
const want = "a=36 b=39 c=36 d=65 e=36 f=130 g=54";
console.log(`${got === want ? "ok  " : "FAIL"} shrink-to-fit widths${got === want ? "" : ` — got ${got}, want ${want}`}`);
process.exit(got === want ? 0 : 1);
