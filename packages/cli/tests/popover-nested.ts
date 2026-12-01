// Showing a popover hides the auto popovers above the nearest popover that holds it; an ancestor
// popover stays open, and its box keeps painting.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
::backdrop { display: none; }
#outer { left: 0; top: 0; right: auto; bottom: auto; margin: 0; border: 0; padding: 0;
  width: 100px; height: 40px; background: #00aa00; }
#inner { left: 150px; top: 150px; right: auto; bottom: auto; margin: 0; border: 0; padding: 0;
  width: 10px; height: 10px; background: #0000ff; }
</style></head><body>
<div id="outer" popover=auto><div id="inner" popover=auto></div></div>
<script>
document.getElementById("outer").showPopover();
document.getElementById("inner").showPopover();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-popover-nested-"));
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

// The outer popover's 100x40 green box at the viewport corner must still paint after the inner
// auto popover is shown; showing the inner used to hide its ancestor.
check("a popover holding another popover stays open", near(at(50, 20), [0, 170, 0], 12), `got ${at(50, 20)}`);
check("and the inner popover paints", near(at(155, 155), [0, 0, 255], 12), `got ${at(155, 155)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
