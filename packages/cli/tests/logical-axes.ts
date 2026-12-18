// A logical side lands on the physical side the box's writing mode and direction name (CSS Writing
// Modes 4 §6.4): inline-start is the left across the page, the top down it, and the bottom in
// sideways-lr, whose text reads up the page and whose direction ticks the other way.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** The abstract-to-physical mappings of CSS Writing Modes 4 §6.4, one row per writing mode and
 *  direction pair: where block-start and inline-start land. */
const MODES = [
  { wm: "horizontal-tb", dir: "ltr", blockStart: "top", inlineStart: "left" },
  { wm: "horizontal-tb", dir: "rtl", blockStart: "top", inlineStart: "right" },
  { wm: "vertical-rl", dir: "ltr", blockStart: "right", inlineStart: "top" },
  { wm: "vertical-rl", dir: "rtl", blockStart: "right", inlineStart: "bottom" },
  { wm: "vertical-lr", dir: "ltr", blockStart: "left", inlineStart: "top" },
  { wm: "vertical-lr", dir: "rtl", blockStart: "left", inlineStart: "bottom" },
  { wm: "sideways-rl", dir: "ltr", blockStart: "right", inlineStart: "top" },
  { wm: "sideways-rl", dir: "rtl", blockStart: "right", inlineStart: "bottom" },
  { wm: "sideways-lr", dir: "ltr", blockStart: "left", inlineStart: "bottom" },
  { wm: "sideways-lr", dir: "rtl", blockStart: "left", inlineStart: "top" },
];

const OPPOSITE: { [side: string]: string } = { top: "bottom", bottom: "top", left: "right", right: "left" };

/** The physical padding side a logical side names. */
function paddingSide(logical: string, mode: (typeof MODES)[number]): string {
  const block = logical.startsWith("block");
  const start = logical.endsWith("start");
  const side = block ? mode.blockStart : mode.inlineStart;
  return start ? side : OPPOSITE[side];
}

/** The physical corner radius a logical corner names: one side is vertical, the other horizontal. */
function radiusName(block: string, inline: string): string {
  const vertical = block === "top" || block === "bottom" ? block : inline;
  const horizontal = block === "left" || block === "right" ? block : inline;
  return `border-${vertical}-${horizontal}-radius`;
}

const PADDING = { blockStart: "1px", blockEnd: "2px", inlineStart: "3px", inlineEnd: "4px" };
const RADII = { "start-start": "9px", "start-end": "10px", "end-start": "11px", "end-end": "12px" };

const boxes = MODES.map((mode, i) => `<div id="m${i}"></div>`).join("");
const rules = MODES.map((mode, i) =>
  `#m${i} { writing-mode: ${mode.wm}; direction: ${mode.dir};` +
  ` padding-block-start: ${PADDING.blockStart}; padding-block-end: ${PADDING.blockEnd};` +
  ` padding-inline-start: ${PADDING.inlineStart}; padding-inline-end: ${PADDING.inlineEnd};` +
  " border-style: solid;" +
  ` border-start-start-radius: ${RADII["start-start"]}; border-start-end-radius: ${RADII["start-end"]};` +
  ` border-end-start-radius: ${RADII["end-start"]}; border-end-end-radius: ${RADII["end-end"]}; }`,
).join("\n");

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=100"><style>
${rules}
</style></head><body>
${boxes}
<script src="app.ts"></script>
</body></html>`;

const NAMES = [
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "padding-block-start", "padding-block-end", "padding-inline-start", "padding-inline-end",
  "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  "border-start-start-radius", "border-start-end-radius", "border-end-start-radius", "border-end-end-radius",
];
const SCRIPT = `
const names = ${JSON.stringify(NAMES)};
const rows: string[] = [];
for (let i = 0; i < ${MODES.length}; i++) {
  const cs = getComputedStyle(document.getElementById("m" + i)!);
  rows.push(names.map((n) => cs.getPropertyValue(n)).join(","));
}
console.log("OUT " + rows.join(";"));
`;

const dir = mkdtempSync(join(tmpdir(), "native-logical-axes-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 1" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const line = (r.stdout + r.stderr).split("\n").find((l) => l.startsWith("OUT ")) ?? "";
const rows = line.replace(/^OUT /, "").split(";");
const read = (i: number, name: string): string => rows[i].split(",")[NAMES.indexOf(name)] ?? "";

MODES.forEach((mode, i) => {
  const label = `${mode.wm} ${mode.dir}`;
  const values: { [logical: string]: string } = {
    "block-start": PADDING.blockStart, "block-end": PADDING.blockEnd,
    "inline-start": PADDING.inlineStart, "inline-end": PADDING.inlineEnd,
  };
  const sides = Object.keys(values).map((logical) => {
    const side = paddingSide(logical, mode);
    const want = values[logical];
    const got = read(i, `padding-${side}`);
    // A logical declaration reads back from the physical side it landed on, and the other name
    // answers from that same side.
    const back = read(i, `padding-${logical}`);
    const note = `${got} / ${back}, want ${want}`;
    check(`${label}: padding-${logical} is padding-${side}`, got === want && back === want, note);
    return `${side}=${got}`;
  });
  check(`${label}: each physical padding side takes one value`, new Set(sides).size === 4, sides.join(" "));
  for (const corner of Object.keys(RADII)) {
    const [blockSide, inlineSide] = corner.split("-");
    const block = blockSide === "start" ? mode.blockStart : OPPOSITE[mode.blockStart];
    const inline = inlineSide === "start" ? mode.inlineStart : OPPOSITE[mode.inlineStart];
    const name = radiusName(block, inline);
    const want = RADII[corner as keyof typeof RADII];
    const got = read(i, name);
    const back = read(i, `border-${corner}-radius`);
    const note = `${got} / ${back}, want ${want}`;
    check(`${label}: border-${corner}-radius is ${name}`, got === want && back === want, note);
  }
});

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
