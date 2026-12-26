// A fixed box inside a top-layer box is placed — and painted — against the viewport, once: an
// ancestor above the top layer (here `contain: layout`) does not place it, and the box's own
// subtree is not painted a second time by the tree walk.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
::backdrop { display: none; }
#outer { contain: layout; }
#fixed { position: fixed; top: 0; left: 0; width: 20px; height: 20px; background: rgba(0, 0, 0, 0.5); }
</style></head><body>
<div id="outer"><dialog id="d"><div id="fixed"></div></dialog></div>
<script>
document.getElementById("d").showModal();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-top-layer-fixed-child-"));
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

// The page has the default 8 px body margin. The fixed child is 20x20 at the viewport's top-left
// and half-transparent black: over the white page it reads 128. One body margin down it would be
// at 8,8 (white at 5,5); painted twice it would read 64.
check("a fixed box in a top-layer dialog sits at the viewport's corner",
  near(at(5, 5), [128, 128, 128], 12), `got ${at(5, 5)}`);
check("and it is painted once", near(at(15, 15), [128, 128, 128], 12), `got ${at(15, 15)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
