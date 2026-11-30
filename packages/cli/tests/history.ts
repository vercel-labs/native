// The window's session history: pushState and replaceState record entries and move the address
// without a load, back() and forward() walk them and fire popstate with the entry's state.
//   node tests/history.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
</style></head><body>
<div id="root"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const out: string[] = [];
const where = (): string => location.pathname + location.search + location.hash;
out.push("start=" + where() + "|" + history.length + "|" + String(history.state));
history.pushState({ n: 1 }, "", "/one");
history.pushState({ n: 2 }, "", "/two");
history.replaceState({ n: 3 }, "", "/two/done");
out.push("built=" + where() + "|" + history.length + "|" + JSON.stringify(history.state));
// Traversals are tasks in a browser: the call returns with the old address and
// state, and the entry, its address, its state and popstate arrive later.
window.addEventListener("popstate", (event: Event) => {
  out.push("pop=" + where() + "|" + JSON.stringify((event as any).state));
});
history.back();
out.push("after-back=" + where() + "|" + JSON.stringify(history.state));
// A forward queued behind a back in the same task is dropped, as a browser drops it.
history.forward();
out.push("after-forward=" + where() + "|" + JSON.stringify(history.state));
// A second traversal in the same direction queues behind the first.
history.go(-2);
out.push("after-go=" + where() + "|" + JSON.stringify(history.state));
setTimeout(() => {
  out.push("settled=" + where() + "|" + JSON.stringify(history.state));
  console.log(out.join(";"));
}, 20);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-history-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "wait 100" } });
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
const line = r.stdout.trim().split("\n").pop() ?? "";
const parts = line.split(";");

check("a page starts with one entry and no state", parts[0] === "start=/index.html|1|null", parts[0]);
check("pushState and replaceState build three entries and rewrite the last",
  parts[1] === "built=/two/done|3|{\"n\":3}", parts[1]);
check("back() returns before the traversal enters the entry",
  parts[2] === "after-back=/two/done|{\"n\":3}", parts[2]);
check("a forward queued behind a back is dropped, as Chrome drops it",
  parts[3] === "after-forward=/two/done|{\"n\":3}" && !parts.slice(5).some((p) => p === "pop=/two/done|{\"n\":3}"),
  parts.slice(3, 6).join(" / "));
check("go() returns before its traversal too",
  parts[4] === "after-go=/two/done|{\"n\":3}", parts[4]);
check("two queued traversals run in order, each firing popstate where it lands",
  parts[5] === "pop=/one|{\"n\":1}" && parts[6] === "pop=/index.html|null",
  parts.slice(5, 7).join(" / "));
check("the address and state agree once the tasks have run",
  parts[7] === "settled=/index.html|null", parts[7]);

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
