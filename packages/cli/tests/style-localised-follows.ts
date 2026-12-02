// Two values a localised restyle still has to move, though the changed property neither inherits
// nor reaches descendants through the compiled tables:
//   - a length in a container unit (50cqw) when its container's inline width changes, with no
//     @container rule on the page;
//   - a child that declares `inherit` for a property that does not normally inherit (z-index),
//     when the parent's value changes.
// Chrome moves both.   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=640, height=480"><style>
body { margin: 0; }
#c { container-type: inline-size; width: 100px; }
#u { width: 50cqw; height: 10px; }
#p { position: absolute; left: 0; top: 200px; z-index: 1; }
#k { z-index: inherit; }
</style></head><body>
<div id="c"><div id="u"></div></div>
<div id="p"><div id="k"></div></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const c = document.getElementById("c") as HTMLElement;
const u = document.getElementById("u") as HTMLElement;
const p = document.getElementById("p") as HTMLElement;
const k = document.getElementById("k") as HTMLElement;
const before = getComputedStyle(u).width;
// A frame later, a container resize and a non-inherited parent change, both inline.
requestAnimationFrame(() => {
  c.style.width = "200px";
  p.style.zIndex = "7";
  void document.body.offsetTop;
  console.log("u0|" + before);
  console.log("u1|" + getComputedStyle(u).width);
  console.log("k1|" + getComputedStyle(k).zIndex);
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-localised-follows-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 16 | frame 32" } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);

function read(tag: string): string {
  const m = new RegExp(`^${tag}\\|(.*)$`, "m").exec(r.stdout);
  return m === null ? `<missing>` : m[1].trim();
}
const u0 = read("u0");
const u1 = read("u1");
const k1 = read("k1");
check("the container-unit length starts at half its 100px container", u0 === "50px", `${u0}`);
check("a container resize moves a descendant length in container units", u1 === "100px", `${u1}`);
check("a child's explicit inherit follows a non-inherited parent change", k1 === "7", `${k1}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
