// A dialog that carries a popover attribute still draws when it is open — the popover sheet's
// display: none belongs to a popover that is not open — and a dialog shown as a popover draws
// too. Its ::backdrop stays clear: the dimming belongs to the modal dialog.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
dialog { width: 100px; height: 60px; border: 0; padding: 0; }
#modal { background: #00aa00; top: 0; }
#pop { background: #0000cc; top: 140px; }
</style></head><body>
<dialog popover id="modal"></dialog>
<dialog popover id="pop"></dialog>
<script>
document.getElementById("modal").showModal();
document.getElementById("pop").showPopover();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-popover-dialog-display-"));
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

// The modal dialog dims the page once with its backdrop; the popover dialog's backdrop adds
// nothing, so the corner is one dim (255 * 0.9), not two.
check("a dialog with a popover attribute draws when open", near(at(100, 100), [0, 170, 0], 12), `got ${at(100, 100)}`);
check("a dialog shown as a popover draws", near(at(100, 170), [0, 0, 204], 12), `got ${at(100, 170)}`);
check("a popover dialog's backdrop is transparent", near(at(10, 10), [229, 229, 229], 6), `got ${at(10, 10)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
