// The platform branch this packet adds: a host with no WebGL 2 backend must answer a "webgl2"
// getContext with null (after the creation-error event), never a context whose new entry points
// would silently do nothing. No Windows runner is needed: the Windows host is refused at its
// platform entry, and its manifest symbols are all still defined so the FFI table links.
//   node tests/suite.ts webgl2-platform

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string): string => readFileSync(join(root, file), "utf8");

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const ffi = JSON.parse(read("host/ffi.json")) as {
  functions: { name: string; symbol: string; params: unknown[]; returns: string }[];
};
const supported = ffi.functions.find((f) => f.name === "hostGlSupported");
check("the manifest carries hostGlSupported",
  supported !== undefined && supported.symbol === "host_gl_supported" &&
  supported.params.length === 0 && supported.returns === "i32");

const hostTs = read("runtime/host.ts");
check("host.ts declares hostGlSupported", /export declare function hostGlSupported\(\): number;/.test(hostTs));

const webglTs = read("runtime/webgl.ts");
const creation = /export function createWebGL2Context\([\s\S]*?\n\}/.exec(webglTs)?.[0] ?? "";
const gateAt = creation.indexOf("hostGlSupported() <= 0");
const attachAt = creation.indexOf("hostGlAttach(");
check("createWebGL2Context asks the host before it makes a context",
  gateAt >= 0 && attachAt >= 0 && gateAt < attachAt, `gate ${gateAt}, attach ${attachAt}`);
check("a refused platform answers null and fires webglcontextcreationerror",
  /reportContextCreationFailure\(canvas, "WebGL 2 is not supported on this platform"\)/.test(creation) &&
  /return null;/.test(creation.slice(gateAt)));

// Each host states the platform's answer at one entry point.
const platforms: [string, number][] = [["host/linux.c", 1], ["host/macos.m", 1], ["host/windows.cpp", 0]];
for (const [file, answer] of platforms) {
  const source = read(file);
  const found = new RegExp(`int32_t host_gl_supported\\(void\\) \\{ return ${answer}; \\}`).test(source);
  check(`${file} answers ${answer === 1 ? "supported" : "refused"}`, found);
}

// The Windows host still defines every GL symbol the manifest names — the stubs stay linkable —
// even though no Windows context can reach them.
const windows = read("host/windows.cpp");
const missing = ffi.functions
  .filter((f) => f.symbol.startsWith("host_gl_"))
  .map((f) => f.symbol)
  .filter((symbol) => !new RegExp(`\\b${symbol}\\s*\\(`).test(windows));
check("every manifest GL symbol is defined in host/windows.cpp", missing.length === 0, missing.join(", "));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
