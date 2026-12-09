// The native file dialog seam: the options a picker hands the host (its accept list as the
// extensions a dialog offers) and what the host hands back (absolute paths, or a dismissal). A
// headless run answers the dialog with NATIVE_PICKER_FILES, which is how the pickers every later
// layer sits on are tested without a desktop; with the variable unset, a run with no window
// answers as a dismissed dialog, so the test app is the same everywhere.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { acceptExtensions, pickFlags, splitPaths, PICK_DIRECTORY, PICK_EXCLUDE_ALL, PICK_MULTIPLE } from "../runtime/file-picker-options.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
function same(name: string, got: unknown, want: unknown): void {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  check(`${name} ${b}`, a === b, `got ${a}`);
}

// ---------------------------------------------------------------------------
// The accept list as a dialog's file filter

same("accept: dot extension", acceptExtensions([".png"]), ["png"]);
same("accept: case folds", acceptExtensions([".PNG", ".Jpg"]), ["png", "jpg"]);
same("accept: MIME", acceptExtensions(["application/pdf"]), ["pdf"]);
same("accept: image wildcard", acceptExtensions(["image/*"]).slice(0, 4), ["png", "jpg", "jpeg", "gif"]);
same("accept: dedupes across tokens", acceptExtensions(["image/*", ".png", "image/png"]).slice(0, 4), ["png", "jpg", "jpeg", "gif"]);
same("accept: parameters ignored", acceptExtensions(["text/plain;charset=utf-8"]), ["txt"]);
same("accept: invalid tokens ignored", acceptExtensions(["bogus", "/", "image", ""]), []);
same("accept: a dot alone names nothing", acceptExtensions(["."]), []);
same("accept: punctuation rejected", acceptExtensions([".p.g"]), []);
same("accept: order is the page's", acceptExtensions([".txt", ".png", ".txt"]), ["txt", "png"]);
same("accept: empty list", acceptExtensions([]), []);

// ---------------------------------------------------------------------------
// What a host hands back

same("paths: a dismissal", splitPaths(""), []);
same("paths: one", splitPaths("/tmp/a.txt"), ["/tmp/a.txt"]);
same("paths: several", splitPaths("/tmp/a.txt\u0000/tmp/b.png"), ["/tmp/a.txt", "/tmp/b.png"]);
same("paths: a trailing NUL adds nothing", splitPaths("/tmp/a.txt\u0000"), ["/tmp/a.txt"]);

// ---------------------------------------------------------------------------
// The flags the host reads

check("flags: none", pickFlags({}) === 0);
check("flags: multiple", pickFlags({ multiple: true }) === PICK_MULTIPLE);
check("flags: directory", pickFlags({ directory: true }) === PICK_DIRECTORY);
check("flags: every bit", pickFlags({ multiple: true, directory: true, excludeAcceptAllOption: true })
  === (PICK_MULTIPLE | PICK_DIRECTORY | PICK_EXCLUDE_ALL));

// ---------------------------------------------------------------------------
// The seam end to end: a build's pick steps against NATIVE_PICKER_FILES

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"></head>
<body><script src="app.ts"></script></body></html>`;
// The app reaches the seam the way the web layers do: by importing the runtime's picker module,
// outside the page's own directory. Nothing in a plain app imports it, so it isn't linked there.
const APP = `import { pickDirectory, pickFiles, pickSave } from ${JSON.stringify(join(dirname(fileURLToPath(import.meta.url)), "../runtime/file-picker.ts"))};
function show(result: any): void {
  console.log(result.status === "ok" ? result.paths.join("\\n") : "<" + result.status + ">");
}
console.log("ready");
show(pickFiles({}));
show(pickFiles({ multiple: true }));
show(pickSave({ suggestedName: "untitled.txt" }));
show(pickDirectory());`;

const dir = mkdtempSync(join(tmpdir(), "native-file-picker-"));
writeFileSync(join(dir, "index.html"), PAGE);
// The page's own script only imports the helper that opens the pickers: the picker use lives in
// an imported module, so the build's scan of the whole module graph (not just the entry script)
// is what must find it.
writeFileSync(join(dir, "app.ts"), 'import "./pick.ts";\n');
writeFileSync(join(dir, "pick.ts"), APP);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const steps = "frame 0";
function run(env: Record<string, string>): string[] {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: steps, ...env },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return r.stdout.split("\n").slice(0, -1);
}

// Two files named, as a test run names them: a single-file picker takes the first, a multiple
// one takes both, and the save and folder pickers take the first path as the chosen one.
const a = join(dir, "alpha.txt");
const b = join(dir, "beta.png");
const both = run({ NATIVE_PICKER_FILES: a + "\n" + b });
check("env: picker output lines", both.length === 6, `got ${JSON.stringify(both)}`);
check("env: open takes the first path", both[1] === a, `got ${JSON.stringify(both[1])}`);
check("env: multi open takes both", both[2] === a && both[3] === b, `got ${JSON.stringify(both.slice(2, 4))}`);
check("env: save takes the first path", both[4] === a, `got ${JSON.stringify(both[4])}`);
check("env: dir takes the first path", both[5] === a, `got ${JSON.stringify(both[5])}`);

// A variable set to nothing is a dismissed dialog, not an unset one: every picker cancels rather
// than opening a desktop dialog in a test run.
const cancelled = run({ NATIVE_PICKER_FILES: "" });
check("env empty: every picker cancels", cancelled.slice(1).join(",") === "<cancel>,<cancel>,<cancel>,<cancel>",
  `got ${JSON.stringify(cancelled)}`);

// No window and no hook: a headless run has no dialog to show, so a picker cancels.
const unset = { ...process.env };
delete unset.NATIVE_PICKER_FILES;
const none = spawnSync(exe, [], { encoding: "utf8", env: { ...unset, NATIVE_STEPS: steps } });
check("no window: every picker cancels", none.status === 0 &&
  none.stdout.split("\n").slice(0, -1).slice(1).join(",") === "<cancel>,<cancel>,<cancel>,<cancel>",
  `got ${JSON.stringify(none.stdout)}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
