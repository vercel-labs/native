// A top-layer box paints where its layout puts it, even when the document has an offset: the
// body's own margin moves the root, and the top layer is painted outside the tree walk that adds
// an ancestor's offset back.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
#dlg { width: 100px; height: 60px; border: 0; padding: 0; background: #00aa00; }
</style></head><body>
<dialog id="dlg"></dialog>
<script>
document.getElementById("dlg").showModal();
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-top-layer-paint-"));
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

// The dialog is 100x60 and centred at 50,70 in the 200x200 viewport, over a white page under the
// UA backdrop (rgba(0,0,0,0.1)). A box painted one body margin (8 px) up and left would start at
// 42,62 and end at 142,122.
check("a top-layer dialog paints where its box is, past a body margin",
  near(at(147, 127), [0, 170, 0], 12), `got ${at(147, 127)}`);
check("a top-layer dialog is not painted a body margin up and to the left",
  near(at(43, 63), [230, 230, 230], 12), `got ${at(43, 63)}`);

// A press on a control inside a top-layer dialog reaches it at the place the dialog paints: the
// hit test starts from the ancestors' offsets, as the paint position does, not from the box's
// root-relative el.x.
const CLICK_PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
#dlg { width: 100px; height: 60px; border: 0; padding: 0; background: #eeeeee; }
#b { box-sizing: border-box; width: 100%; height: 100%; border: 0; padding: 0; }
</style></head><body>
<dialog id="dlg"><button id="b">press</button></dialog>
<script>
document.getElementById("b").addEventListener("click", () => console.log("button clicked"));
document.getElementById("dlg").showModal();
</script>
</body></html>`;
const clickDir = mkdtempSync(join(tmpdir(), "native-top-layer-click-"));
writeFileSync(join(clickDir, "index.html"), CLICK_PAGE);
const clickExe = join(clickDir, "app");
const cb = spawnSync("node", ["compiler/cli.ts", "build", clickDir, "-o", clickExe], { encoding: "utf8" });
if (cb.status !== 0) throw new Error(`build failed\n${cb.stderr}`);
// The control fills the dialog's 50,70..150,130 box. A hit test a body margin (8 px) up and left
// would end at 142,122, so this point is inside the control and outside that box.
const cr = spawnSync(clickExe, [], { encoding: "utf8",
  env: { ...process.env, NATIVE_STEPS: "frame 0|frame 16|clickat 147 127|frame 16" } });
if (cr.status !== 0) throw new Error(`render failed\n${cr.stderr}`);
check("a press on a control in a top-layer dialog reaches it",
  `${cr.stdout}`.includes("button clicked"),
  `got ${JSON.stringify(`${cr.stdout}`.trim().split("\n").slice(-2))}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
