// <input type="file">: the Chrome-style control, the FileList a pick fills, the fake path its value
// has, the events a choice (or a dismissed dialog) sends, a folder walk for webkitdirectory, the
// bytes a FormData upload carries, and the Save dialog an <a download> link opens. The dialog
// answers from NATIVE_PICKER_FILES, so each run picks the files it names.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { suggestedDownloadName } from "../runtime/download-name.ts";
import { downloadMark, markDownloadedFile, marksDownloads } from "../runtime/download-mark.ts";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";

interface Image {
  w: number;
  h: number;
  rgba: Uint8Array;
}

function decodePng(path: string): Image {
  const b = readFileSync(path);
  let i = 8;
  let w = 0;
  let h = 0;
  const idat: Buffer[] = [];
  while (i < b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString("ascii", i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    }
    if (type === "IDAT") idat.push(data);
    i += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = w * bpp + 1;
  const out = new Uint8Array(w * h * bpp);
  let prev = new Uint8Array(w * bpp);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * stride];
    const line = raw.subarray(y * stride + 1, y * stride + 1 + w * bpp);
    const cur = new Uint8Array(w * bpp);
    for (let x = 0; x < w * bpp; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur[x] = v & 255;
    }
    out.set(cur, y * w * bpp);
    prev = cur;
  }
  return { w, h, rgba: out };
}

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
<html><head><meta charset="utf-8"><meta name="native-window" content="width=500, height=300"><style>
body { margin: 0; background: #fff; font: 13.33px Arial; }
#one { position: absolute; left: 10px; top: 10px; }
#multi { position: absolute; left: 10px; top: 50px; }
#styled { position: absolute; left: 10px; top: 90px; }
#dir { position: absolute; left: 10px; top: 130px; }
#dis { position: absolute; left: 10px; top: 170px; }
#link { position: absolute; left: 10px; top: 220px; }
#datalink { position: absolute; left: 100px; top: 220px; }
#styled::file-selector-button { background: rgb(0, 128, 0); color: rgb(255, 255, 255); }
</style></head><body>
<input id="one" type="file">
<input id="multi" type="file" multiple>
<input id="styled" type="file">
<input id="dir" type="file" webkitdirectory>
<input id="dis" type="file" disabled>
<a id="link" download="report.txt">save</a>
<a id="datalink" download="data.txt" href="data:text/plain,from%20data">data</a>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
function input(id: string): HTMLInputElement { return document.getElementById(id) as HTMLInputElement; }
function names(files: FileList): string {
  let out = "";
  for (let i = 0; i < files.length; i++) {
    out += (i === 0 ? "" : "|") + files[i].name + "@" + files[i].webkitRelativePath;
  }
  return out;
}
for (const id of ["one", "multi", "dir", "dis"]) {
  const el = input(id);
  for (const type of ["input", "change", "cancel"]) {
    el.addEventListener(type, () => {
      if (type === "cancel") { log(id + " cancel"); return; }
      log(id + " " + type + " " + el.files!.length + " " + names(el.files!) + " value=" + el.value);
    });
  }
}

// A FileList is the object a field holds, shared when a script hands one over, and only a
// FileList may be set.
const a = input("one");
log("load instanceof " + String(a.files instanceof FileList));
log("load identity " + String(a.files === a.files));
log("load empty value " + JSON.stringify(a.value));
const dt = new DataTransfer();
dt.items.add(new File(["hello upload"], "up.txt", { type: "text/plain" }));
log("load dt files " + dt.files.length + " " + dt.files[0].name);
a.files = dt.files;
log("load shared " + String(a.files === dt.files) + " value " + JSON.stringify(a.value));
a.files = null;
log("load null keeps " + String(a.files === dt.files));
let threw = "none";
try { const setter = a as any; setter.files = []; } catch (e) { threw = (e as Error).message.indexOf("FileList") >= 0 ? "TypeError" : "other"; }
log("load array setter " + threw);
a.files = null;
a.value = "";
log("load cleared " + a.files!.length);

// A type change through file and back starts from the default value, as HTML says.
const t = document.createElement("input") as HTMLInputElement;
t.value = "foo";
t.type = "file";
t.type = "text";
log("load type roundtrip " + JSON.stringify(t.value));
const t2 = document.createElement("input") as HTMLInputElement;
t2.setAttribute("value", "bar");
t2.value = "foo";
t2.type = "file";
t2.type = "text";
log("load type roundtrip attr " + JSON.stringify(t2.value));

// A reset clears a file field, and a required file field is missing until it holds one.
const form = document.createElement("form") as HTMLFormElement;
const rf = document.createElement("input") as HTMLInputElement;
rf.type = "file";
rf.required = true;
form.appendChild(rf);
log("load required empty " + String(!rf.checkValidity()));
const dt2 = new DataTransfer();
dt2.items.add(new File(["x"], "x.txt"));
rf.files = dt2.files;
log("load required filled " + String(rf.checkValidity()));
form.reset();
log("load reset " + rf.files!.length);

// The multipart body a FormData upload makes carries the file's real bytes.
const upload = new FormData();
upload.append("f", dt.files[0]);
new Response(upload).arrayBuffer().then((buf: ArrayBuffer) => {
  const text = new TextDecoder().decode(new Uint8Array(buf));
  log("load multipart " + String(text.indexOf("hello upload") >= 0) + " " + String(text.indexOf("filename=\\"up.txt\\"") >= 0));
});
new Response(upload).arrayBuffer().then((buf: ArrayBuffer) => {
  const text = new TextDecoder().decode(new Uint8Array(buf));
  log("load multipart bytes " + String(buf.byteLength > 100));
});

const rect = input("one").getBoundingClientRect();
log("load rect " + Math.round(rect.width) + "x" + Math.round(rect.height));
const button = getComputedStyle(input("one"), "::file-selector-button");
log("load button style " + button.backgroundColor + " " + button.color);
const styled = getComputedStyle(input("styled"), "::file-selector-button");
log("load styled button " + styled.backgroundColor + " " + styled.color);

// A blob URL the way an export button makes one, and a data: URL: both save their bytes.
const objectUrl = URL.createObjectURL(new Blob(["saved bytes"], { type: "text/plain" }));
document.getElementById("link")!.setAttribute("href", objectUrl);
fetch(objectUrl).then((r) => r.arrayBuffer()).then((buf: ArrayBuffer) => {
  log("load blob fetch " + new TextDecoder().decode(new Uint8Array(buf)));
}).catch((e: Error) => {
  log("load blob fetch FAIL " + e.message);
});

`;

const dir = mkdtempSync(join(tmpdir(), "native-file-input-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

// A page can save a download without ever naming a file input. Its link still has to save
// rather than navigate even though the file-input decision is off for the app.
const onlyDir = mkdtempSync(join(tmpdir(), "native-download-only-"));
writeFileSync(join(onlyDir, "index.html"),
  '<!doctype html><html><body><a id="d" download="only.txt" href="data:text/plain,only%20bytes">save</a>' +
  '<script type="module" src="./app.ts"></script></body></html>\n');
writeFileSync(join(onlyDir, "app.ts"), 'export {};\n');
const onlyExe = join(onlyDir, "app");
const onlyBuild = spawnSync("node", ["compiler/cli.ts", "build", onlyDir, "-o", onlyExe], { encoding: "utf8" });
if (onlyBuild.status !== 0) throw new Error(`download-only build failed\n${onlyBuild.stderr}`);

// A dependency, not the app's own source, creates the file input. The installer decision must
// follow the app's import into the package.
const depDir = mkdtempSync(join(tmpdir(), "native-file-dep-"));
const depPkg = join(depDir, "node_modules", "test-file-dep");
mkdirSync(depPkg, { recursive: true });
writeFileSync(join(depPkg, "package.json"), '{ "name": "test-file-dep", "version": "1.0.0", "type": "module", "main": "index.js" }\n');
writeFileSync(join(depPkg, "index.js"),
  'export function make() {\n' +
  '  const input = document.createElement("input");\n' +
  '  input.type = "file";\n' +
  '  input.id = "dep-input";\n' +
  '  input.addEventListener("change", () => console.log("dep change " + (input.files === null ? 0 : input.files.length)));\n' +
  '  document.body.appendChild(input);\n' +
  '}\n');
writeFileSync(join(depDir, "index.html"),
  '<!doctype html><html><body><button id="make">make</button><script type="module" src="./app.ts"></script></body></html>\n');
writeFileSync(join(depDir, "app.ts"), 'import { make } from "test-file-dep";\nmake();\n');
const depExe = join(depDir, "app");
const depBuild = spawnSync("node", ["compiler/cli.ts", "build", depDir, "-o", depExe], { encoding: "utf8" });
if (depBuild.status !== 0) throw new Error(`dependency file-input build failed\n${depBuild.stderr}`);

// The same, with the package's entry only re-exporting the module that makes the input: the scan
// has to follow the package's own import to reach it.
const barrelDir = mkdtempSync(join(tmpdir(), "native-file-barrel-"));
const barrelPkg = join(barrelDir, "node_modules", "test-barrel-dep");
mkdirSync(barrelPkg, { recursive: true });
writeFileSync(join(barrelPkg, "package.json"), '{ "name": "test-barrel-dep", "version": "1.0.0", "type": "module", "main": "index.js" }\n');
writeFileSync(join(barrelPkg, "index.js"), 'export { make } from "./make.js";\n');
writeFileSync(join(barrelPkg, "make.js"),
  'export function make() {\n' +
  '  const input = document.createElement("input");\n' +
  '  input.type = "file";\n' +
  '  input.id = "barrel-input";\n' +
  '  input.addEventListener("change", () => console.log("barrel change " + (input.files === null ? 0 : input.files.length)));\n' +
  '  document.body.appendChild(input);\n' +
  '}\n');
writeFileSync(join(barrelDir, "index.html"),
  '<!doctype html><html><body><button id="make-barrel">make</button><script type="module" src="./app.ts"></script></body></html>\n');
writeFileSync(join(barrelDir, "app.ts"), 'import { make } from "test-barrel-dep";\nmake();\n');
const barrelExe = join(barrelDir, "app");
const barrelBuild = spawnSync("node", ["compiler/cli.ts", "build", barrelDir, "-o", barrelExe], { encoding: "utf8" });
if (barrelBuild.status !== 0) throw new Error(`re-exported file-input build failed\n${barrelBuild.stderr}`);

const fixtures = join(dir, "fixtures");

same("a Content-Disposition name is used",
  suggestedDownloadName("", 'attachment; filename="server.bin"', "http://x/url.bin"), "server.bin");
same("a download attribute name wins over the header",
  suggestedDownloadName("attr.bin", "attachment; filename=server.bin", "http://x/url.bin"), "attr.bin");
same("an RFC 5987 name is decoded",
  suggestedDownloadName("", "attachment; filename*=UTF-8''caf%C3%A9.txt", "http://x/url.bin"), "café.txt");
// A saved file records the zone it came from where the platform has such a mark: the Internet
// zone for every download, and the address itself only when it is an http(s) one.
const httpsMark = downloadMark("https://example.com/report.pdf");
check("a download mark names the Internet zone", httpsMark.indexOf("[ZoneTransfer]") === 0 && httpsMark.indexOf("ZoneId=3") >= 0, JSON.stringify(httpsMark));
same("a download mark names the address it came from",
  httpsMark.split("\n").filter((line) => line.startsWith("HostUrl=")), ["HostUrl=https://example.com/report.pdf"]);
check("a data: download mark carries only the zone",
  downloadMark("data:text/plain,bytes").indexOf("HostUrl=") < 0, JSON.stringify(downloadMark("data:text/plain,bytes")));
check("a download mark leaves out an address too long to repeat",
  downloadMark("https://example.com/" + "a".repeat(3000)).indexOf("HostUrl=") < 0);
check("only Windows records a download's zone",
  marksDownloads("win32") && !marksDownloads("darwin") && !marksDownloads("linux"));
// The files sit beside the run's own directory: the fixtures folder is made further down, and a
// mark is about the file, not about where it is.
const marked = join(dir, "marked.txt");
writeFileSync(marked, "bytes");
await markDownloadedFile(marked, "https://example.com/marked.txt", "win32");
same("a marked download carries the zone in its Zone.Identifier stream",
  readFileSync(marked + ":Zone.Identifier", "utf8"), "[ZoneTransfer]\nZoneId=3\nHostUrl=https://example.com/marked.txt\n");
const unmarked = join(dir, "unmarked.txt");
writeFileSync(unmarked, "bytes");
// A platform without the mark is named rather than taken from the host, so this holds on Windows
// too, where the same call would write the stream.
await markDownloadedFile(unmarked, "https://example.com/unmarked.txt", "darwin");
check("a platform without the mark writes no zone stream beside the saved file", !existsSync(unmarked + ":Zone.Identifier"));

mkdirSync(fixtures, { recursive: true });
const alpha = join(fixtures, "alpha.txt");
const beta = join(fixtures, "beta.png");
writeFileSync(alpha, "alpha body");
writeFileSync(beta, "beta body");
const folder = join(fixtures, "folder");
mkdirSync(join(folder, "sub"), { recursive: true });
writeFileSync(join(folder, "one.txt"), "one");
writeFileSync(join(folder, "sub", "two.md"), "two");
writeFileSync(join(folder, ".dot"), "dot");
markSymlink(join(folder, "link"), "/etc/hostname");

function markSymlink(link: string, target: string): void {
  try {
    symlinkSync(target, link);
  } catch {
    // A host without symlinks has nothing to skip.
  }
}

function runExe(program: string, steps: string, env: Record<string, string> = {}): string[] {
  const r = spawnSync(program, [], {
    encoding: "utf8",
    env: { ...process.env, NATIVE_STEPS: steps, ...env },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  return r.stdout.split("\n").slice(0, -1);
}
function run(steps: string, env: Record<string, string> = {}): string[] {
  return runExe(exe, steps, env);
}

function runAsync(program: string, steps: string, env: Record<string, string>, ms: number): Promise<{ lines: string[]; timedOut: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(program, [], { env: { ...process.env, NATIVE_STEPS: steps, ...env } });
    let out = "", err = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, ms);
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ lines: out.split("\n").slice(0, -1), timedOut, stderr: err });
    });
  });
}
function pickerLines(lines: string[]): string[] {
  return lines.filter((l) => !l.startsWith("load "));
}

// ---------------------------------------------------------------------------
// What the page reads of a file field

const base = run("frame 0 | wait 100");
for (const line of base) if (line.startsWith("load ")) console.log(`     got ${line}`);
const has = (prefix: string): string => {
  const line = base.find((l) => l.startsWith(prefix));
  return line === undefined ? "<none>" : line;
};
same("FileList instance", has("load instanceof"), "load instanceof true");
same("FileList identity", has("load identity"), "load identity true");
same("empty value", has("load empty value"), 'load empty value ""');
same("DataTransfer items.add fills files", has("load dt files"), "load dt files 1 up.txt");
same("files setter shares", has("load shared"), 'load shared true value "C:\\\\fakepath\\\\up.txt"');
same("files = null keeps the list", has("load null keeps"), "load null keeps true");
same("files = [] throws", has("load array setter"), "load array setter TypeError");
same("value = \"\" clears", has("load cleared"), "load cleared 0");
same("type text-file-text", has("load type roundtrip "), 'load type roundtrip ""');
same("type roundtrip keeps the attribute", has("load type roundtrip attr"), 'load type roundtrip attr "bar"');
same("required file field is missing", has("load required empty"), "load required empty true");
same("required file field filled", has("load required filled"), "load required filled true");
same("reset clears", has("load reset"), "load reset 0");
same("multipart carries the file's bytes", has("load multipart "), "load multipart true true");
same("a blob URL resolves through fetch", has("load blob fetch"), "load blob fetch saved bytes");
same("multipart is not empty", has("load multipart bytes"), "load multipart bytes true");
const rect = /^load rect (\d+)x(\d+)$/.exec(has("load rect"));
check("a file field is about Chrome's size", rect !== null && Number(rect[1]) >= 220 && Number(rect[1]) <= 260
  && Number(rect[2]) >= 19 && Number(rect[2]) <= 30, has("load rect"));
same("default button style", has("load button style"), "load button style rgb(239, 239, 239) rgb(0, 0, 0)");
same("styled button", has("load styled button"), "load styled button rgb(0, 128, 0) rgb(255, 255, 255)");

// ---------------------------------------------------------------------------
// A click picks the files the dialog answers with

const one = pickerLines(run("click #one", { NATIVE_PICKER_FILES: alpha }));
same("one file: events", one, [
  "one input 1 alpha.txt@ value=C:\\fakepath\\alpha.txt",
  "one change 1 alpha.txt@ value=C:\\fakepath\\alpha.txt",
]);

const many = pickerLines(run("click #multi", { NATIVE_PICKER_FILES: alpha + "\n" + beta }));
same("several files", many, [
  "multi input 2 alpha.txt@|beta.png@ value=C:\\fakepath\\alpha.txt",
  "multi change 2 alpha.txt@|beta.png@ value=C:\\fakepath\\alpha.txt",
]);

const cancelled = pickerLines(run("click #one", { NATIVE_PICKER_FILES: "" }));
same("a dismissed dialog sends cancel", cancelled, ["one cancel"]);

const disabled = pickerLines(run("click #dis", { NATIVE_PICKER_FILES: alpha }));
same("a disabled field opens nothing", disabled, []);

// A folder is walked: its files in order, the link out of it left out, each path inside the
// folder on the File.
const walked = pickerLines(run("click #dir | wait 400", { NATIVE_PICKER_FILES: folder }));
console.log(`     got ${JSON.stringify(walked)}`);
check("a folder walk picks its files", walked.length === 2, `got ${walked.length}`);
if (walked.length === 2) {
  check("folder walk: input event", walked[0].startsWith("dir input 3 "), walked[0]);
  check("folder walk: relative paths",
    walked[0].indexOf(".dot@folder/.dot") >= 0 && walked[0].indexOf("one.txt@folder/one.txt") >= 0 &&
    walked[0].indexOf("two.md@folder/sub/two.md") >= 0, walked[0]);
  check("folder walk: the folder name is the value", walked[0].indexOf("value=C:\\fakepath\\folder") >= 0, walked[0]);
  check("folder walk: change follows", walked[1].startsWith("dir change 3 "), walked[1]);
}

// A folder that became a symbolic link after it was chosen must be refused, not walked through
// the link: the picker names the folder, and the walk opens that name without following a link.
{
  const outside = join(fixtures, "outside-root");
  mkdirSync(outside);
  writeFileSync(join(outside, "escaped-root.txt"), "outside");
  const linked = join(fixtures, "linked-dir");
  markSymlink(linked, outside);
  const lines = pickerLines(run("click #dir | wait 400", { NATIVE_PICKER_FILES: linked }));
  check("a chosen folder that is a link is refused", !lines.some((line) => line.includes("escaped-root.txt")),
    JSON.stringify(lines));
}

// A directory swapped for a symbolic link while the walk runs must not put the link's target in
// the list. The walk opens each directory by name; a path-based walk can stat the real directory
// and then list the link in the gap.
{
  const outside = join(fixtures, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "escaped.txt"), "outside");
  const race = join(fixtures, "race");
  mkdirSync(join(race, "zzz"), { recursive: true });
  for (let i = 0; i < 200; i++) writeFileSync(join(race, `a${String(i).padStart(3, "0")}.txt`), "x");
  writeFileSync(join(race, "zzz", "inside.txt"), "inside");
  const real = join(race, "zzz.real");
  const link = join(race, "zzz");
  // The toggler moves the real directory aside and plants a link to `outside` in its place,
  // then puts the real one back, as fast as the filesystem allows.
  const toggle = `
    const fs = require("node:fs");
    const [real, link, outside] = process.argv.slice(1);
    for (;;) {
      try {
        fs.renameSync(link, real);
        try { fs.symlinkSync(outside, link, "dir"); } catch {}
      } catch {}
      try {
        fs.unlinkSync(link);
        try { fs.renameSync(real, link); } catch {}
      } catch {}
    }
  `;
  const toggler = spawn(process.execPath, ["-e", toggle, real, link, outside], { stdio: "ignore" });
  let escaped = false;
  try {
    for (let i = 0; i < 25 && !escaped; i++) {
      const lines = pickerLines(run("click #dir | wait 400", { NATIVE_PICKER_FILES: race }));
      escaped = lines.some((line) => line.includes("escaped.txt"));
    }
  } finally {
    toggler.kill("SIGKILL");
  }
  // Put the real directory back so the rest of the suite sees the fixtures it made.
  try {
    if (existsSync(real)) {
      try { unlinkSync(link); } catch {}
      renameSync(real, link);
    }
  } catch {}
  check("a directory swapped for a link during the walk stays inside", !escaped);
}

// A regular entry swapped for a FIFO while the walk runs must not block the walk: the file open
// is non-blocking and the opened descriptor's type is checked before it is reported.
{
  const race = join(fixtures, "fifo-race");
  mkdirSync(race, { recursive: true });
  for (let i = 0; i < 200; i++) writeFileSync(join(race, `a${String(i).padStart(3, "0")}.txt`), "x");
  const fifo = join(race, "fifo-source");
  const made = spawnSync("mkfifo", [fifo]).status === 0;
  if (made) {
    const reg = join(race, "reg-source");
    writeFileSync(reg, "r");
    const target = join(race, "zzz");
    writeFileSync(target, "r");
    const toggle = `
      const fs = require("node:fs");
      const [target, fifo, reg] = process.argv.slice(1);
      let which = false;
      for (;;) {
        try { fs.unlinkSync(target); } catch {}
        try { fs.linkSync(which ? fifo : reg, target); } catch {}
        which = !which;
      }
    `;
    const toggler = spawn(process.execPath, ["-e", toggle, target, fifo, reg], { stdio: "ignore" });
    let hung = false;
    try {
      for (let i = 0; i < 20 && !hung; i++) {
        const r = await runAsync(exe, "click #dir | wait 600", { NATIVE_PICKER_FILES: race }, 3000);
        hung = r.timedOut;
      }
    } finally {
      toggler.kill("SIGKILL");
    }
    check("a FIFO swapped into the walk does not block it", !hung);
  }
}

// ---------------------------------------------------------------------------
// <a download> saves its bytes to the path the Save dialog answers with

const saved = join(fixtures, "saved.txt");
const downloaded = pickerLines(run("click #link | wait 400", { NATIVE_PICKER_FILES: saved }));
check("a blob download opens no dialog of its own", downloaded.length === 0, JSON.stringify(downloaded));
check("a blob download writes its bytes", existsSync(saved) && readFileSync(saved, "utf8") === "saved bytes",
  existsSync(saved) ? JSON.stringify(readFileSync(saved, "utf8")) : "no file");

const sentinel = join(fixtures, "data.txt");
run("click #datalink | wait 400", { NATIVE_PICKER_FILES: sentinel });
check("a data: download decodes", existsSync(sentinel) && readFileSync(sentinel, "utf8") === "from data",
  existsSync(sentinel) ? JSON.stringify(readFileSync(sentinel, "utf8")) : "no file");

const onlySaved = join(fixtures, "download-only.txt");
runExe(onlyExe, "click #d | wait 400", { NATIVE_PICKER_FILES: onlySaved });
check("a download-only page saves instead of navigating",
  existsSync(onlySaved) && readFileSync(onlySaved, "utf8") === "only bytes",
  existsSync(onlySaved) ? JSON.stringify(readFileSync(onlySaved, "utf8")) : "no file");

// A Save dialog comes before the request. Cancelling the dialog makes no request at all, even to
// a server that would stream forever; a response that does arrive is copied a chunk at a time.
{
  let requests = 0;
  const sockets = new Set<any>();
  const server = createServer((req, res) => {
    requests++;
    const headers: Record<string, string> = { "content-type": "application/octet-stream" };
    if (req.url === "/named") headers["content-disposition"] = 'attachment; filename="server-name.bin"';
    res.writeHead(200, headers);
    if (req.url === "/endless") {
      res.write(new Uint8Array(1024));
      // Leave the response open: a downloader that buffers cannot finish this one.
    } else if (req.url === "/named") {
      res.end("named bytes");
    } else {
      res.end("streamed bytes");
    }
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  const streamDir = mkdtempSync(join(tmpdir(), "native-download-stream-"));
  writeFileSync(join(streamDir, "index.html"),
    '<!doctype html><html><body>' +
    `<a id="s" download="streamed.bin" href="http://127.0.0.1:${port}/ok">save</a>` +
    `<a id="e" download="endless.bin" href="http://127.0.0.1:${port}/endless">save endless</a>` +
    `<a id="n" download="" href="http://127.0.0.1:${port}/named">save named</a>` +
    '<script type="module" src="./app.ts"></script></body></html>\n');
  writeFileSync(join(streamDir, "app.ts"), "export {};\n");
  const streamExe = join(streamDir, "app");
  const streamBuild = spawnSync("node", ["compiler/cli.ts", "build", streamDir, "-o", streamExe], { encoding: "utf8" });
  if (streamBuild.status !== 0) throw new Error(`download-stream build failed\n${streamBuild.stderr}`);
  try {
    const cancelled = await runAsync(streamExe, "click #e | wait 300", { NATIVE_PICKER_FILES: "" }, 2500);
    check("a cancelled download reads only headers and exits", requests === 1 && !cancelled.timedOut,
      `requests=${requests} timedOut=${cancelled.timedOut}`);
    const streamed = join(fixtures, "streamed.bin");
    const savedRun = await runAsync(streamExe, "click #s | wait 500", { NATIVE_PICKER_FILES: streamed }, 8000);
    check("a streamed download writes the response", !savedRun.timedOut && existsSync(streamed) &&
      readFileSync(streamed, "utf8") === "streamed bytes",
      savedRun.timedOut ? "timed out" : existsSync(streamed) ? JSON.stringify(readFileSync(streamed, "utf8")) : "no file");
    const namedTarget = join(fixtures, "named.bin");
    const namedRun = await runAsync(streamExe, "click #n | wait 500", { NATIVE_PICKER_FILES: namedTarget }, 8000);
    check("a Content-Disposition response is saved", !namedRun.timedOut && existsSync(namedTarget) &&
      readFileSync(namedTarget, "utf8") === "named bytes",
      namedRun.timedOut ? "timed out" : existsSync(namedTarget) ? JSON.stringify(readFileSync(namedTarget, "utf8")) : "no file");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// The partial file a download writes first has a name another process can guess. A link planted
// at that name must not receive the bytes, and the link itself must not become the saved file.
const victim = join(fixtures, "victim.txt");
writeFileSync(victim, "keep");
const hijacked = join(fixtures, "hijacked.txt");
markSymlink(hijacked + ".native-download", victim);
run("click #link | wait 400", { NATIVE_PICKER_FILES: hijacked });
check("a download doesn't write through a planted temporary link",
  readFileSync(victim, "utf8") === "keep", JSON.stringify(readFileSync(victim, "utf8")));
check("a download saves a regular file over the planted link",
  existsSync(hijacked) && !statSync(hijacked).isSymbolicLink() && readFileSync(hijacked, "utf8") === "saved bytes",
  existsSync(hijacked) ? String(statSync(hijacked).isSymbolicLink()) : "no file");

// A dependency that creates the input gets the installer and picker too.
const depRun = pickerLines(runExe(depExe, "click #make | wait 100 | click #dep-input | wait 400",
  { NATIVE_PICKER_FILES: alpha }));
for (const line of depRun) console.log(`     got ${line}`);
check("a dependency's file input opens the picker", depRun.join("\n").indexOf("dep change 1") >= 0,
  depRun.join("\n"));

// A package whose entry re-exports the factory gets the installer too.
const barrelRun = pickerLines(runExe(barrelExe, "click #make-barrel | wait 100 | click #barrel-input | wait 400",
  { NATIVE_PICKER_FILES: alpha }));
for (const line of barrelRun) console.log(`     got ${line}`);
check("a re-exported file input opens the picker", barrelRun.join("\n").indexOf("barrel change 1") >= 0,
  barrelRun.join("\n"));

// ---------------------------------------------------------------------------
// What the UA draws

const snap = join(dir, "snap.png");
run("frame 0 | wait 100", { NATIVE_SNAPSHOT: snap });
const image = decodePng(snap);
// A snapshot is taken at the display's raster scale; the page is 500 CSS px wide.
const scale = Math.max(1, Math.round(image.w / 500));
function at(x: number, y: number): string {
  const i = ((y * scale) * image.w + (x * scale)) * 4;
  return `${image.rgba[i]},${image.rgba[i + 1]},${image.rgba[i + 2]}`;
}
check("the button's background is the UA button's", at(20, 20) === "239,239,239", at(20, 20));
check("the field behind the name is white", at(235, 20) === "255,255,255", at(235, 20));
check("the styled button takes its rule's background", at(20, 100) === "0,128,0", at(20, 100));
check("the field's border is drawn", at(10, 20) === "118,118,118", at(10, 20));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
