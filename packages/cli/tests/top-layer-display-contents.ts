// display: contents on a top-layer element — and on its ::backdrop — computes to block, so the
// dialog draws its own box instead of dissolving into its children.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
body { margin: 0; }
::backdrop { display: contents; }
#d { display: contents; width: 100px; height: 60px; border: 0; padding: 0; background: #00aa00; }
</style></head><body>
<dialog id="d"></dialog>
<script>
document.getElementById("d").showModal();
requestAnimationFrame(() => {
  const d = document.getElementById("d");
  console.log("dc display " + getComputedStyle(d).display + " " + getComputedStyle(d, "::backdrop").display);
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-top-layer-display-contents-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 0|frame 16", NATIVE_SNAPSHOT: png } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const out = `${r.stdout}${r.stderr}`;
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

check("display: contents computes to block on a top-layer dialog and its ::backdrop",
  out.includes("dc display block block"), `got ${JSON.stringify(out.trim().split("\n").filter((l) => l.startsWith("dc ")))}`);
// The empty dialog is 100x60, centred at 50,70; its green box paints over the backdrop.
check("the top-layer dialog draws its own box", near(at(100, 100), [0, 170, 0], 12), `got ${at(100, 100)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
