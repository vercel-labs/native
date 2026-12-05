// A modal dialog is a scroll container, as Chrome's UA sheet has it: content that overflows its
// box is clipped (and scrolls), not painted over the page.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
#dlg { width: 100px; height: 100px; border: 0; padding: 0; background: #dddddd; }
#tall { width: 100px; height: 200px; background: #00aa00; }
</style></head><body>
<dialog id="dlg"><div id="tall"></div></dialog>
<script>
document.getElementById("dlg").showModal();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-dialog-overflow-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);

/** The colour at a CSS coordinate; the snapshot is 2 device px per CSS px. */
function at(x: number, y: number): number[] {
  const o = (Math.round(y * 2) * img.w + Math.round(x * 2)) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}
const near = (p: number[], c: number[], tol: number): boolean =>
  Math.abs(p[0] - c[0]) <= tol && Math.abs(p[1] - c[1]) <= tol && Math.abs(p[2] - c[2]) <= tol;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

// The dialog is 100x100, centred at 50,50; the 100x200 child overflows its bottom edge. Inside
// the dialog the child paints; below the dialog's box it must be clipped, leaving the UA backdrop
// (rgba(0,0,0,0.1)) over the white page rather than the child's green.
check("a modal dialog clips overflowing content", near(at(100, 170), [230, 230, 230], 12), `got ${at(100, 170)}`);
check("content inside the dialog still paints", near(at(100, 90), [0, 170, 0], 12), `got ${at(100, 90)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
