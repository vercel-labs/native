// The File System Access API: the open/save/folder pickers, the file and folder handles they
// return, reading a file through a handle, the atomic writable stream (write/seek/truncate/close/
// abort), a folder's children and iteration, resolve(), removal, and the handle a dragged file
// gives. The pickers answer from NATIVE_PICKER_FILES, as the dialog seam's tests do.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=400, height=460"><style>
body { margin: 0; }
button { position: absolute; left: 10px; width: 100px; height: 24px; }
#open { top: 10px; } #save { top: 44px; } #dir { top: 78px; }
#blob { top: 112px; } #pending { top: 112px; left: 220px; }
#special { top: 180px; } #mode { top: 214px; } #swap { top: 248px; }
#order { top: 180px; left: 220px; } #fail { top: 214px; left: 220px; }
#keep { top: 248px; left: 220px; }
#create { top: 282px; } #dirswap { top: 282px; left: 220px; }
#stale { top: 316px; } #stale-write { top: 316px; left: 220px; }
#drop { position: absolute; left: 10px; top: 130px; width: 200px; height: 60px; background: #eeeeee; }
</style></head><body>
<button id="open">open</button>
<button id="save">save</button>
<button id="dir">dir</button>
<button id="blob">blob</button>
<button id="pending">pending</button>
<button id="special">special</button>
<button id="mode">mode</button>
<button id="swap">swap</button>
<button id="order">order</button>
<button id="fail">fail</button>
<button id="keep">keep</button>
<button id="create">create</button>
<button id="dirswap">dirswap</button>
<button id="stale">stale</button>
<button id="stale-write">stale-write</button>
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

document.getElementById("order")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "order.txt" }).then((handle: any) => {
    return handle.createWritable().then((w: any) => {
      const first = w.write("1234");
      const seek = w.seek(2);
      const truncate = w.truncate(6);
      log("order promises " + String(typeof seek.then === "function") + " " + String(typeof truncate.then === "function"));
      first.then(() => seek).then(() => truncate).then(() => w.write("XY")).then(() => w.close());
    });
  }).then(() => log("order wrote")).catch((e: any) => fail("order err", e));
});

document.getElementById("fail")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "fail.txt" }).then((handle: any) => {
    return handle.createWritable().then((w: any) => {
      const writer = w.getWriter();
      const closed = writer.closed.then(() => log("closed resolved"))
        .catch(() => log("closed rejected"));
      return w.write("x").then(() => w.close()).catch(() => log("close err")).then(() => closed);
    });
  }).catch((e: any) => fail("fail err", e));
});

document.getElementById("swap")!.addEventListener("click", () => {
  showOpenFilePicker().then((handles: any[]) => handles[0].getFile()).then((file: any) => {
    log("swap got");
    return new Promise<void>((resolve) => setTimeout(resolve, 300)).then(() => file.text());
  }).then((text: any) => log("swap text " + text))
    .catch((e: Error) => log("swap err " + e.message.split(":")[0]));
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

document.getElementById("keep")!.addEventListener("click", () => {
  showSaveFilePicker({ suggestedName: "keep.txt" }).then((handle: any) => {
    log("keep handle " + handle.kind + " " + handle.name);
    return handle.createWritable({ keepExistingData: true }).then((w: any) => {
      return w.seek(6).then(() => w.write("EDITED")).then(() => w.close());
    });
  }).then(() => log("keep wrote")).catch((e: any) => fail("keep err", e));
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

document.getElementById("create")!.addEventListener("click", () => {
  showDirectoryPicker().then((dir: any) => {
    // A link is planted at "race.txt" while these run: the file that appears there is never
    // opened or cut short, only reported as a link.
    const step = (i: number): any => i <= 0 ? Promise.resolve()
      : dir.getFileHandle("race.txt", { create: true }).catch(() => undefined).then(() => step(i - 1));
    return step(300).then(() => log("create done"));
  }).catch((e: any) => fail("create err", e));
});

document.getElementById("dirswap")!.addEventListener("click", () => {
  showDirectoryPicker().then((dir: any) => {
    log("dirswap got");
    return new Promise<void>((resolve) => setTimeout(resolve, 300)).then(() => dir.keys().next());
  }).then((r: any) => log("dirswap listed " + r.value))
    .catch((e: Error) => log("dirswap err " + e.message.split(":")[0]));
});

// A file handle taken before its folder was replaced answers for the folder it was made in: once
// the folder (or an ancestor of it) is a link to a folder nobody chose, the read is refused
// instead of handing over what the link names.
document.getElementById("stale")!.addEventListener("click", () => {
  showDirectoryPicker().then((dir: any) => {
    return dir.getFileHandle("doc.txt").then((f: any) => {
      log("stale got");
      return new Promise<void>((resolve) => setTimeout(resolve, 300)).then(() => f.getFile());
    }).then((file: any) => file.text())
      .then((text: any) => log("stale text " + text))
      .catch((e: Error) => log("stale err " + e.message.split(":")[0]));
  }).catch((e: any) => fail("stale top", e));
});

// The same, for a write: the entry the link names keeps its bytes, and the write is refused.
document.getElementById("stale-write")!.addEventListener("click", () => {
  showDirectoryPicker().then((dir: any) => {
    return dir.getFileHandle("doc.txt").then((f: any) => {
      log("stale write got");
      return new Promise<void>((resolve) => setTimeout(resolve, 300))
        .then(() => f.createWritable())
        .then((w: any) => w.write("HIJACKED").then(() => w.close()));
    }).then(() => log("stale wrote"))
      .catch((e: Error) => log("stale write err " + e.message.split(":")[0]));
  }).catch((e: any) => fail("stale write top", e));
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

function runWithSwap(program: string, env: Record<string, string>, marker: string, swap: () => void, ms: number, steps = "click #swap | wait 1200"): Promise<{ lines: string[]; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(program, [], { env: { ...process.env, NATIVE_STEPS: steps, ...env } });
    let out = "", swapped = false, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, ms);
    child.stdout.on("data", (d: any) => {
      out += String(d);
      if (!swapped && out.indexOf(marker) >= 0) { swapped = true; swap(); }
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ lines: out.split("\n").slice(0, -1), timedOut });
    });
  });
}

/** A run whose app keeps the event loop free: `work` runs on a timer for as long as the app is
 *  alive, so a test can race the app instead of running it to completion first. */
function runWhile(
  program: string,
  env: Record<string, string>,
  steps: string,
  work: () => void,
  ms: number,
): Promise<string[]> {
  return new Promise((resolve) => {
    const child = spawn(program, [], { env: { ...process.env, NATIVE_STEPS: steps, ...env } });
    const timer = setInterval(work, 1);
    const kill = setTimeout(() => child.kill("SIGKILL"), ms);
    let out = "";
    child.stdout.on("data", (d: any) => { out += String(d); });
    child.on("close", () => {
      clearInterval(timer);
      clearTimeout(kill);
      resolve(out.split("\n").slice(0, -1));
    });
  });
}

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

// A writer that keeps the file's data starts from its bytes; one that cannot read the entry it
// writes fails there, instead of starting from nothing and saving that over the contents it was
// asked to keep.
const keepOut = join(fixtures, "keep.txt");
writeFileSync(keepOut, "old contents");
const keepRun = body(run("click #keep | wait 300", { NATIVE_PICKER_FILES: keepOut }));
for (const line of keepRun) console.log(`     got ${line}`);
check("keepExistingData writes over the bytes it keeps",
  existsSync(keepOut) && readFileSync(keepOut, "utf8") === "old coEDITED",
  existsSync(keepOut) ? JSON.stringify(readFileSync(keepOut, "utf8")) : "no file");

const keepPipe = join(fixtures, "keep-pipe");
if (spawnSync("mkfifo", [keepPipe]).status === 0) {
  const pipeRun = body(run("click #keep | wait 300", { NATIVE_PICKER_FILES: keepPipe }));
  for (const line of pipeRun) console.log(`     got ${line}`);
  check("a writer that cannot read the entry fails",
    pipeRun.join("\n").indexOf("keep err TypeMismatchError") >= 0, pipeRun.join("\n"));
  check("and the entry it could not read is still there", statSync(keepPipe).isFIFO());
}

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

// A file swapped for a link between getFile() and a later read is a NotReadableError, not the
// link's target.
{
  const path = join(fixtures, "swap.txt");
  writeFileSync(path, "before");
  const secret = join(fixtures, "swap-secret.txt");
  writeFileSync(secret, "secret");
  const moved = join(fixtures, "swap-real.txt");
  const runSwap = await runWithSwap(exe, { NATIVE_PICKER_FILES: path }, "swap got", () => {
    try { renameSync(path, moved); } catch {}
    try { symlinkSync(secret, path); } catch {}
  }, 8000);
  const joined = runSwap.lines.join("\n");
  for (const line of runSwap.lines) console.log(`     got ${line}`);
  check("a file swapped after getFile is NotReadableError",
    joined.indexOf("swap err NotReadableError") >= 0 && joined.indexOf("secret") < 0, joined);
  try { unlinkSync(path); } catch {}
  try { renameSync(moved, path); } catch {}
}

// A create is exclusive: a link planted at the name between the look and the make is never
// followed, so the file it points at keeps its bytes. The app runs asynchronously here, because a
// synchronous run blocks the event loop and the planter below would never fire between the app's
// creates.
if (linkMade) {
  const raced = join(fixtures, "create-race");
  mkdirSync(raced, { recursive: true });
  const target = join(fixtures, "create-race-victim.txt");
  writeFileSync(target, "victim bytes");
  const planted = join(raced, "race.txt");
  let plantedCount = 0;
  const createRun = await runWhile(
    exe,
    { NATIVE_PICKER_FILES: raced },
    "click #create | wait 1500",
    () => {
      try { symlinkSync(target, planted); } catch {}
      try { unlinkSync(planted); } catch {}
      plantedCount++;
    },
    20000,
  );
  try { unlinkSync(planted); } catch {}
  for (const line of createRun) console.log(`     got ${line}`);
  check("the race plants links while the app creates", plantedCount > 0, String(plantedCount));
  check("a create never truncates the file a raced link points at",
    readFileSync(target, "utf8") === "victim bytes", JSON.stringify(readFileSync(target, "utf8")));
  check("a create finishes while links are planted at its name",
    createRun.join("\n").indexOf("create done") >= 0, createRun.join("\n"));
}

// A folder replaced after the picker answered is refused, so a walk never lists what took its
// place.
{
  const picked = join(fixtures, "dirswap-picked");
  const other = join(fixtures, "dirswap-other");
  mkdirSync(picked, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(picked, "mine.txt"), "mine");
  writeFileSync(join(other, "theirs.txt"), "theirs");
  const dirSwap = await runWithSwap(exe, { NATIVE_PICKER_FILES: picked }, "dirswap got", () => {
    try { renameSync(picked, join(fixtures, "dirswap-moved")); } catch {}
    try { mkdirSync(picked); } catch {}
    writeFileSync(join(picked, "theirs.txt"), "theirs");
  }, 5000, "click #dirswap | wait 1200");
  for (const line of dirSwap.lines) console.log(`     got ${line}`);
  const dirSwapText = dirSwap.lines.join("\n");
  check("a folder replaced after the pick is refused",
    dirSwapText.indexOf("dirswap err NotFoundError") >= 0, dirSwapText);
}

// A handle whose folder is replaced by a link answers for the folder it was made in: a read is
// refused instead of handing over what the link names, and a write leaves that file's bytes alone.
// The replacement goes through the folder itself in one run and through an ancestor in the other,
// which is the form a check of the last name alone misses.
for (const through of ["the folder", "an ancestor"]) {
  for (const action of ["#stale", "#stale-write"]) {
    const root = join(fixtures, `${through === "the folder" ? "stale-folder" : "stale-ancestor"}-${action.slice(1)}`);
    const share = join(root, "share");
    const picked = through === "the folder" ? share : join(share, "picked");
    const privateDir = join(root, "private");
    // What the page never chose: the same file name, holding other bytes.
    const privateDoc = through === "the folder" ? join(privateDir, "doc.txt") : join(privateDir, "picked", "doc.txt");
    mkdirSync(picked, { recursive: true });
    mkdirSync(through === "the folder" ? privateDir : join(privateDir, "picked"), { recursive: true });
    writeFileSync(join(picked, "doc.txt"), "mine");
    writeFileSync(privateDoc, "PRIVATE");
    // The picked folder's path (or the folder above it) is renamed aside and a link to a folder the
    // page never chose takes its name.
    let swapped = false;
    const swap = (): void => {
      try { renameSync(share, join(root, "share-aside")); } catch {}
      try { symlinkSync(privateDir, share); swapped = true; } catch {}
    };
    const what = action === "#stale" ? "a read" : "a write";
    const marker = action === "#stale" ? "stale got" : "stale write got";
    const run1 = await runWithSwap(exe, { NATIVE_PICKER_FILES: picked }, marker, swap, 8000,
      `click ${action} | wait 1500`);
    for (const line of run1.lines) console.log(`     got ${line}`);
    const text = run1.lines.join("\n");
    if (!swapped) {
      check(`${what} after ${through} became a link is refused (no links here)`, true);
      continue;
    }
    if (action === "#stale") {
      check(`a read after ${through} became a link is refused`,
        text.indexOf("stale err NotFoundError") >= 0 && text.indexOf("PRIVATE") < 0, text);
    } else {
      check(`a write after ${through} became a link is refused`,
        text.indexOf("stale write err") >= 0 && text.indexOf("stale wrote") < 0, text);
      check(`and the file the link names keeps its bytes (${through})`,
        readFileSync(privateDoc, "utf8") === "PRIVATE", JSON.stringify(readFileSync(privateDoc, "utf8")));
    }
  }
}

const orderOut = join(fixtures, "order.txt");
const orderRun = body(run("click #order | wait 400", { NATIVE_PICKER_FILES: orderOut }));
for (const line of orderRun) console.log(`     got ${line}`);
const orderText = orderRun.join("\n");
check("seek and truncate return promises after queued writes",
  orderText.indexOf("order promises true true") >= 0 && existsSync(orderOut) &&
  orderText.indexOf("order wrote") >= 0, orderText);
check("a queued seek and truncate apply in order",
  existsSync(orderOut) && readFileSync(orderOut, "latin1") === "12XY\u0000\u0000",
  existsSync(orderOut) ? JSON.stringify(readFileSync(orderOut, "latin1")) : "no file");

const failOut = join(fixtures, "missing-dir", "fail.txt");
const failRun = body(run("click #fail | wait 400", { NATIVE_PICKER_FILES: failOut }));
for (const line of failRun) console.log(`     got ${line}`);
check("writer.closed rejects when saving fails", failRun.join("\n").indexOf("closed rejected") >= 0,
  failRun.join("\n"));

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
