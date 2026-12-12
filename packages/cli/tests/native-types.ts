// The editor's types for a Native SDK app: `@native-sdk/cli/types` loads Node's module
// declarations beside the browser's DOM library, and a page keeps the web's globals —
// setTimeout() returns number, fetch/Response/FormData are the browser's — while node:* imports
// type-check, including a returned Buffer passed to a Web API and process.platform. The manifest
// preset (`@native-sdk/cli/tsconfig.json`) sets that up, and the File System Access names Chrome
// ships that lib.dom.d.ts lacks are declared. An app with no @types/node installed still gets a
// clean type-check when it uses no node:* import.
//   npm test

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const tsc = require.resolve("typescript/bin/tsc");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** A temp app whose node_modules holds a copy of this package's manifest and types, and the
 *  repository's installed @types/node (or no @types/node at all). */
function fixture(name: string, nodeTypes: "none" | "root" | "nested"): string {
  const app = mkdtempSync(join(tmpdir(), `native-types-${name}-`));
  const cli = join(app, "node_modules", "@native-sdk", "cli");
  mkdirSync(join(cli, "types"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(cli, "package.json"));
  cpSync(join(ROOT, "tsconfig.app.json"), join(cli, "tsconfig.app.json"));
  cpSync(join(ROOT, "types"), join(cli, "types"), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(cli, "package.json"), "utf8"));
  // The manifest's exports must be what the installed package has: a stale copy would make this
  // test pass against a preset no user receives.
  check(`${name}: the manifest exports ./types and ./tsconfig.json`,
    manifest.exports?.["./types"] !== undefined && manifest.exports?.["./tsconfig.json"] !== undefined);
  // The preset's condition set has to be the one build and dev resolve with, or the editor picks
  // a different entry from a package than the program runs.
  const preset = JSON.parse(readFileSync(join(cli, "tsconfig.app.json"), "utf8"));
  const conditions: string[] = preset.compilerOptions?.customConditions ?? [];
  check(`${name}: the preset accepts the browser condition`, conditions.includes("browser") && conditions.includes("native"), JSON.stringify(conditions));
  // An app's package.json makes its .ts files ES modules, as a Native SDK app's does.
  writeFileSync(join(app, "package.json"), JSON.stringify({ type: "module", private: true }));
  if (nodeTypes === "root") {
    // Hoisted beside the app, as npm and pnpm's public hoist put it.
    mkdirSync(join(app, "node_modules", "@types"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules", "@types", "node"), join(app, "node_modules", "@types", "node"), "dir");
  } else if (nodeTypes === "nested") {
    // Installed beneath the CLI itself, where only a path from the CLI's own package reaches it.
    mkdirSync(join(cli, "node_modules", "@types"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules", "@types", "node"), join(cli, "node_modules", "@types", "node"), "dir");
  }
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify({ extends: "@native-sdk/cli/tsconfig.json", files: ["app.ts"] }, null, 2));
  return app;
}

function tscRun(app: string, file = "app.ts"): { status: number | null; out: string } {
  const config = JSON.parse(readFileSync(join(app, "tsconfig.json"), "utf8"));
  config.files = [file];
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify(config, null, 2));
  const r = spawnSync(process.execPath, [tsc, "-p", app], { encoding: "utf8", cwd: app });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

// --- An app with @types/node: the design's checks, and Chrome's picker names.
const withNode = fixture("node", "root");
const APP = `
import { readFile, writeFile, stat, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function work(): Promise<string> {
  const p = join(tmpdir(), "native-types.txt");
  await writeFile(p, "hi");
  const bytes = await readFile(p);
  const size: number = (await stat(p)).size;
  await rm(p);
  const blob = new Blob([bytes]);
  const response = await fetch("/api", { method: "PUT", body: bytes });
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  execFile("ls", [], (error, stdout) => console.log(error, stdout));
  return [blob.size, response.status, digest.length, size].join(" ");
}
// A page's timers are the browser's: the runtime returns a number, as Chrome does.
const timer: number = setTimeout(() => {}, 10);
const interval: number = setInterval(() => {}, 10);
clearTimeout(timer);
clearInterval(interval);
const platform: string = process.platform;
const env: string | undefined = process.env["HOME"];
const title: string = document.title;
const headers: Headers = new Headers({ "x-test": "1" });
const form: FormData = new FormData();
async function responseBody(): Promise<ReadableStream<Uint8Array> | null> { return (await fetch("/x")).body; }

async function pick(): Promise<void> {
  const [handle] = await showOpenFilePicker({ multiple: false, types: [{ accept: { "image/*": [".png"] } }], startIn: "documents" });
  const permission: PermissionState = await handle.requestPermission({ mode: "readwrite" });
  const file: File = await handle.getFile();
  const writable: FileSystemWritableFileStream = await handle.createWritable();
  const directory = await window.showDirectoryPicker({ mode: "read" });
  const save = await showSaveFilePicker({ suggestedName: "a.txt" });
  const input = document.createElement("input");
  input.webkitdirectory = true;
  input.showPicker();
  const dropped = await dropHandle({ getAsFileSystemHandle: async () => null } as unknown as DataTransferItem);
  console.log(permission, file, writable, directory, save, input, dropped);
}
async function dropHandle(item: DataTransferItem): Promise<FileSystemHandle | null> {
  return item.getAsFileSystemHandle();
}
console.log(work, platform, env, title, headers, form, responseBody, pick);
`;
writeFileSync(join(withNode, "app.ts"), APP);
const ok = tscRun(withNode);
check("an app with @types/node type-checks", ok.status === 0, ok.out.slice(-1200));

// The types are not `any`: a Buffer passed where a number is wanted is still an error.
writeFileSync(join(withNode, "bad.ts"), `
import { readFile } from "node:fs/promises";
async function bad() { const count: number = await readFile("x"); return count; }
console.log(bad);
`);
const bad = tscRun(withNode, "bad.ts");
check("a Buffer is not silently a number", bad.status !== 0 && bad.out.includes("NonSharedBuffer"), bad.out.slice(-600));

// --- An app with no @types/node and no node:* import: the page's DOM types still work, and the
// missing reference paths make no noise (skipLibCheck is part of the preset).
const withoutNode = fixture("plain", "none");
writeFileSync(join(withoutNode, "app.ts"), `
const timer: number = setTimeout(() => {}, 10);
const response: Response = new Response("hi", { status: 201 });
const title: string = document.title;
console.log(timer, response, title);
`);
const plain = tscRun(withoutNode);
check("an app without @types/node type-checks", plain.status === 0, plain.out.slice(-800));

// --- @types/node installed under the CLI rather than hoisted: the same types resolve.
const nested = fixture("nested", "nested");
writeFileSync(join(nested, "app.ts"), `
import { readFile } from "node:fs/promises";
async function read() { const bytes = await readFile("x"); return new Blob([bytes]); }
const timer: number = setTimeout(() => {}, 10);
const platform: string = process.platform;
console.log(read, timer, platform);
`);
const nestedRun = tscRun(nested);
check("an app whose @types/node sits under the CLI type-checks", nestedRun.status === 0, nestedRun.out.slice(-1000));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
