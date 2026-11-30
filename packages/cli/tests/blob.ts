// Blob: parts of strings, buffers and other blobs copied into one run of bytes, its type, and
// text(), arrayBuffer(), bytes(), slice() and stream() as a browser reads it.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=200, height=100"></head>
<body><script src="app.ts"></script></body></html>`;

const SCRIPT = `
function log(s: string): void { console.log(s); }
async function main(): Promise<void> {
  const b = new Blob([
    "hi ",
    new Uint8Array([0x74, 0x68, 0x65, 0x72, 0x65]),
    new Blob(["!"], { type: "inner" }),
  ], { type: "Text/Plain" });
  log("size " + b.size + " type " + b.type);
  log("text " + (await b.text()));
  log("bytes " + (await b.bytes()).join(","));
  log("arraybuffer " + (await b.arrayBuffer()).byteLength);
  const outer = b.slice(3, 8);
  log("slice " + (await outer.text()) + " " + outer.size);
  log("slice type " + new Blob(["x"], { type: "A/B" }).slice(0, 1, "C/D").type);
  log("slice back " + (await b.slice(-6, -1).text()));
  log("slice clamp " + b.slice(-100, 100).size + " " + b.slice(5, 2).size + " " + b.slice(NaN).size);
  const del = new Blob([], { type: "a\u007fb" });
  log("type del " + del.type.length + " " + del.type.charCodeAt(1));
  const high = new Blob([], { type: "h\u00e9llo" });
  log("type high [" + high.type + "]");
  const empty = new Blob();
  log("empty " + empty.size + " [" + empty.type + "]");
  let bad = "none";
  try { new Blob([1 as any]); } catch (e) { bad = (e as Error).name; }
  log("bad part " + bad);
  const reader = b.stream().getReader();
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.length;
  }
  log("stream " + total);
  const response = new Response(b);
  const copy = await response.blob();
  log("response " + copy.size + " " + (await copy.text()));
  // A File is a Blob with a name and a last-modified time, as Chrome's is.
  const file = new File(["hello"], "x.txt", { type: "text/plain" });
  const asBlob: Blob = file;
  log("file " + (file instanceof Blob) + " " + asBlob.size + " " + asBlob.type + " " + file.name +
    " " + (file.lastModified > 0));
  log("file text " + (await file.text()));
  log("file slice " + (await file.slice(0, 2).text()) + " [" + file.slice(1, 3).type + "]");
  const fileReader = file.stream().getReader();
  const chunk = await fileReader.read();
  log("file stream " + chunk.value!.length + " " + new TextDecoder().decode(chunk.value!));
  log("file bytes " + (await file.bytes()).length);
  // The object-URL pair, a FormData entry renamed by append, and a structured clone of a File.
  const objectUrl = URL.createObjectURL(file);
  log("objecturl " + (typeof objectUrl) + " " + objectUrl.startsWith("blob:"));
  URL.revokeObjectURL(objectUrl);
  log("revoked true");
  const form = new FormData();
  form.append("x", file, "y.txt");
  const entry = form.get("x") as File;
  log("formappend " + entry.name + " " + entry.type + " " + entry.size);
  const stamped = new File(["hello"], "a.txt", { type: "text/plain", lastModified: 12345 });
  const renamed = new FormData();
  renamed.append("x", stamped, "y.txt");
  const kept = renamed.get("x") as File;
  log("formlastmod " + kept.name + " " + (kept.lastModified === 12345));
  const cloned = structuredClone(file) as File;
  log("cloned " + cloned.name + " " + cloned.type + " " + cloned.size + " " + (cloned.lastModified === file.lastModified));
  // An object URL read with a Range: a satisfiable range is 206 with Content-Range and the
  // slice; an unsatisfiable, multiple or malformed range fails the fetch, as Chrome's loader
  // fails it.
  const ranged = new Blob(["abcdefghijklmno"], { type: "text/plain" });
  const rangedUrl = URL.createObjectURL(ranged);
  const probeRange = async (range: string): Promise<void> => {
    try {
      const response = await fetch(rangedUrl, { headers: { Range: range } });
      const body = new Uint8Array(await response.arrayBuffer());
      log("range " + range + " " + response.status + " " + String(response.headers.get("content-range"))
        + " " + String(response.headers.get("content-length")) + " " + String(response.headers.get("content-type"))
        + " " + JSON.stringify(new TextDecoder().decode(body)));
    } catch (e) {
      log("range " + range + " rejected " + (e as Error).name + " " + (e as Error).message);
    }
  };
  await probeRange("bytes=0-3");
  await probeRange("bytes=4-");
  await probeRange("bytes=-4");
  await probeRange("bytes=14-999");
  await probeRange("bytes=99-100");
  await probeRange("bytes=0-3,6-9");
  URL.revokeObjectURL(rangedUrl);
  log("done");
}
main();
`;

const EXPECTED = [
  "size 9 type text/plain",
  "text hi there!",
  "bytes 104,105,32,116,104,101,114,101,33",
  "arraybuffer 9",
  "slice there 5",
  "slice type c/d",
  "slice back there",
  "slice clamp 9 0 9",
  "type del 3 127",
  "type high []",
  "empty 0 []",
  "bad part TypeError",
  "stream 9",
  "response 9 hi there!",
  "file true 5 text/plain x.txt true",
  "file text hello",
  "file slice he []",
  "file stream 5 hello",
  "file bytes 5",
  "objecturl string true",
  "revoked true",
  "formappend y.txt text/plain 5",
  "formlastmod y.txt true",
  "cloned x.txt text/plain 5 true",
  "range bytes=0-3 206 bytes 0-3/15 4 text/plain \"abcd\"",
  "range bytes=4- 206 bytes 4-14/15 11 text/plain \"efghijklmno\"",
  "range bytes=-4 206 bytes 11-14/15 4 text/plain \"lmno\"",
  "range bytes=14-999 206 bytes 14-14/15 1 text/plain \"o\"",
  "range bytes=99-100 rejected TypeError Failed to fetch",
  "range bytes=0-3,6-9 rejected TypeError Failed to fetch",
  "done",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-blob-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

// A run with steps and no snapshot ends on its own; the wait lets the script's promise chain
// log every line first.
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "wait 300" };
delete env.NATIVE_SNAPSHOT;
const run = spawnSync(exe, [], { encoding: "utf8", env, timeout: 60000 });
if (run.status !== 0) throw new Error(`run failed\n${run.stderr}`);
const lines = run.stdout.split("\n").slice(0, -1);
check("log lines", lines.length === EXPECTED.length, `got ${lines.length}`);
for (let i = 0; i < Math.min(lines.length, EXPECTED.length); i++) {
  check(EXPECTED[i], lines[i] === EXPECTED[i], `got ${JSON.stringify(lines[i])}`);
}

if (failed > 0) {
  console.error(`\n${failed} checks failed`);
  process.exit(1);
}
console.log("\nall passed");
