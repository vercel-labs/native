// A window opened with a size over its own limit: the frame clamps to the limit, and the page
// lays out at the frame it got, not at the size the markup asked for.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=500, height=300, max-width=300, max-height=200">
<title>Startup limits</title></head>
<body><script src="app.ts"></script></body></html>`;

const SCRIPT = `
requestAnimationFrame(() => requestAnimationFrame(() => {
  console.log("inner " + window.innerWidth + "x" + window.innerHeight);
  console.log("outer " + window.outerWidth + "x" + window.outerHeight);
}));
`;

const dir = mkdtempSync(join(tmpdir(), "native-window-startup-limits-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 16 | frame 32 | frame 48" } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const lines = r.stdout.split("\n").filter((l) => l !== "");
const inner = lines.find((l) => l.startsWith("inner ")) ?? "";
const outer = lines.find((l) => l.startsWith("outer ")) ?? "";
check("the host frame clamps to the maximum size", outer === "outer 300x200", outer);
check("the page lays out at the clamped size", inner === "inner 300x200", inner);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
