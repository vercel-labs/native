// CSS Display 3 §2.7-2.8: the root element's display type is always blockified, and `contents`
// computes to `block` on it. An inline-level display takes its block-level form and a
// layout-internal table display becomes a block container; a non-root element keeps `contents`.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=200"><style>
html { display: contents; }
body { margin: 0; }
#c { display: contents; }
#box { width: 40px; height: 40px; background: #ff0000; }
</style></head><body><div id="c"><div id="box"></div></div>
<script>
const root = document.documentElement;
console.log("root contents -> " + getComputedStyle(root).display);
const cases = ["inline", "inline-block", "inline-flex", "inline-grid", "inline-table",
  "table-row", "table-cell", "table-caption", "table", "flex", "block", "none", "list-item"];
for (const value of cases) {
  root.style.display = value;
  console.log("root " + value + " -> " + getComputedStyle(root).display);
}
root.style.display = "contents";
console.log("non-root contents -> " + getComputedStyle(document.getElementById("c")).display);
</script>
</body></html>`;

function buildAndRun(): { img: Image; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "native-root-display-"));
  writeFileSync(join(dir, "index.html"), PAGE);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  const png = join(dir, "out.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return { img: decodePng(png), out: `${r.stdout}${r.stderr}` };
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const { img, out } = buildAndRun();
const lines = out.split("\n");
/** The computed display each declaration produced, in the order the page logged it. */
const computed = new Map<string, string>();
for (const line of lines) {
  const m = /^(root|non-root) (.+) -> (.+)$/.exec(line);
  if (m !== null) computed.set(`${m[1]} ${m[2]}`, m[3]);
}
const got = (key: string): string => computed.get(key) ?? "<missing>";

check("the root's contents computes to block", got("root contents") === "block", got("root contents"));
check("inline blockifies to block", got("root inline") === "block", got("root inline"));
check("inline-block blockifies to block", got("root inline-block") === "block", got("root inline-block"));
check("inline-flex keeps flex as its block-level form", got("root inline-flex") === "flex", got("root inline-flex"));
check("inline-grid keeps grid as its block-level form", got("root inline-grid") === "grid", got("root inline-grid"));
check("inline-table keeps table as its block-level form", got("root inline-table") === "table", got("root inline-table"));
check("a table row becomes a block container", got("root table-row") === "block", got("root table-row"));
check("a table cell becomes a block container", got("root table-cell") === "block", got("root table-cell"));
check("a table caption becomes a block container", got("root table-caption") === "block", got("root table-caption"));
check("table stays table", got("root table") === "table", got("root table"));
check("flex stays flex", got("root flex") === "flex", got("root flex"));
check("block stays block", got("root block") === "block", got("root block"));
check("none still generates no box", got("root none") === "none", got("root none"));
check("list-item keeps its block-level outer display", got("root list-item") === "list-item", got("root list-item"));
check("a non-root contents element stays contents", got("non-root contents") === "contents", got("non-root contents"));

// The root's box exists, so its child paints where the root's block flow puts it.
const o = (Math.round(20 * 2) * img.w + Math.round(20 * 2)) * 4;
check("the root's child paints inside the root's box", img.rgba[o] > 200 && img.rgba[o + 1] < 40,
  `got ${[img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]]}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
