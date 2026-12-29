// The window's session history: pushState and replaceState record entries and move the address
// without a load, back() and forward() walk them and fire popstate with the entry's state.
// One row per Agent Review thread follows the original sequence. Each fails on the
// session-history head and passes after the fix. Chrome 158.0.8127.88 is the reference
// for the web-API rows.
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
const startWhere = where();

// A window opened at a route: the first history entry is that route, so the first back
// returns to it rather than to /index.html.
if (startWhere !== "/index.html") {
  const start = startWhere + "|" + String(history.length);
  history.pushState({ n: 1 }, "", "/other");
  history.back();
  setTimeout(() => console.log("opening=" + start + ">" + where()), 30);
} else {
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
  // A second traversal in the same direction queues behind the first. From the entry
  // back() lands on, go(-2) is outside the list.
  history.go(-2);
  out.push("after-go=" + where() + "|" + JSON.stringify(history.state));
  setTimeout(() => {
    out.push("settled=" + where() + "|" + JSON.stringify(history.state));
    runRows(out.join(";"));
  }, 20);
}

function runRows(base: string): void {
  const ev: string[] = [];
  window.addEventListener("popstate", () => ev.push("pop:" + where()));
  window.addEventListener("hashchange", () => ev.push("hash:" + where()));
  // Row: pushState must not fire hashchange; a fragment-only traversal must.
  history.pushState({ n: 1 }, "", "/p#a");
  history.pushState({ n: 2 }, "", "#b");
  const pushed = ev.length === 0 && where() === "/p#b" ? "push-silent" : "push-noisy:" + ev.join(",") + "@" + where();
  ev.length = 0;
  history.back();
  setTimeout(() => {
    const frag = ev.join(",") + "@" + where();
    history.pushState({ p: 1 }, "", "/left");
    history.pushState({ p: 2 }, "", "/right#z");
    ev.length = 0;
    history.back();
    setTimeout(() => {
      const both = ev.join(",") + "@" + where();
      history.pushState({ r: 1 }, "", "/same#h");
      history.pushState({ r: 2 }, "", "/same");
      ev.length = 0;
      history.back();
      setTimeout(() => {
        const removed = ev.join(",") + "@" + where();
        // Row: resolving a history URL keeps a trailing slash and does not treat a fragment as a path.
        const urls: string[] = [];
        function push(url: string): void {
          history.pushState(null, "", url);
          urls.push(where());
        }
        push("/dir/");
        push("#foo/../bar");
        push("/a/./b/../c/");
        push("/a//b/");
        history.replaceState(null, "", "/keep/?x=1#frag/../no");
        urls.push(where());
        push("rel/../x/");
        // Row: an out-of-range go() stays put. Build a fresh tip so the deltas are measured there.
        history.pushState({ n: 1 }, "", "/one");
        history.pushState({ n: 2 }, "", "/two");
        history.replaceState({ n: 3 }, "", "/two/done");
        ev.length = 0;
        history.go(5);
        history.go(-50);
        setTimeout(() => {
          const oor = where() + "|" + (ev.filter((e) => e.startsWith("pop:")).join(",") || "none");
          ev.length = 0;
          history.back();
          // Farther than the whole session, so this is out of range even after the back.
          history.go(-50);
          setTimeout(() => {
            const after = where() + "|" + (ev.filter((e) => e.startsWith("pop:")).join(",") || "none");
            // Row: a reused window drops the previous page's entries and a traversal still queued.
            history.scrollRestoration = "manual";
            history.pushState({ n: 1 }, "", "/one");
            history.pushState({ n: 2 }, "", "/two");
            history.back();
            // A classic script publishes its top-level names as window properties, so a page that
            // defines a global reset() leaves it on the window. Teardown must still reach the
            // runtime's own reset: the page's helper would run against the next page's document.
            (window as any).reset = () => {
              throw new Error("a page's reset() ran during teardown");
            };
            window.resetPageState();
            let leaked = 0;
            window.addEventListener("popstate", () => leaked++);
            const restored = history.scrollRestoration;
            const cleared = where() + "|" + String(history.length) + "|" + String(history.state) + "|" + restored;
            history.back();
            history.forward();
            setTimeout(() => {
              const stayed = where() + "|" + String(history.length) + "|" + String(history.state) + "|pops=" + String(leaked);
              history.pushState({ n: 3 }, "", "/fresh");
              history.back();
              setTimeout(() => {
                const fresh = where() + "|" + JSON.stringify(history.state);
                console.log(base + "||" + [pushed, frag, both, removed].join(";") + "||" + urls.join(";") + "||" + oor + ";" + after + "||" + cleared + ";" + stayed + ";" + fresh);
              }, 30);
            }, 40);
          }, 30);
        }, 30);
      }, 20);
    }, 20);
  }, 20);
}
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

function run(env: Record<string, string> = {}, wait = "300"): string {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: `wait ${wait}`, ...env } });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);
  return r.stdout.trim().split("\n").pop() ?? "";
}

const line = run({}, "400");
const chunks = line.split("||");
const parts = (chunks[0] ?? "").split(";");
const hash = (chunks[1] ?? "").split(";");
const urls = (chunks[2] ?? "").split(";");
const range = (chunks[3] ?? "").split(";");
const reuse = (chunks[4] ?? "").split(";");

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
check("a back queued with an out-of-range go(-2) lands on the previous entry and stops",
  parts[5] === "pop=/one|{\"n\":1}" && parts[6] === "settled=/one|{\"n\":1}",
  parts.slice(5, 7).join(" / "));

check("row hashchange: pushState does not fire hashchange", hash[0] === "push-silent", hash[0]);
check("row hashchange: a fragment-only traversal fires popstate then hashchange",
  hash[1] === "pop:/p#a,hash:/p#a@/p#a", hash[1]);
check("row hashchange: a path change does not fire hashchange even if the fragment differs",
  hash[2] === "pop:/left@/left", hash[2]);
check("row hashchange: removing the fragment on the same path fires hashchange",
  hash[3] === "pop:/same#h,hash:/same#h@/same#h", hash[3]);

check("row resolve: a trailing slash stays", urls[0] === "/dir/", urls[0]);
check("row resolve: a fragment is not normalized as path segments",
  urls[1] === "/dir/#foo/../bar", urls[1]);
check("row resolve: dot segments collapse in the path and a trailing slash stays",
  urls[2] === "/a/c/", urls[2]);
check("row resolve: an empty path segment stays", urls[3] === "/a//b/", urls[3]);
check("row resolve: a query and a fragment are kept whole",
  urls[4] === "/keep/?x=1#frag/../no", urls[4]);
check("row resolve: a relative URL resolves against the current directory",
  urls[5] === "/keep/x/", urls[5]);

check("row range: an out-of-range go() stays put and does not fire popstate",
  range[0] === "/two/done|none", range[0]);
check("row range: a further out-of-range go() after a real back does not clamp",
  range[1] === "/one|pop:/one", range[1]);

check("row reuse: reset drops the previous page's entries and restoration",
  reuse[0] === "/index.html|1|null|auto", reuse[0]);
check("row reuse: a queued traversal and back/forward do not leak into the new page",
  reuse[1] === "/index.html|1|null|pops=0", reuse[1]);
check("row reuse: the new page's own back returns to its own first entry",
  reuse[2] === "/index.html|null", reuse[2]);

const opened = run({ NATIVE_WINDOW_URL: "file:///settings" }, "80");
check("row opening: a window opened at a route records that route, not /index.html",
  opened === "opening=/settings|1>/settings", opened);
const fragOpen = run({ NATIVE_WINDOW_URL: "#/two" }, "80");
check("row opening: a fragment route is the first entry a back returns to",
  fragOpen === "opening=/index.html#/two|1>/index.html#/two", fragOpen);

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  console.error(line);
  process.exit(1);
}
console.log("\nall passed");
