// Hover and textarea presses: a move within the element already under the pointer keeps the hover
// chain the runtime holds, moving that element to another parent replaces it, and a press in a
// focused textarea moves the caret without a style pass over the page.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const VALUE = "hello world";
const bulk = Array.from({ length: 40 }, () => "<span></span>").join("");

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; background: #fff; }
#ta { position: absolute; left: 20px; top: 20px; width: 200px; height: 80px; font: 16px monospace; }
#card { position: absolute; left: 20px; top: 160px; width: 200px; height: 100px; background: #eef; }
#inner { position: absolute; left: 10px; top: 10px; width: 40px; height: 30px; background: #cfc; }
#bulk { position: absolute; left: 0; top: 280px; width: 400px; height: 20px; display: flex; }
#bulk span { flex: 1; }
</style></head><body>
<textarea id="ta">${VALUE}</textarea>
<div id="card"><div id="inner"></div></div>
<div id="bulk">${bulk}</div>
<div id="log"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = document.getElementById("log")!;
const ta = document.getElementById("ta") as HTMLTextAreaElement;
// The field starts focused, as it is when a press follows the one that focused it, with its
// selection at the start of the value so a press that moves the caret is seen to have done so.
ta.focus();
ta.setSelectionRange(0, 0);

function append(s: string): void {
  log.textContent = log.textContent + s + " ";
}
function name(t: EventTarget | null): string {
  return t instanceof Element ? t.id : "none";
}

// The bubbling crossings report the element they happened to; enter and leave go to the element
// on its own, so they are heard there.
document.addEventListener("pointerover", (e) => append(name(e.target) + ":pointerover"));
document.addEventListener("pointerout", (e) => append(name(e.target) + ":pointerout"));
document.addEventListener("mouseover", (e) => append(name(e.target) + ":mouseover"));
document.addEventListener("mouseout", (e) => append(name(e.target) + ":mouseout"));
for (const id of ["ta", "card", "inner"]) {
  const el = document.getElementById(id)!;
  el.addEventListener("pointerenter", () => append(id + ":pointerenter"));
  el.addEventListener("pointerleave", () => append(id + ":pointerleave"));
  el.addEventListener("mouseenter", () => append(id + ":mouseenter"));
  el.addEventListener("mouseleave", () => append(id + ":mouseleave"));
}
ta.addEventListener("pointerup", () => append("caret " + ta.selectionStart + " of " + ta.value.length + " " + document.activeElement!.id));
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-pointer-hover-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);

// The runtime's own hover chain, run in Node with the host bound to no-ops so no window is needed:
// a move that stays within the chain the pointer holds replaces none of it, and moving the same
// leaf to another parent replaces the chain and moves :hover to the ancestors it now has.
const hostSource = readFileSync(new URL("../runtime/host.ts", import.meta.url), "utf8");
const hostNames = [...hostSource.matchAll(/export declare function (\w+)/g)].map((m) => m[1]);
const hostConsts = [...hostSource.matchAll(/^export const (\w+) = ([^;\n]+);/gm)].map((m) => `export const ${m[1]} = ${m[2]};`);
const hostStub = join(dir, "host-stub.mjs");
writeFileSync(hostStub, [...hostNames.map((name) => `export function ${name}() { return 0; }`), ...hostConsts].join("\n"));
const hostURL = pathToFileURL(hostStub).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context) as { url: string };
    if (resolved.url.endsWith("/runtime/host.ts")) return { url: hostURL, shortCircuit: true };
    return resolved;
  },
});
const { pointer, updateHover } = await import("../runtime/app/pointer.ts");
const { document } = await import("../runtime/dom.ts");
const { S_HOVER } = await import("../shared/props.ts");

const outer = document.createElement("div");
const inner = document.createElement("div");
const leaf = document.createElement("span");
outer.appendChild(inner);
inner.appendChild(leaf);
document.body.appendChild(outer);

updateHover(leaf);
const held = pointer.hovered;
check("a move onto the leaf hovers it and its ancestors",
  held[0] === leaf && held.length === 4 && (outer.state & S_HOVER) !== 0 && (inner.state & S_HOVER) !== 0);
updateHover(leaf);
check("a move within the same element keeps the hover chain", pointer.hovered === held);

const other = document.createElement("div");
document.body.appendChild(other);
other.appendChild(leaf);
updateHover(leaf);
check("moving the leaf to another parent replaces the chain",
  pointer.hovered !== held && pointer.hovered[0] === leaf && pointer.hovered[1] === other && pointer.hovered.length === 3);
check("the ancestors it left lose :hover and the one it joined takes it",
  (outer.state & S_HOVER) === 0 && (inner.state & S_HOVER) === 0 && (other.state & S_HOVER) !== 0 && (leaf.state & S_HOVER) !== 0);

const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

function run(steps: string, timings: boolean): { lines: string[]; stderr: string[] } {
  const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: steps };
  if (timings) env.NATIVE_FRAME_TIMES = "1";
  else delete env.NATIVE_FRAME_TIMES;
  delete env.NATIVE_SNAPSHOT;
  const r = spawnSync(exe, [], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return {
    lines: r.stdout.split("\n").slice(0, -1),
    stderr: r.stderr.split("\n").filter((l) => l.startsWith("native:")),
  };
}

// A press well past the end of the value, still inside the field: the caret lands at the end of
// the text whatever face the host measures the glyphs in. The mount frame styles every node, so
// only the frames after it are read.
const press = run("hover #ta | clickat 200 30 | selection #ta | print #log", true);
check("a press past the end of the value puts the caret at its end",
  press.lines[0]?.trim() === `sel ${VALUE.length},${VALUE.length}`, JSON.stringify(press.lines));
check("the textarea press moved the caret",
  press.lines[1]?.trim() === `ta:pointerover ta:pointerenter ta:mouseover ta:mouseenter caret ${VALUE.length} of ${VALUE.length} ta`, JSON.stringify(press.lines[1]));
const styled = press.stderr
  .map((l) => /^native: frame \d+ .*? styled=(\d+)/.exec(l))
  .filter((m): m is RegExpExecArray => m !== null)
  .map((m) => Number(m[1]));
check("a timed run reports the frames after the mount", styled.length > 1, `${styled.length} frames`);
check("a textarea press takes no page style pass", styled.slice(1).every((n) => n < 10), `styled ${styled.join(",")}`);

// Moving within the same element sends no boundary events, and crossing into and out of its
// child sends each one once. The mount does not hover anything, so the first hop enters the card.
const hovers = run("hover #card | hover #card | hover #inner | hover #inner | hover #card | hover #card | print #log", false);
const expected = [
  "card:pointerover", "card:pointerenter", "card:mouseover", "card:mouseenter",
  "card:pointerout", "inner:pointerover", "inner:pointerenter", "card:mouseout", "inner:mouseover", "inner:mouseenter",
  "inner:pointerout", "inner:pointerleave", "card:pointerover", "inner:mouseout", "inner:mouseleave", "card:mouseover",
];
check("same-element moves send no boundary events", hovers.lines[0]?.trim() === expected.join(" "), JSON.stringify(hovers.lines[0]));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
