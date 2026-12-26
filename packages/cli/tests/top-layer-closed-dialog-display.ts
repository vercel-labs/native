// A dialog closed in the same frame as a focus move that restyles an ancestor dialog must stop
// drawing: the UA sheet's `dialog:not([open]) { display: none; }` has to reach it even though the
// ancestor's restyle covers it (the ancestor may take the inherited-only fast path, which styles
// no descendant whose own cascade changed).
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
#top { background: #0000cc; top: 0; }
#middle { background: #00aa00; top: 0; }
#hidden { background: #dd0000; top: 140px; }
</style></head><body>
<dialog id="top"><dialog id="middle"><dialog id="hidden"><dialog id="child"></dialog></dialog></dialog></dialog>
<script>
document.getElementById("child").showModal();
document.getElementById("hidden").showModal();
document.getElementById("middle").showModal();
document.getElementById("top").showModal();
document.getElementById("hidden").close();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-top-layer-closed-display-"));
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

// #top is open and draws blue at the centre; #hidden was closed and its author top: 140px puts
// its red box in the rows below it. A closed dialog draws nothing there.
check("an open dialog still draws", near(at(100, 100), [0, 0, 204], 12), `got ${at(100, 100)}`);
check("a closed dialog stops drawing", near(at(100, 170), [255, 255, 255], 4), `got ${at(100, 170)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
