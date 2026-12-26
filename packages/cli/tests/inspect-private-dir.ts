// The directories the dev inspector and the app exchange page snapshots through. Each session has
// its own, made by mkdtemp in a base outside the project that only the user can reach: under
// $XDG_RUNTIME_DIR when that is the user's own 0700 directory, else under the temporary directory,
// and only when every component of the path to it is root's or the user's and not writable by
// others unless sticky (links followed and checked the same way). Windows has no inspector, and
// on macOS the base's access list is cleared or the inspector does not start. Another session
// starting or ending leaves a session's directory alone. Every answer and capture is 0600 from its
// first byte, exchange files are opened without following links, the app answers nothing unless
// its directory and the one above it are private, a capture never lands outside it, a failed or
// late one is removed, and a session's files go when its inspector closes.
//
//   node tests/inspect-private-dir.ts

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

if (process.platform === "win32") {
  console.log("skip: Unix modes only");
  process.exit(0);
}

// The default most systems run with: files a process makes without a mode are readable by all.
process.umask(0o022);

/** What the stub host saw of each capture: the file's mode when the host was handed it (-1 when
 *  there was no file yet) and while it was writing, and whether to fail after writing part. */
interface SnapState { modes: number[][]; fail: boolean }
const snap: SnapState = { modes: [], fail: false };
(globalThis as unknown as { __snap: SnapState }).__snap = snap;

/** The host module's functions as no-ops, except hostSnapshot, which writes the way the real Linux
 *  and Windows hosts do: fopen "wb", which truncates a file that is there and keeps its mode, and
 *  makes one with the mode the umask leaves when there is none. */
function stubHost(dir: string): string {
  const source = readFileSync(new URL("../runtime/host.ts", import.meta.url), "utf8");
  const names = [...source.matchAll(/export declare function (\w+)/g)].map((m) => m[1]).filter((name) => name !== "hostSnapshot");
  const file = join(dir, "host-stub.mjs");
  const consts = [...source.matchAll(/^export const (\w+) = ([^;\n]+);/gm)].map((m) => `export const ${m[1]} = ${m[2]};`);
  writeFileSync(file, [
    `import { appendFileSync, statSync, writeFileSync } from "node:fs";`,
    `export function hostSnapshot(path) {`,
    `  const state = globalThis.__snap;`,
    `  let before = -1;`,
    `  try { before = statSync(path).mode & 0o777; } catch {}`,
    `  writeFileSync(path, "pn");`,
    `  const during = statSync(path).mode & 0o777;`,
    `  state.modes.push([before, during]);`,
    `  if (state.fail) return 0;`,
    `  appendFileSync(path, "g");`,
    `  return 1;`,
    `}`,
    ...names.map((name) => `export function ${name}() { return 0; }`),
    ...consts,
  ].join("\n"));
  return pathToFileURL(file).href;
}

const dir = mkdtempSync(join(tmpdir(), "native-inspect-private-"));
const hostStub = stubHost(dir);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context) as { url: string };
    if (resolved.url.endsWith("/runtime/host.ts")) return { url: hostStub, shortCircuit: true };
    return resolved;
  },
});

const { compileApp } = await import("../compiler/compile.ts");
const { Diagnostics } = await import("../compiler/diagnostics.ts");
const { mount } = await import("../runtime/app/mount.ts");
const { startInspector: startAppInspector, privateInspectDir, writeAnswer } = await import("../runtime/app/inspect.ts");
const { startInspector: startServer, readExchangeFile } = await import("../compiler/inspect.ts");
const { createInspectSession, inspectBase, removeInspectSession } = await import("../compiler/inspect-dir.ts");

let failed = 0;
function ok(name: string, pass: boolean, detail = ""): void {
  if (!pass) failed++;
  console.log(`${pass ? "ok  " : "FAIL"} ${name}${pass || detail === "" ? "" : ` — ${detail}`}`);
}
const modeOf = (path: string): number => lstatSync(path).mode & 0o777;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(path: string, ms = 3000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (existsSync(path)) return true;
    await sleep(10);
  }
  return false;
}
function throws(fn: () => void): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const outside = join(dir, "outside");
mkdirSync(outside);
writeFileSync(join(outside, "keep.txt"), "keep");

// --- The base: a place of the user's own, outside the project ------------------------------

const uid = process.getuid?.() ?? -1;
/** A fresh directory standing in for a temporary root or $XDG_RUNTIME_DIR, with `mode`. */
function rootDir(name: string, mode: number): string {
  const path = join(dir, name);
  mkdirSync(path);
  chmodSync(path, mode);
  return path;
}

{
  const xdg = rootDir("xdg", 0o700);
  const tmp = rootDir("tmp-sticky", 0o1777);
  const base = inspectBase({ env: { XDG_RUNTIME_DIR: xdg }, tmp });
  ok("$XDG_RUNTIME_DIR is used when it is the user's own 700 directory", base === join(xdg, "native-inspect"), base);
  ok("the base made there is 700", modeOf(base) === 0o700, modeOf(base).toString(8));

  const openXdg = rootDir("xdg-open", 0o755);
  const fallback = inspectBase({ env: { XDG_RUNTIME_DIR: openXdg }, tmp });
  ok("a $XDG_RUNTIME_DIR others can reach is passed over for the temporary directory",
    fallback === join(tmp, `native-inspect-${uid}`), fallback);
  ok("the base in a sticky temporary directory is 700", modeOf(fallback) === 0o700, modeOf(fallback).toString(8));

  const loose = rootDir("tmp-loose", 0o777);
  ok("a temporary directory anyone can write to without the sticky bit is refused",
    throws(() => inspectBase({ env: {}, tmp: loose })));
  ok("and nothing is made in it", readdirSync(loose).length === 0);

  const stale = rootDir("tmp-stale", 0o700);
  mkdirSync(join(stale, `native-inspect-${uid}`));
  chmodSync(join(stale, `native-inspect-${uid}`), 0o755);
  inspectBase({ env: {}, tmp: stale });
  ok("a base of the user's own left 755 is made 700", modeOf(join(stale, `native-inspect-${uid}`)) === 0o700);

  const linkRoot = rootDir("tmp-link", 0o700);
  symlinkSync(outside, join(linkRoot, `native-inspect-${uid}`));
  ok("a link at the base's name is refused", throws(() => inspectBase({ env: {}, tmp: linkRoot })));
  ok("nothing is made through that link", readdirSync(outside).join(",") === "keep.txt" && modeOf(outside) === 0o755);

  const local = rootDir("localappdata", 0o700);
  ok("Windows has no inspector", throws(() => inspectBase({ platform: "win32", env: {}, tmp: local })));
  ok("not even with %LOCALAPPDATA% set", throws(() => inspectBase({ platform: "win32", env: { LOCALAPPDATA: local }, tmp: local })));
  ok("and makes nothing", readdirSync(local).length === 0);

  // Every component of the path to the temporary directory, not only the last.
  const looseMid = rootDir("loose-mid", 0o777);
  mkdirSync(join(looseMid, "inner"), { mode: 0o700 });
  ok("a directory anyone can write to on the way to it is refused",
    throws(() => inspectBase({ env: {}, tmp: join(looseMid, "inner") })));
  ok("and nothing is made below it", readdirSync(join(looseMid, "inner")).length === 0);
  const groupMid = rootDir("group-mid", 0o775);
  mkdirSync(join(groupMid, "inner"), { mode: 0o700 });
  ok("a directory the group can write to on the way is refused", throws(() => inspectBase({ env: {}, tmp: join(groupMid, "inner") })));
  const stickyMid = rootDir("sticky-mid", 0o1777);
  mkdirSync(join(stickyMid, "inner"), { mode: 0o700 });
  ok("a sticky directory on the way is accepted",
    inspectBase({ env: {}, tmp: join(stickyMid, "inner") }) === join(stickyMid, "inner", `native-inspect-${uid}`));
  symlinkSync(join(looseMid, "inner"), join(dir, "to-loose"));
  ok("a link on the way that leads below a loose directory is refused", throws(() => inspectBase({ env: {}, tmp: join(dir, "to-loose") })));
  symlinkSync(join(stickyMid, "inner"), join(dir, "to-sticky"));
  ok("a link that leads to a path that holds is followed and accepted",
    !throws(() => inspectBase({ env: {}, tmp: join(dir, "to-sticky") })));

  // A link whose target is reached through another link: every hop is checked where it sits, so a
  // link in a directory others can write to is refused even when the chain ends somewhere that holds.
  const nestedLoose = rootDir("nested-loose", 0o777);
  const nestedSafe = rootDir("nested-safe", 0o700);
  symlinkSync(nestedSafe, join(nestedLoose, "hop"));
  symlinkSync(join(nestedLoose, "hop"), join(dir, "to-nested"));
  ok("a link that leads through a link below a directory others can write to is refused",
    throws(() => inspectBase({ env: {}, tmp: join(dir, "to-nested") })));
  ok("and nothing is made where that chain ends", readdirSync(nestedSafe).length === 0);
  mkdirSync(join(dir, "relative"), { mode: 0o700 });
  symlinkSync(join("..", "nested-loose", "hop"), join(dir, "relative", "to-relative"));
  ok("a link with a target relative to its own directory is checked the same way",
    throws(() => inspectBase({ env: {}, tmp: join(dir, "relative", "to-relative") })));
  ok("and nothing is made where that chain ends either", readdirSync(nestedSafe).length === 0);
  symlinkSync(`${nestedLoose}${sep}hop${sep}..`, join(dir, "to-parent"));
  ok("a link that steps back out of a link below a directory others can write to is refused",
    throws(() => inspectBase({ env: {}, tmp: join(dir, "to-parent") })));
  const safeHop = rootDir("safe-hop", 0o700);
  symlinkSync(join(stickyMid, "inner"), join(safeHop, "on"));
  symlinkSync(join(safeHop, "on"), join(dir, "to-two-hops"));
  ok("a chain of links that every hop of holds is followed and accepted",
    !throws(() => inspectBase({ env: {}, tmp: join(dir, "to-two-hops") })));
  let chain = join(stickyMid, "inner");
  for (let hop = 0; hop < 41; hop++) {
    const link = join(dir, `chain-${hop}`);
    symlinkSync(chain, link);
    chain = link;
  }
  ok("a chain of more links than the limit is refused", throws(() => inspectBase({ env: {}, tmp: chain })));
  const foreign = rootDir("tmp-foreign", 0o700);
  ok("a directory on the way that belongs to neither root nor the user is refused",
    throws(() => inspectBase({ env: {}, tmp: foreign, uid: uid + 12345 })));
  mkdirSync(join(looseMid, "xdg"), { mode: 0o700 });
  ok("a $XDG_RUNTIME_DIR below a loose directory is passed over for the temporary directory",
    inspectBase({ env: { XDG_RUNTIME_DIR: join(looseMid, "xdg") }, tmp }) === join(tmp, `native-inspect-${uid}`));

  const cleared: string[] = [];
  const mac = inspectBase({ platform: "darwin", env: {}, tmp: rootDir("tmp-mac", 0o700), clearAcl: (path) => cleared.push(path) });
  ok("macOS clears the base's access list", cleared.length === 1 && cleared[0] === mac, cleared.join(","));
  ok("macOS has no inspector when the access list cannot be cleared", throws(() => inspectBase({
    platform: "darwin", env: {}, tmp: rootDir("tmp-mac-fail", 0o700), clearAcl: () => { throw new Error("no"); },
  })));

  const first = createInspectSession({ env: {}, tmp });
  const second = createInspectSession({ env: {}, tmp });
  ok("a session's directory is in the base", dirname(first) === fallback, first);
  ok("it is 700 as made", modeOf(first) === 0o700, modeOf(first).toString(8));
  ok("two sessions get two directories", first !== second && existsSync(second));
  removeInspectSession(first);
  ok("removing one session's directory leaves the other", !existsSync(first) && existsSync(second));
}

// --- Reading an exchange file never follows a link -----------------------------------------

{
  const place = mkdtempSync(join(dir, "read-"));
  writeFileSync(join(place, "res-1.json"), "{}", { mode: 0o600 });
  symlinkSync(join(outside, "keep.txt"), join(place, "res-2.json"));
  ok("a file is read", readExchangeFile(join(place, "res-1.json"))?.toString() === "{}");
  ok("a missing file reads as none", readExchangeFile(join(place, "res-3.json")) === null);
  ok("a link is refused, not read through", throws(() => readExchangeFile(join(place, "res-2.json"))));
}

// --- The app side: the directory check and the answers --------------------------------------

{
  const open = join(dir, "app-open");
  mkdirSync(open);
  chmodSync(open, 0o755);
  ok("the app treats a 755 directory as not private", !privateInspectDir(open));
  const own = mkdtempSync(join(dir, "app-private-"));
  symlinkSync(own, join(dir, "app-link"));
  ok("the app treats a link as not private", !privateInspectDir(join(dir, "app-link")));
  ok("the app treats a missing directory as not private", !privateInspectDir(join(dir, "missing")));
  ok("the app treats a 700 directory as private", privateInspectDir(own));
  const sharedParent = join(dir, "app-shared");
  mkdirSync(sharedParent);
  chmodSync(sharedParent, 0o755);
  const inShared = join(sharedParent, "session");
  mkdirSync(inShared, { mode: 0o700 });
  ok("the app treats a 700 directory in a directory others can reach as not private", !privateInspectDir(inShared));

  writeAnswer(own, 7, true, { secret: "page" });
  const answer = join(own, "res-7.json");
  ok("an answer is written 600 under a 022 umask", modeOf(answer) === 0o600, modeOf(answer).toString(8));
  ok("no temporary file is left beside it", readdirSync(own).every((name) => !name.endsWith(".tmp")), readdirSync(own).join(","));

  const target = join(dir, "answer-target.txt");
  writeFileSync(target, "untouched");
  symlinkSync(target, join(own, "res-8.json"));
  writeAnswer(own, 8, true, "data");
  ok("a link at the answer's name is replaced, not written through", readFileSync(target, "utf8") === "untouched");
  ok("the answer at that name is a 600 file", !lstatSync(join(own, "res-8.json")).isSymbolicLink() && modeOf(join(own, "res-8.json")) === 0o600);
}

// --- Sessions -------------------------------------------------------------------------------

const appDir = join(dir, "app");
mkdirSync(appDir, { recursive: true });
writeFileSync(join(appDir, "index.html"), "<!doctype html><html><head><title>Private</title></head><body><div id=\"box\">hello</div></body></html>");
const diagnostics = new Diagnostics();
const app = compileApp(join(appDir, "index.html"), diagnostics);
ok("the page compiles", diagnostics.errorCount === 0, diagnostics.format(false));
mount(app.tables);

const buildDir = join(dir, "native");
mkdirSync(buildDir, { mode: 0o700 });
// The inspector takes its base from the temporary directory here.
const sessionTmp = join(dir, "session-tmp");
mkdirSync(sessionTmp, { mode: 0o700 });
process.env.TMPDIR = sessionTmp;
delete process.env.XDG_RUNTIME_DIR;
const sessionBase = join(sessionTmp, `native-inspect-${uid}`);
// A session another `native dev` is running beside this one.
const neighbour = createInspectSession();
writeFileSync(join(neighbour, "res-5.json"), "neighbour", { mode: 0o600 });

const inspector = await startServer({ appDir, buildDir, port: 0 });
const sessionDir = inspector.dir;
ok("the session has its own directory in the user's base", dirname(sessionDir) === sessionBase && sessionDir !== neighbour, sessionDir);
ok("nothing of the session is in the project", !sessionDir.startsWith(appDir) && !sessionDir.startsWith(buildDir) && !existsSync(join(buildDir, ".inspect")));
ok("the session's directory is 700", modeOf(sessionDir) === 0o700, modeOf(sessionDir).toString(8));
ok("the neighbour's files are left alone", readFileSync(join(neighbour, "res-5.json"), "utf8") === "neighbour");

process.env.NATIVE_INSPECT_DIR = sessionDir;
startAppInspector(sessionDir);

const snapshotUrl = new URL("snapshot.json", inspector.url).href;
const before = await fetch(snapshotUrl);
await before.text();
ok("the inspector serves a snapshot", before.status === 200, String(before.status));

// A second launch asks for the port this one holds: it fails, and this session keeps working.
const port = Number(new URL(inspector.url).port);
let secondFailed = false;
try {
  const second = await startServer({ appDir, buildDir, port });
  second.close();
} catch {
  secondFailed = true;
}
ok("a second launch on a taken port fails", secondFailed);
ok("the running session's directory is still there", existsSync(sessionDir) && modeOf(sessionDir) === 0o700);
const after = await fetch(snapshotUrl);
await after.text();
ok("the running inspector still serves a snapshot", after.status === 200, String(after.status));
ok("the failed launch leaves only the two sessions' directories",
  readdirSync(sessionBase).sort().join(",") === [sessionDir, neighbour].map((p) => p.slice(p.lastIndexOf("/") + 1)).sort().join(","),
  readdirSync(sessionBase).join(","));

// An answer and a capture that came after their request stopped waiting are swept by the next one.
writeFileSync(join(sessionDir, "res-90.json"), "late", { mode: 0o600 });
writeFileSync(join(sessionDir, "screenshot-late.png"), "late", { mode: 0o600 });
const swept = await fetch(snapshotUrl);
await swept.text();
ok("a late answer and a late capture are removed by the next request",
  swept.status === 200 && !existsSync(join(sessionDir, "res-90.json")) && !existsSync(join(sessionDir, "screenshot-late.png")));

// A capture through the inspector's own protocol path: a fresh file, read and then removed.
const shot = join(sessionDir, "shot.png");
writeFileSync(join(sessionDir, "req-1.json"), JSON.stringify({ id: 1, op: "screenshot", path: shot }), { mode: 0o600 });
ok("the app answers a screenshot request", await waitFor(join(sessionDir, "res-1.json")));
ok("its answer is 600", modeOf(join(sessionDir, "res-1.json")) === 0o600, modeOf(join(sessionDir, "res-1.json")).toString(8));
const seen = snap.modes[snap.modes.length - 1] ?? [];
ok("the host is handed a file that is already 600", seen[0] === 0o600, String(seen[0]?.toString(8)));
ok("the capture is 600 while the host writes it", seen[1] === 0o600, String(seen[1]?.toString(8)));
ok("and 600 once written", existsSync(shot) && modeOf(shot) === 0o600, existsSync(shot) ? modeOf(shot).toString(8) : "missing");

snap.fail = true;
const broken = join(sessionDir, "broken.png");
writeFileSync(join(sessionDir, "req-2.json"), JSON.stringify({ id: 2, op: "screenshot", path: broken }), { mode: 0o600 });
ok("the app answers a capture the host fails", await waitFor(join(sessionDir, "res-2.json")));
const brokenAnswer = JSON.parse(readFileSync(join(sessionDir, "res-2.json"), "utf8")) as { result: { ok: boolean } };
ok("that capture reports failure and its partial file is removed", brokenAnswer.result.ok === false && !existsSync(broken));
snap.fail = false;

const away = join(dir, "away.png");
writeFileSync(join(sessionDir, "req-3.json"), JSON.stringify({ id: 3, op: "screenshot", path: away }), { mode: 0o600 });
ok("the app answers a capture aimed outside its directory", await waitFor(join(sessionDir, "res-3.json")));
const refused = JSON.parse(readFileSync(join(sessionDir, "res-3.json"), "utf8")) as { ok: boolean };
ok("that capture is refused and nothing is written there", refused.ok === false && !existsSync(away));

// A request file that is a link is not read through.
writeFileSync(join(dir, "planted.json"), JSON.stringify({ id: 4, op: "snapshot" }));
symlinkSync(join(dir, "planted.json"), join(sessionDir, "req-4.json"));
await sleep(200);
ok("a request that is a link is dropped unread", !existsSync(join(sessionDir, "res-4.json")) && !existsSync(join(sessionDir, "req-4.json")));

// Opened to other users while the app runs: it stops answering.
chmodSync(sessionDir, 0o755);
writeFileSync(join(sessionDir, "req-5.json"), JSON.stringify({ id: 5, op: "snapshot" }), { mode: 0o600 });
ok("an app whose directory was opened up writes no snapshot", !(await waitFor(join(sessionDir, "res-5.json"), 300)));
chmodSync(sessionDir, 0o700);
ok("and answers again once it is private", await waitFor(join(sessionDir, "res-5.json")));
ok("that snapshot is 600", modeOf(join(sessionDir, "res-5.json")) === 0o600);

inspector.close();
ok("closing the inspector removes its own directory", !existsSync(sessionDir));
ok("and leaves the neighbour's", readFileSync(join(neighbour, "res-5.json"), "utf8") === "neighbour" && statSync(neighbour).isDirectory());

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
