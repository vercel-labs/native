// A top-layer box inside a display:none ancestor draws nothing: a browser lays it out as part of
// that ancestor, so a dialog the page still has open inside a dialog it closed stays off screen
// until the ancestor draws again.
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
dialog { width: 100px; height: 60px; border: 0; padding: 0; }
#outer { background: #00aa00; top: 0; }
#inner { background: #dd0000; top: 0; }
#shown { background: #0000cc; top: 140px; }
</style></head><body>
<dialog id="outer"><dialog id="inner"></dialog></dialog>
<dialog id="shown"></dialog>
<script>
document.getElementById("inner").showModal();
document.getElementById("outer").showModal();
document.getElementById("shown").showModal();
document.getElementById("outer").close();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-top-layer-closed-ancestor-"));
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

// #shown draws blue below the others. #inner is still open as a modal dialog, but the #outer
// dialog around it was closed, so neither box draws: the centre is the page's white.
check("an open dialog draws", near(at(100, 170), [0, 0, 204], 12), `got ${at(100, 170)}`);
check("a modal dialog inside a closed dialog draws nothing", near(at(100, 100), [255, 255, 255], 4),
  `got ${at(100, 100)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
