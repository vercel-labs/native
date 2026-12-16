// A subtree a script appends after the first frame is styled on its own (mount.ts styles the new
// box alone). Its descendants' descendant and child chains can name elements above that box — and
// so can the ::before box a rule makes on an appended leaf while the pass runs — so the ancestor
// Bloom filter has to carry them from the box's parent up to <html> before the pass walks in;
// otherwise the chains are rejected and their rules never reach the new elements.
// The test appends one subtree with three such chains and a leaf with a pseudo-element, from a
// click handler that runs after the page's own pass, and checks every answer with the filter on
// and with NATIVE_BLOOM=0.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
div { min-height: 1px; }
.theme .deeper .leaf { width: 101px; }
.deeper .control { width: 202px; }
#mount .stamp { width: 404px; }
.theme .tag::before { content: "x"; display: block; width: 505px; }
</style></head><body>
<button id="build">build</button>
<div class="theme"><div id="mount"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const mount = document.getElementById("mount") as HTMLElement;
const el = (cls: string): HTMLElement => {
  const e = document.createElement("div");
  e.className = cls;
  return e;
};
const w = (e: Element): string => getComputedStyle(e).width;
// The first frame styles the page; the click comes after it, so the box it appends is styled on
// its own. Each child's rule names an element above that box: .theme and #mount are the
// ancestors the pass has to find in the filter.
document.getElementById("build")!.addEventListener("click", () => {
  const deeper = el("deeper");
  const leaf = el("leaf");
  const control = el("control");
  const stamp = el("stamp");
  deeper.appendChild(leaf);
  deeper.appendChild(control);
  deeper.appendChild(stamp);
  mount.appendChild(deeper);
  console.log("appended=" + w(leaf) + " control=" + w(control) + " mount=" + w(stamp));
  // A leaf with no child of its own: the ::before box its rule makes during this pass is the
  // element the pass walks into, and its chain names .theme above the leaf.
  const tag = el("tag");
  mount.appendChild(tag);
  console.log("tag=" + w(tag) + " before=" + getComputedStyle(tag, "::before").width);
});
`;

const WANT = ["appended=101px control=202px mount=404px", "tag=auto before=505px"];

function run(bloom: string): { status: number | null; out: string } {
  const dir = mkdtempSync(join(tmpdir(), "native-append-"));
  writeFileSync(join(dir, "index.html"), PAGE);
  writeFileSync(join(dir, "app.ts"), SCRIPT);
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) return { status: b.status, out: `${b.stdout}${b.stderr}` };
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: "frame 2 | click #build", NATIVE_BLOOM: bloom },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const lines: string[][] = [];
for (const bloom of ["1", "0"]) {
  const label = bloom === "1" ? "filter on" : "filter off";
  const r = run(bloom);
  check(`${label}: the page runs`, r.status === 0, r.out.split("\n").slice(-4).join("\n"));
  const got = r.out.split("\n").filter((l) => l.startsWith("appended=") || l.startsWith("tag="));
  lines.push(got);
  for (const want of WANT) {
    check(`${label}: ${want}`, got.indexOf(want) >= 0, `got ${got.join(" | ") || "no line"}`);
  }
}
check("filter on and off answer the same", lines[0].length === lines[1].length &&
  lines[0].every((l, i) => l === lines[1][i]), `${lines[0].join(" | ")} vs ${lines[1].join(" | ")}`);

if (failed > 0) process.exit(1);
