// The app's data directory is keyed by its bundle identifier even when the network installer is
// loaded before the page mounts (a program with dynamic global access links net-all.ts first):
// the store opens at the mount, once the bundle's path — and so app.json's id — is known. Two
// apps with different identifiers in one data directory never share localStorage.
//   npm test

import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html><html><head><title>Identity</title></head><body><script src="app.ts"></script></body></html>`;
const SCRIPT = `
const PHASE = process.env["PHASE"] ?? "1";
// A computed access through an alias of window links every network API before the mount, which
// is the case where the storage identity used to be resolved too early.
const root = window;
const grabbed = (root as any)["localSto" + "rage"];
void grabbed;
if (PHASE === "1") localStorage.setItem("phase", PHASE);
console.log("read " + localStorage.getItem("phase"));
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-storage-identity-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr.slice(-1200)}`);

const resources = join(dir, "app.resources");
const other = join(dir, "other");
cpSync(exe, other);
mkdirSync(join(dir, "other.resources"));
cpSync(resources, join(dir, "other.resources"), { recursive: true });
const idA = String(JSON.parse(readFileSync(join(resources, ".native", "app.json"), "utf8")).id);
const idB = "dev.native-sdk.tests.other-identity";
const facts = JSON.parse(readFileSync(join(dir, "other.resources", ".native", "app.json"), "utf8"));
facts.id = idB;
writeFileSync(join(dir, "other.resources", ".native", "app.json"), JSON.stringify(facts));

async function run(path: string, phase: string, dataHome: string): Promise<string[]> {
  let stdout = "";
  const child = spawn(path, [], { env: { ...process.env, NATIVE_STEPS: "wait 600", PHASE: phase, XDG_DATA_HOME: dataHome, HOME: dataHome, NATIVE_COOKIES: "" } });
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
  const status = await new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  if (status !== 0) throw new Error(`${path} failed (exit ${status})`);
  return stdout.split("\n").filter((line) => line !== "");
}

const home = mkdtempSync(join(tmpdir(), "native-storage-home-"));
check("app A writes its own store", (await run(exe, "1", home))[0] === "read 1");
check("app A reads it back", (await run(exe, "2", home))[0] === "read 1");
check("app B, another identifier, sees nothing", (await run(other, "2", home))[0] === "read null");
check("app B writes its own", (await run(other, "1", home))[0] === "read 1");

const dirs = readdirSync(join(home, "native"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
check("each identifier has its own directory", dirs.length === 2 && dirs.every((name) => statSync(join(home, "native", name, "localStorage.json")).isFile()), dirs.join(","));
check("no fallback directory is shared", !dirs.includes("app") && !dirs.includes("dev.native-sdk.dev-app"), dirs.join(","));
check("the directories are named from the identifiers",
  dirs.some((name) => name.startsWith("dev-native-sdk-identity")) && dirs.some((name) => name.startsWith("dev-native-sdk-tests-other-identity")), dirs.join(","));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
