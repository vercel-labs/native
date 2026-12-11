// The File System Access API: the open/save/folder pickers, the file and folder handles they
// return, reading a file through a handle, the atomic writable stream (write/seek/truncate/close/
// abort), a folder's children and iteration, resolve(), removal, and the handle a dragged file
// gives. The pickers answer from NATIVE_PICKER_FILES, as the dialog seam's tests do.
//   npm test

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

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

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=300"><style>
body { margin: 0; }
button { position: absolute; left: 10px; width: 100px; height: 24px; }
#open { top: 10px; } #save { top: 44px; } #dir { top: 78px; }
#blob { top: 112px; } #pending { top: 112px; left: 220px; }
#special { top: 180px; } #mode { top: 214px; }
#drop { position: absolute; left: 10px; top: 130px; width: 200px; height: 60px; background: #eeeeee; }
</style></head><body>
<button id="open">open</button>
<button id="save">save</button>
<button id="dir">dir</button>
<button id="blob">blob</button>
<button id="pending">pending</button>
<button id="special">special</button>
<button id="mode">mode</button>
<div id="drop">drop here</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
function fail(prefix: string, e: any): void { log(prefix + " " + (e === null || e === undefined ? "?" : (e as Error).message)); }
function path(parts: any[]): string { return JSON.stringify(parts); }

// No user gesture: every picker refuses.
showOpenFilePicker().then(() => log("nogesture open resolved")).catch((e: Error) => log("nogesture open " + e.message));
showDirectoryPicker().then(() => log("nogesture dir resolved")).catch((e: Error) => log("nogesture dir " + e.message));

document.getElementById("open")!.addEventListener("click", () => {
  showOpenFilePicker({ multiple: true }).then((handles: any[]) => {
    log("open count " + handles.length + " " + handles[0].kind + " " + handles[0].name);
    return handles[0].getFile();
  }).then((file: any) => {
    log("open file " + file.name + " " + file.size + " " + file.type);
    return file.text();
  }).then((text: any) => log("open text " + text)).catch((e: any) => fail("open err", e));
});

document.getElementById("save")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "out.txt" }).then((handle: any) => {
    log("save handle " + handle.kind + " " + handle.name);
    return handle.createWritable({ keepExistingData: false }).then((w: any) => {
      return w.write("hello writable").then(() => w.seek(6)).then(() => w.write("WRITABLE")).then(() => w.close());
    });
  }).then(() => log("save wrote")).catch((e: any) => fail("save err", e));
});

document.getElementById("blob")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "blob.txt" }).then((handle: any) => {
    return handle.createWritable().then((w: any) => w.write(new Blob(["blob bytes"], { type: "text/plain" })).then(() => w.close()));
  }).then(() => log("blob wrote")).catch((e: any) => fail("blob err", e));
});

document.getElementById("pending")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "pending.txt" }).then((handle: any) => {
    return handle.createWritable().then((w: any) => {
      const written = w.write(new Blob(["pending bytes"], { type: "text/plain" }));
      return w.close().then(() => written).then(() => log("pending wrote"));
    });
  }).catch((e: any) => fail("pending err", e));
});

document.getElementById("special")!.addEventListener("click", () => {
  showDirectoryPicker().then((dir: any) => {
    const names: string[] = [];
    const it = dir.values();
    const step = (): any => it.next().then((r: any) => {
      if (r.done) {
        log("special " + names.join(","));
        return dir.getFileHandle("link").then(() => log("link handle yes"))
          .catch((e: Error) => log("link handle " + e.message.split(":")[0]));
      }
      names.push(r.value.name + ":" + r.value.kind);
      return step();
    });
    return step();
  }).catch((e: any) => fail("special err", e));
});

document.getElementById("mode")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "mode.txt" }).then((handle: any) => {
    return handle.createWritable().then((w: any) => w.write("mode bytes").then(() => w.close()));
  }).then(() => log("mode wrote")).catch((e: any) => fail("mode err", e));
});

document.getElementById("dir")!.addEventListener("click", () => {
  showDirectoryPicker().then((dir: any) => {
    log("dir handle " + dir.kind + " " + dir.name);
    return dir.getFileHandle("one.txt").then((f: any) => dir.resolve(f)).then((parts: any[]) => {
      log("dir resolve " + path(parts));
      return dir.getFileHandle("one.txt");
    }).then((f: any) => f.getFile()).then((file: any) => file.text()).then((text: any) => {
      log("dir read " + text);
      return dir.getDirectoryHandle("made", { create: true });
    }).then((sub: any) => {
      log("dir made " + sub.kind + " " + sub.name);
      return sub.isSameEntry(sub);
    }).then((same: any) => {
      log("dir same " + String(same));
      const it = dir.values();
      return it.next().then((a: any) => it.next().then((b: any) => it.next().then((c: any) => {
        log("dir iter " + a.value.name + "," + b.value.name + "," + String(c.done));
      })));
    }).then(() => dir.removeEntry("made")).then(() => {
      log("dir removed");
      return dir.removeEntry("missing");
    }).then(() => log("dir missing removed")).catch((e: any) => {
      if (String((e as Error).message).indexOf("NotFoundError") >= 0) log("dir missing NotFoundError");
      else fail("dir err", e);
      let nameError = "none";
      return dir.getFileHandle("../escape").catch((n: Error) => { nameError = (n.message.indexOf("TypeError") >= 0) ? "TypeError" : n.message; })
        .then(() => dir.removeEntry("..").catch((n: Error) => { if (nameError === "TypeError" && n.message.indexOf("TypeError") >= 0) nameError = "TypeError both"; }))
        .then(() => log("dir names " + nameError));
    });
  }).catch((e: any) => fail("dir top", e));
});

document.getElementById("drop")!.addEventListener("dragover", (event: any) => {
  event.preventDefault();
});
document.getElementById("drop")!.addEventListener("drop", (event: any) => {
  const dt = event.dataTransfer;
  const item = dt.items[0];
  log("drop item " + item.kind + " " + String(item.getAsFileSystemHandle === undefined));
  item.getAsFileSystemHandle().then((handle: any) => {
    log("drop handle " + (handle === null ? "null" : handle.kind + " " + handle.name));
    return handle === null ? null : handle.getFile();
  }).then((file: any) => {
    if (file !== null) return file.text();
    return "";
  }).then((text: any) => log("drop text " + text)).catch((e: any) => fail("drop err", e));
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-fsa-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const fixtures = join(dir, "fixtures");
mkdirSync(fixtures, { recursive: true });
const alpha = join(fixtures, "alpha.txt");
const beta = join(fixtures, "beta.txt");
writeFileSync(alpha, "alpha body");
writeFileSync(beta, "beta body");
const folder = join(fixtures, "folder");
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "one.txt"), "one body");

function run(steps: string, env: Record<string, string> = {}): string[] {
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps, ...env } });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return r.stdout.split("\n").slice(0, -1);
}
/** A run's own lines: every run announces the no-gesture refusal as it loads. */
function body(lines: string[]): string[] {
  return lines.filter((l) => !l.startsWith("nogesture "));
}

const nogesture = run("frame 0");
for (const line of nogesture) console.log(`     got ${line}`);
check("opening a picker needs a gesture", nogesture.length >= 2 &&
  nogesture[0].startsWith("nogesture open SecurityError") && nogesture[1].startsWith("nogesture dir SecurityError"),
  JSON.stringify(nogesture));

const open = body(run("click #open", { NATIVE_PICKER_FILES: alpha + "\n" + beta }));
for (const line of open) console.log(`     got ${line}`);
same("the open picker makes handles", open[0], "open count 2 file alpha.txt");
same("a handle reads its file", open[1], "open file alpha.txt 10 text/plain");
same("and its bytes", open[2], "open text alpha body");

const out = join(fixtures, "out.txt");
writeFileSync(out, "old contents");
const saved = body(run("click #save | wait 200", { NATIVE_PICKER_FILES: out }));
for (const line of saved) console.log(`     got ${line}`);
check("the save picker writes a file", existsSync(out) && readFileSync(out, "utf8") === "hello WRITABLE",
  existsSync(out) ? JSON.stringify(readFileSync(out, "utf8")) : "no file");

const blobOut = join(fixtures, "blob.txt");
const blobWrite = body(run("click #blob | wait 300", { NATIVE_PICKER_FILES: blobOut }));
for (const line of blobWrite) console.log(`     got ${line}`);
check("a Blob writes its bytes", existsSync(blobOut) && readFileSync(blobOut, "utf8") === "blob bytes",
  existsSync(blobOut) ? JSON.stringify(readFileSync(blobOut, "utf8")) : "no file");

const pendingOut = join(fixtures, "pending.txt");
const pendingWrite = body(run("click #pending | wait 300", { NATIVE_PICKER_FILES: pendingOut }));
for (const line of pendingWrite) console.log(`     got ${line}`);
check("close waits for a pending write", existsSync(pendingOut) && readFileSync(pendingOut, "utf8") === "pending bytes",
  existsSync(pendingOut) ? JSON.stringify(readFileSync(pendingOut, "utf8")) : "no file");

// Only regular files and folders are exposed. A FIFO would block a reader, and a link would
// leave the selected folder.
const special = join(fixtures, "special");
mkdirSync(special, { recursive: true });
writeFileSync(join(special, "ok.txt"), "ok");
const secret = join(fixtures, "secret.txt");
writeFileSync(secret, "secret");
let linkMade = false;
try { symlinkSync(secret, join(special, "link")); linkMade = true; } catch {}
const fifo = join(special, "pipe");
const madeFifo = spawnSync("mkfifo", [fifo]).status === 0;
const specialRun = body(run("click #special | wait 500", { NATIVE_PICKER_FILES: special }));
for (const line of specialRun) console.log(`     got ${line}`);
const specialText = specialRun.join("\n");
check("a folder lists only regular files and folders",
  specialText.indexOf("special ok.txt:file") >= 0 && specialText.indexOf("link:") < 0 && specialText.indexOf("pipe:") < 0,
  specialText);
if (linkMade) check("a link child is not opened", specialText.indexOf("link handle NotFoundError") >= 0, specialText);

const modeOut = join(fixtures, "mode.txt");
writeFileSync(modeOut, "old");
chmodSync(modeOut, 0o600);
const modeRun = body(run("click #mode | wait 300", { NATIVE_PICKER_FILES: modeOut }));
for (const line of modeRun) console.log(`     got ${line}`);
check("close keeps a 0600 file's mode", existsSync(modeOut) && (statSync(modeOut).mode & 0o777) === 0o600,
  existsSync(modeOut) ? (statSync(modeOut).mode & 0o777).toString(8) : "no file");

const victim = join(fixtures, "writable-victim.txt");
writeFileSync(victim, "keep");
const hijack = join(fixtures, "hijack.txt");
if (linkMade) {
  try { symlinkSync(victim, hijack + ".native-writable"); } catch {}
  run("click #mode | wait 300", { NATIVE_PICKER_FILES: hijack });
  check("a writable doesn't write through a planted partial link",
    readFileSync(victim, "utf8") === "keep", JSON.stringify(readFileSync(victim, "utf8")));
  check("the writable saves a regular file over the link",
    existsSync(hijack) && readFileSync(hijack, "utf8") === "mode bytes",
    existsSync(hijack) ? JSON.stringify(readFileSync(hijack, "utf8")) : "no file");
}

const directory = body(run("click #dir | wait 400", { NATIVE_PICKER_FILES: folder }));
for (const line of directory) console.log(`     got ${line}`);
const joined = directory.join("\n");
check("the folder picker makes a handle", joined.indexOf("dir handle directory folder") >= 0, joined);
check("resolve gives the path", joined.indexOf('dir resolve ["one.txt"]') >= 0, joined);
check("a child file reads", joined.indexOf("dir read one body") >= 0, joined);
check("a child folder is made", joined.indexOf("dir made directory made") >= 0, joined);
check("same entry", joined.indexOf("dir same true") >= 0, joined);
check("a folder iterates", joined.indexOf("dir iter made,one.txt,true") >= 0, joined);
check("an entry is removed", joined.indexOf("dir removed") >= 0, joined);
check("a missing entry is NotFoundError", joined.indexOf("dir missing NotFoundError") >= 0, joined);
check("names can't leave the folder", joined.indexOf("dir names TypeError both") >= 0, joined);
check("the made folder is gone", !existsSync(join(folder, "made")));

const dropped = body(run("dropfiles #drop " + alpha + " | wait 400"));
for (const line of dropped) console.log(`     got ${line}`);
check("a dragged file has a handle", dropped.join("\n").indexOf("drop handle file alpha.txt") >= 0, dropped.join("\n"));
check("and reads through it", dropped.join("\n").indexOf("drop text alpha body") >= 0, dropped.join("\n"));

const cancelled = body(run("click #open", { NATIVE_PICKER_FILES: "" }));
same("a dismissed picker rejects with AbortError", cancelled[0], "open err AbortError: The user aborted a request.");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
