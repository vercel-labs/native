// Top-layer boxes stack in the order they were shown, whatever their DOM nesting: a dialog nested
// inside another must not be painted as part of the outer dialog's subtree.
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
#outer { background: #00aa00; }
#inner { background: #dddd00; }
</style></head><body>
<dialog id="outer"><dialog id="inner"></dialog></dialog>
<script>
document.getElementById("inner").showModal();
document.getElementById("outer").showModal();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-top-layer-nested-"));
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

// Both dialogs are 100x60, centred at 50,70. Inner was shown first, outer second, so the outer
// (green) covers the inner (yellow) at the centre.
check("a top-layer box stacks by show order, not DOM nesting",
  near(at(100, 100), [0, 170, 0], 12), `got ${at(100, 100)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
