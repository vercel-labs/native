// Computed box alignment reads back with the flow-relative names browsers use, and the root's auto
// margins are solved against the viewport.
//   node tests/computed-alignment.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html style="width: 100px; margin-left: auto"><head>
<meta name="native-window" content="width=200, height=120">
<style>
body { margin: 0; }
#a { align-content: flex-start; align-items: flex-end; justify-content: safe flex-end;
     justify-items: normal; align-self: flex-start; }
</style></head><body>
<div id="a"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const a = document.getElementById("a")!;
requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const s = getComputedStyle(a);
    const content = s.alignContent;
    const items = s.alignItems;
    const self = s.alignSelf;
    const justify = s.justifyContent;
    const itemsNormal = s.justifyItems;
    // The named-property half: a property name answers "in", a custom one and a made-up one don't.
    const named = ["align-content" in s, "alignContent" in s, "place-content" in s,
      "gridColumn" in s, "webkitFlex" in s, "--x" in s, "madeUpProp" in s]
      .map((v) => (v ? "1" : "0")).join("");
    const desc = Object.getOwnPropertyDescriptor(s, "align-content");
    const memberDesc = Object.getOwnPropertyDescriptor(s, "item");
    a.style.alignContent = "flex-end";
    const specified = a.style.alignContent;
    const inline = s.alignContent;
    // place-items hands its second value to justify-items, which takes the webkit "legacy" prefix;
    // a bare legacy computes away, so the pair reads "center normal".
    a.style.placeItems = "center legacy";
    const placeItems = getComputedStyle(a).placeItems;
    const placeJustify = getComputedStyle(a).justifyItems;
    a.style.justifyItems = "legacy left";
    const legacyLeft = getComputedStyle(a).justifyItems;
    console.log([
      "content=" + content,
      "items=" + items,
      "self=" + self,
      "justify=" + justify,
      "itemsNormal=" + itemsNormal,
      "specified=" + specified,
      "inline=" + inline,
      "named=" + named,
      "desc=" + (desc === undefined ? "none" : String(desc.value) + " " + String(desc.writable) + " " +
        String(desc.enumerable) + " " + String(desc.configurable)),
      "memberDesc=" + (memberDesc === undefined ? "none" : "some"),
      "placeItems=" + placeItems,
      "placeJustify=" + placeJustify,
      "legacyLeft=" + legacyLeft,
      "rootLeft=" + document.documentElement.offsetLeft,
    ].join("\\n"));
  });
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-computed-alignment-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8", cwd: process.cwd() });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const values: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^(\w+)=(.*)$/.exec(line.trim());
  if (m) values[m[1]] = m[2];
}

check("align-content: flex-start computes to flow-start", values.content === "flow-start", values.content);
check("align-items: flex-end computes to flow-end", values.items === "flow-end", values.items);
check("align-self: flex-start computes to flow-start", values.self === "flow-start", values.self);
check("justify-content keeps the overflow position", values.justify === "safe flow-end", values.justify);
check("justify-items: normal stays normal", values.itemsNormal === "normal", values.itemsNormal);
check("a specified value keeps the flex spelling", values.specified === "flex-end", values.specified);
check("the inline value computes to flow-end", values.inline === "flow-end", values.inline);
check("a property name answers `in`, a custom or made-up one does not", values.named === "1111100", values.named);
check("a property's own descriptor is readable, and writable as Chrome reports it",
  values.desc === "flow-start true true true", values.desc);
check("the declaration's own members have no own descriptor", values.memberDesc === "none", values.memberDesc);
check("place-items: center legacy computes to center normal",
  values.placeItems === "center normal", values.placeItems);
check("place-items' bare `legacy` computes to normal on justify-items", values.placeJustify === "normal", values.placeJustify);
check("justify-items: legacy left keeps both words", values.legacyLeft === "legacy left", values.legacyLeft);
check("the root's auto margin takes the free space", values.rootLeft === "100", values.rootLeft);

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
