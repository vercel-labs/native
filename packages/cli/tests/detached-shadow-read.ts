// A style written on a detached shadow host has to reach the shadow tree when a script reads it
// back. The stale check that decides whether a detached tree needs a pass walked parent nodes and
// stopped at the shadow root, so it never reached the host whose style was written, and the read
// returned the shadow descendant's old computed value.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="native-window" content="width=200, height=100"><style>
html, body { margin: 0; width: 200px; height: 100px; background: #ffffff; }
</style></head><body>
<script>
requestAnimationFrame(function () {
  var host = document.createElement("div");
  var root = host.attachShadow({ mode: "open" });
  var inner = document.createElement("div");
  inner.textContent = "x";
  root.appendChild(inner);
  host.style.color = "#00aa00";
  console.log("shadow=" + getComputedStyle(inner).color);
});
</script>
</body></html>`;

const dir = mkdtempSync(join(tmpdir(), "native-detached-shadow-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), "console.log('ready');\n");
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
ok("the page builds", build.status === 0, (build.stderr ?? "").slice(-600));
const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png"), NATIVE_STEPS: "frame 16" },
});
ok("the page runs", r.status === 0, `${r.stdout}${r.stderr}`.split("\n").slice(-4).join("\n"));
const out = `${r.stdout}${r.stderr}`;
console.log(`# ${out.split("\n").filter((l) => l.startsWith("shadow=")).join(" ; ")}`);
ok("a shadow descendant reads the style inherited from its detached host",
  out.includes("shadow=rgb(0, 170, 0)"),
  out.split("\n").find((l) => l.startsWith("shadow=")) ?? "no line");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
