// The compositor's Slang source and the headers generated from it: one source declares every
// entry point the stage carries, and the committed MSL, SPIR-V and DXIL headers carry exactly
// those entry points. The check compiles the source and validates the committed bytes when the
// pinned tools are on the machine (SLANGC, SPIRV_OPT, SPIRV_VAL, DXC_PATH, DXV); CI installs them.
//   npm test

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

const root = join(import.meta.dirname, "..", "..", "..");
const compositor = join(root, "packages", "cli", "host", "compositor");
const generated = join(compositor, "generated");
const source = readFileSync(join(compositor, "shaders.slang"), "utf8");

/** The entry points shaders.slang declares, with their stages. */
const declared: { name: string; stage: string }[] = [];
for (const m of source.matchAll(/^\[shader\("(vertex|fragment)"\)\]\s*\n(?:\w+)\s+(\w+)\s*\(/gm)) {
  declared.push({ name: m[2], stage: m[1] });
}
ok("shaders.slang includes the shared layouts", source.includes('#include "gpu_types.h"'));
ok("shaders.slang declares the stage's entry points", declared.length === 10,
   declared.map((d) => `${d.stage} ${d.name}`).join(", "));
for (const stage of ["vertex", "fragment"]) {
  ok(`shaders.slang declares a ${stage} entry point`, declared.some((d) => d.stage === stage));
}

const metal = readFileSync(join(generated, "shaders_gen.metal"), "utf8");
for (const { name } of declared) {
  ok(`shaders_gen.metal defines ${name}`, new RegExp(`\\b${name}\\s*\\(`).test(metal));
}
ok("shaders_gen.metal is Metal source", metal.includes("#include <metal_stdlib>"));

const spv = readFileSync(join(generated, "shaders_spv.h"), "utf8");
const spvLen = /native_shaders_spv_len = (\d+)/.exec(spv);
ok("shaders_spv.h carries a module", spv.includes("native_shaders_spv[]") && spvLen !== null && Number(spvLen[1]) > 0,
   spvLen === null ? "no length" : `${spvLen[1]} bytes`);
ok("shaders_spv.h is a C header", spv.includes("#ifndef NATIVE_SHADERS_SPV_H"));

const dxil = readFileSync(join(generated, "shaders_dxil.h"), "utf8");

// Each header records the same source+layout digest, so a stale one is caught even where it
// cannot be regenerated (the signed DXIL header is only rebuilt on Windows).
const hashes = [metal, spv, dxil].map((text) =>
  /(?:^\/\/ source-hash: |#define NATIVE_SHADERS_SOURCE_HASH ")([0-9a-f]{64})/m.exec(text)?.[1]);
ok("every generated header records a source digest", hashes.every((h) => h !== undefined),
   hashes.map((h) => h ?? "missing").join(", "));
ok("the generated headers share one source digest", hashes[0] !== undefined && hashes.every((h) => h === hashes[0]),
   hashes.map((h) => h ?? "missing").join(", "));

for (const { name, stage } of declared) {
  ok(`shaders_dxil.h carries the signed ${stage} ${name}`,
     dxil.includes(`{ "${name}", "${stage}",`) && dxil.includes(`native_dxil_${name}[]`));
}
const dxilCount = /native_shader_dxil_count =\s*sizeof\(native_shader_dxil\) \/ sizeof\(native_shader_dxil\[0\]\)/.test(dxil);
ok("shaders_dxil.h has a count", dxilCount);

// The migration leaves the hand-maintained Metal source in place until the cutover: this stage
// generates the shared headers without touching it.
ok("shaders.metal is still the active Metal source", existsSync(join(compositor, "shaders.metal")));
ok("shaders.slang does not include shaders.metal", !source.includes("shaders.metal"));

// When the pinned tools are here, compile the source and compare the committed headers. CI does
// this in the shader freshness step; a developer can run it with the same environment variables.
if (process.env.SLANGC !== undefined) {
  const args = ["scripts/compile-shaders.ts", "--check", "--slangc", process.env.SLANGC];
  if (process.env.SPIRV_OPT !== undefined) args.push("--spirv-opt", process.env.SPIRV_OPT);
  if (process.env.SPIRV_VAL !== undefined) args.push("--spirv-val", process.env.SPIRV_VAL);
  if (process.env.DXC_PATH !== undefined) args.push("--dxc-path", process.env.DXC_PATH);
  if (process.env.DXV !== undefined) args.push("--dxv", process.env.DXV);
  const check = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
  ok("the committed shader headers are current", check.status === 0, check.stderr.trim().slice(-500) || check.stdout.trim().slice(-500));
} else {
  ok("skipped the shader compile check: SLANGC is not set", true);
}

if (failed > 0) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
