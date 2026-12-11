// Compiles the compositor's one Slang source into the three headers the hosts compile in:
//   compositor/generated/shaders_gen.metal  Metal 3.0 MSL (one library, every entry point)
//   compositor/generated/shaders_spv.h      Vulkan 1.1 SPIR-V (one multi-entry module)
//   compositor/generated/shaders_dxil.h     SM 6.0 DXIL (one blob per entry point)
//
// The generated files are committed: end users running `native build` or `native dev` never need
// Slang, DXC, or a shader compiler, and the app binaries carry only the bytes below. CI reruns
// this script and fails when the committed headers are stale.
//
// Usage:
//   node scripts/compile-shaders.ts                rewrite the generated headers
//   node scripts/compile-shaders.ts --check        compile and compare, writing nothing
//   node scripts/compile-shaders.ts --slangc PATH --dxc-path PATH
//
// Environment: SLANGC, DXC_PATH, SPIRV_OPT, SPIRV_VAL (or the tools on PATH). The Slang version
// is pinned by the design: slangc 2026.23.1.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const COMPOSITOR = join(ROOT, "packages", "cli", "host", "compositor");
const GENERATED = join(COMPOSITOR, "generated");
const SOURCE = "shaders.slang";
const SLANG_VERSION = "2026.23.1";

/** Every entry point the generated headers carry, in pipeline order. This stage carries the
 *  compositor's textured quad, the GPU rasterizer's solid quads and its images; the remaining
 *  pipelines join the source and this list together, so the two never drift. */
const ENTRIES = [
  { name: "quad_vertex", stage: "vertex" },
  { name: "quad_fragment", stage: "fragment" },
  { name: "ui_quad_vertex", stage: "vertex" },
  { name: "ui_quad_fragment", stage: "fragment" },
  { name: "ui_image_vertex", stage: "vertex" },
  { name: "ui_image_fragment", stage: "fragment" },
  { name: "ui_poly_vertex", stage: "vertex" },
  { name: "ui_poly_fragment", stage: "fragment" },
  { name: "ui_shadow_vertex", stage: "vertex" },
  { name: "ui_shadow_fragment", stage: "fragment" },
];

/** One scalar member per struct, only to keep its StructuredBuffer alive in the layout witness;
 *  the type's full layout (every member's Offset) is emitted with it. */
const SCALAR = {
  GpuTransform: "scale", GpuClip: "curve0_mode", GpuQuad: "flags", GpuShadow: "sigma",
  GpuGlyph: "flags", GpuImage: "flags", GpuGradient: "alpha", GpuGradientStop: "pos",
  GpuPathVertex: "color_rgba8", GpuPoly: "count", GpuBatch: "kind",
};

/** The structs the shared Slang source reads, with their C members in declaration order. The
 *  offset check compares the SPIR-V's `OpMemberDecorate Offset` values with what the C compiler
 *  says these fields are, so a layout change on one side cannot ship silently. */
/** The structs shaders.slang binds as StructuredBuffer<T>, whose C sizeof is their array stride.
 *  Every other shared struct is read through ByteAddressBuffer with host-computed offsets. */
const STRUCTURED_BUFFERS = new Set(["GpuTransform", "GpuClip"]);

const LAYOUT = {
  GpuTransform: ["m", "t", "inv", "inv_t", "scale", "flags", "_pad"],
  GpuClip: ["rect", "curve0_box", "curve0_r0", "curve0_r1", "curve1_box", "curve1_r0",
            "curve1_r1", "curve0_mode", "curve1_mode", "_pad"],
  GpuQuad: ["box", "radii0", "radii1", "fill_color", "border_color", "border_w",
            "xform_id", "clip_id", "flags", "_pad"],
  GpuShadow: ["cast_box", "cast_r0", "cast_r1", "clip_box", "clip_r0", "clip_r1",
              "color", "sigma", "xform_id", "clip_id", "flags"],
  GpuGlyph: ["pos_size", "uv_rect", "color_rgba8", "xform_id", "clip_id", "flags"],
  GpuImage: ["dst_box", "src_uv", "uv_clamp", "tint", "texture_id", "xform_id", "clip_id", "flags"],
  GpuGradient: ["box", "geom", "stop_offset", "stop_count", "kind", "alpha", "xform_id",
                "clip_id", "_pad"],
  GpuGradientStop: ["color", "pos", "_pad"],
  GpuPathVertex: ["pos", "color_rgba8", "xform_id", "clip_id", "_pad"],
  GpuPoly: ["pos", "color", "count", "xform_id", "clip_id", "flags"],
  GpuBatch: ["kind", "texture_id", "stencil_ref", "blend_mode", "byte_offset", "count", "bbox"],
};

function option(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function tool(flag: string, env: string[], fallback: string): string {
  return option(flag) ?? env.map((name) => process.env[name]).find((v) => v !== undefined) ?? fallback;
}

/** Runs a command from the compositor directory, so Slang's #line directives name shaders.slang
 *  rather than an absolute path and two machines generate the same MSL. */
function run(cmd: string, args: string[], cwd = COMPOSITOR): { status: number; out: string; err: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (r.error !== undefined) return { status: -1, out: "", err: r.error.message };
  return { status: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function must(cmd: string, args: string[], what: string, cwd = COMPOSITOR): string {
  const r = run(cmd, args, cwd);
  // Slang and DXC write diagnostics to stderr; a warning is a failure for this source.
  if (r.status !== 0 || /warning\[|warning:/.test(r.err)) {
    throw new Error(`${what} failed (exit ${r.status}):\n${r.err || r.out}`.trim());
  }
  return r.out;
}

function bytesLiteral(bytes: Buffer, indent = "  "): string {
  const lines: string[] = [];
  for (let at = 0; at < bytes.length; at += 16) {
    lines.push(indent + Array.from(bytes.subarray(at, at + 16), (b) => "0x" + b.toString(16).padStart(2, "0")).join(", ") + ",");
  }
  return lines.join("\n");
}

function header(guard: string, comment: string, body: string, hash: string): string {
  return `// Generated by scripts/compile-shaders.ts from compositor/${SOURCE}. Do not edit.\n` +
    `// ${comment}\n` +
    `#ifndef ${guard}\n#define ${guard}\n\n` +
    `// The source and shared-layout digest this header was generated from. ` +
    `compile-shaders.ts --check\n// fails when it does not match the working tree.\n` +
    `#define NATIVE_SHADERS_SOURCE_HASH "${hash}"\n\n${body}\n#endif\n`;
}

/** The digest every generated header records: the source, the shared layouts, and the entry and
 *  layout tables this script compiles with. A shader or gpu_types.h edit that was not regenerated
 *  is caught on any host, including one that cannot sign DXIL. */
function sourceHash(): string {
  return createHash("sha256")
    .update(readFileSync(join(COMPOSITOR, SOURCE)))
    .update("\0")
    .update(readFileSync(join(COMPOSITOR, "gpu_types.h")))
    .update("\0")
    .update(JSON.stringify(ENTRIES))
    .update(JSON.stringify(LAYOUT))
    .update(JSON.stringify([...STRUCTURED_BUFFERS].sort()))
    .update(JSON.stringify(SCALAR))
    .update(SLANG_VERSION)
    .digest("hex");
}

function spvHeader(bytes: Buffer, hash: string): string {
  return header("NATIVE_SHADERS_SPV_H",
    "One multi-entry Vulkan 1.1 SPIR-V module (SPIR-V 1.3, OpCapability Shader + DrawParameters).",
    `#include <stddef.h>\n\n` +
    `static const unsigned char native_shaders_spv[] = {\n${bytesLiteral(bytes)}\n};\n` +
    `static const size_t native_shaders_spv_len = ${bytes.length};\n`, hash);
}

function dxilHeader(blobs: { name: string; stage: string; bytes: Buffer }[], hash: string): string {
  const arrays = blobs.map(({ name, bytes }) =>
    `static const unsigned char native_dxil_${name}[] = {\n${bytesLiteral(bytes)}\n  };\n` +
    `static const size_t native_dxil_${name}_len = ${bytes.length};\n`).join("\n");
  const table = blobs.map(({ name, stage }) =>
    `  { "${name}", "${stage}", native_dxil_${name}, native_dxil_${name}_len },`).join("\n");
  return header("NATIVE_SHADERS_DXIL_H",
    "SM 6.0 DXIL, one blob per entry point, signed by Microsoft's dxil.dll when generated on Windows.",
    `#include <stddef.h>\n\n` +
    `typedef struct {\n  const char *name;\n  const char *stage;\n  const unsigned char *bytes;\n  size_t len;\n} NativeShaderDxilEntry;\n\n` +
    `${arrays}\n` +
    `static const NativeShaderDxilEntry native_shader_dxil[] = {\n${table}\n};\n` +
    `static const size_t native_shader_dxil_count =\n    sizeof(native_shader_dxil) / sizeof(native_shader_dxil[0]);\n`, hash);
}

function slangVersion(slangc: string): string {
  const r = run(slangc, ["-v"]);
  if (r.status !== 0) throw new Error(`cannot run ${slangc}: ${r.err.trim() || r.out.trim()}`);
  return r.out.trim() || r.err.trim();
}

function metal(slangc: string, out: string): void {
  must(slangc, ["-target", "metal", ...ENTRIES.flatMap((e) => ["-entry", e.name]), "-o", out, SOURCE],
    "the Metal compile");
}

function spirv(slangc: string, opt: string, out: string): void {
  const raw = out + ".raw";
  must(slangc, ["-target", "spirv", "-profile", "spirv_1_3", "-emit-spirv-directly", "-fvk-invert-y",
    "-O3", "-g0", ...ENTRIES.flatMap((e) => ["-entry", e.name]), "-o", raw, SOURCE],
    "the SPIR-V compile");
  must(opt, ["-Os", "--strip-debug", raw, "-o", out], "spirv-opt");
  rmSync(raw, { force: true });
}

function dxilBlobs(slangc: string, dxcPath: string | undefined, dir: string): { name: string; stage: string; bytes: Buffer }[] {
  return ENTRIES.map(({ name, stage }) => {
    const out = join(dir, name + ".dxil");
    const args = ["-target", "dxil", "-profile", "sm_6_0", "-g0", "-entry", name];
    if (dxcPath !== undefined) args.push("-dxc-path", dxcPath);
    args.push("-o", out, SOURCE);
    must(slangc, args, `the DXIL compile of ${name}`);
    return { name, stage, bytes: readFileSync(out) };
  });
}

function findDxcPath(): string | undefined {
  const named = option("--dxc-path") ?? process.env.DXC_PATH;
  if (named !== undefined) return named;
  if (process.platform !== "win32") return undefined;
  const kits = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  if (!existsSync(kits)) return undefined;
  // The newest installed SDK's x64 directory is the one with the signed dxcompiler.dll/dxil.dll.
  const versions = readdirSync(kits).filter((v) => /^\d+\.\d+\.\d+\.\d+$/.test(v)).sort().reverse();
  for (const version of versions) {
    const dir = join(kits, version, "x64");
    if (existsSync(join(dir, "dxcompiler.dll")) && existsSync(join(dir, "dxil.dll"))) return dir;
  }
  return undefined;
}

/** Parses the layout witness's SPIR-V: struct member offsets and the runtime array strides. The
 *  witness declares a StructuredBuffer of every shared struct and reads every field, so Slang
 *  emits each struct's std430 layout. */
function spirvLayout(spv: Buffer): { offsets: Map<string, number[]>; strides: Map<string, number> } {
  const u32 = (at: number): number => spv.readUInt32LE(at);
  const offsets = new Map<string, number[]>();
  const names = new Map<number, string>();
  const arrays = new Map<number, { stride: number; element: number }>();
  const decorStrides = new Map<number, number>();
  // The instruction stream starts after the five-word header; the bound at word 3 is an id
  // bound, not the instruction count, so the module's length ends the walk.
  let at = 20;
  while (at + 4 <= spv.length) {
    const word = u32(at);
    const op = word & 0xffff;
    const len = word >>> 16;
    if (len === 0) break;
    if (op === 5) { // OpName target "name"
      const target = u32(at + 4);
      const bytes = spv.subarray(at + 8, at + len * 4);
      const end = bytes.indexOf(0);
      names.set(target, bytes.subarray(0, end < 0 ? bytes.length : end).toString("utf8"));
    } else if (op === 72) { // OpMemberDecorate target member decoration value
      const target = u32(at + 4);
      const member = u32(at + 8);
      const decoration = u32(at + 12);
      if (decoration === 35) { // Offset
        const list = offsets.get(target) ?? [];
        list[member] = u32(at + 16);
        offsets.set(target, list);
      }
    } else if (op === 29) { // OpTypeRuntimeArray element
      arrays.set(u32(at + 4), { stride: 0, element: u32(at + 8) });
    } else if (op === 71) { // OpDecorate target ArrayStride
      const target = u32(at + 4);
      if (u32(at + 8) === 6) decorStrides.set(target, u32(at + 12));
    }
    at += len * 4;
  }
  const result = new Map<string, number[]>();
  for (const [id, list] of offsets) {
    const name = names.get(id);
    if (name === undefined) continue;
    // Slang names the std430 struct `<Struct>_s_std430` from gpu_types.h's monitor.
    const match = /^(Gpu\w+)_s_std430$/.exec(name);
    if (match !== null) result.set(match[1], list);
  }
  const resultStrides = new Map<string, number>();
  for (const [id, array] of arrays) {
    const name = names.get(array.element);
    if (name === undefined) continue;
    const match = /^(Gpu\w+)_s_std430$/.exec(name);
    const stride = decorStrides.get(id);
    if (match !== null && stride !== undefined) resultStrides.set(match[1], stride);
  }
  return { offsets: result, strides: resultStrides };
}

/** Runs a C probe that prints every shared struct's size and member offsets, then compares the
 *  witness's SPIR-V with it. The C compiler is the authority for the host side; gpu_types.h's own
 *  static asserts keep the C layout honest. */
function checkOffsets(slangc: string, spv: Buffer, dir: string): void {
  const probe = join(dir, "shader-layout.c");
  const members: string[] = [];
  for (const [name, fields] of Object.entries(LAYOUT)) {
    members.push(`  printf("%s %zu\\n", "${name}", sizeof(struct ${name}));`);
    fields.forEach((field, index) =>
      members.push(`  printf("%s.${index} %zu\\n", "${name}", offsetof(struct ${name}, ${field}));`));
  }
  writeFileSync(probe, `#include <stdio.h>\n#include <stddef.h>\n#include "gpu_types.h"\n\n` +
    `int main(void) {\n${members.join("\n")}\n  return 0;\n}\n`);
  const bin = join(dir, "shader-layout");
  const c = run("cc", ["-I", COMPOSITOR, probe, "-o", bin], dir);
  if (c.status !== 0) throw new Error(`the C layout probe did not compile: ${c.err.trim()}`);
  const printed = run(bin, [], dir);
  if (printed.status !== 0) throw new Error(`the C layout probe failed: ${printed.err.trim()}`);
  const sizes = new Map<string, number>();
  const expected = new Map<string, number[]>();
  for (const line of printed.out.trim().split("\n")) {
    const [key, value] = line.split(" ");
    if (!key.includes(".")) { sizes.set(key, Number(value)); continue; }
    const [name, member] = key.split(".");
    const list = expected.get(name) ?? [];
    list[Number(member)] = Number(value);
    expected.set(name, list);
  }
  const parsed = spirvLayout(spv);
  const problems: string[] = [];
  for (const [name, fields] of Object.entries(LAYOUT)) {
    const got = parsed.offsets.get(name);
    if (got === undefined) { problems.push(`${name}: no std430 layout in the SPIR-V witness`); continue; }
    const want = expected.get(name) ?? [];
    if (got.length !== fields.length) problems.push(`${name}: ${got.length} offsets for ${fields.length} members`);
    for (let i = 0; i < fields.length; i++) {
      if (got[i] !== want[i]) problems.push(`${name}.${fields[i]}: SPIR-V ${got[i]} != C ${want[i]}`);
    }
    // Only the structs the shaders declare as StructuredBuffer<T> need their C sizeof as the
    // array stride: GpuTransform and GpuClip. The others are read through ByteAddressBuffer with
    // host-computed byte offsets, so their member offsets are what must match, not a tail pad.
    if (STRUCTURED_BUFFERS.has(name)) {
      const stride = parsed.strides.get(name);
      if (stride !== sizes.get(name)) problems.push(`${name}: stride ${stride} != sizeof ${sizes.get(name)}`);
    }
  }
  if (problems.length > 0) throw new Error(`std430 offsets do not match gpu_types.h:\n  ${problems.join("\n  ")}`);
}

function layoutWitness(slangc: string, dir: string): Buffer {
  const bindings: string[] = [];
  const reads: string[] = [];
  let binding = 0;
  for (const name of Object.keys(LAYOUT)) {
    bindings.push(`[[vk::binding(${binding++}, 0)]] StructuredBuffer<${name}> in_${name};`);
    reads.push(`  sum += (float)(uint)in_${name}[0].${SCALAR[name]};`);
  }
  writeFileSync(join(dir, "layout.slang"),
    `#include "gpu_types.h"\n\n${bindings.join("\n")}\n\n` +
    `[[vk::binding(${binding}, 0)]] RWStructuredBuffer<float> out_sum;\n\n` +
    `[shader("compute")]\n[numthreads(1, 1, 1)]\nvoid layout_witness(uint3 tid : SV_DispatchThreadID) {\n` +
    `  float sum = 0.0f;\n${reads.join("\n")}\n  out_sum[0] = sum;\n}\n`);
  const out = join(dir, "layout.spv");
  must(slangc, ["-I", COMPOSITOR, "-target", "spirv", "-profile", "spirv_1_3", "-emit-spirv-directly",
    "-O0", "-entry", "layout_witness", "-o", out, "layout.slang"], "the layout witness compile", dir);
  return readFileSync(out);
}

function decodeDxilHeader(headerText: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const re = /static const unsigned char native_dxil_(\w+)\[\] = \{\n([\s\S]*?)\n\s*\};/g;
  for (const m of headerText.matchAll(re)) {
    const values = m[2].split(",").map((v) => v.trim()).filter(Boolean).map((v) => Number(v));
    out.set(m[1], Buffer.from(values));
  }
  return out;
}

function main(): void {
  const check = process.argv.includes("--check");
  const slangc = tool("--slangc", ["SLANGC"], "slangc");
  const version = slangVersion(slangc);
  if (!version.includes(SLANG_VERSION)) {
    throw new Error(`slangc is ${version}, but the compositor's shaders are pinned to ${SLANG_VERSION}`);
  }
  const opt = tool("--spirv-opt", ["SPIRV_OPT"], "spirv-opt");
  const val = tool("--spirv-val", ["SPIRV_VAL"], "spirv-val");
  const dir = mkdtempSync(join(tmpdir(), "native-shaders-"));
  try {
    // The Windows shader job only signs DXIL; the MSL/SPIR-V half is checked on Linux.
    if (process.argv.includes("--dxil-only")) {
      if (process.platform !== "win32") throw new Error("--dxil-only generates signed DXIL and runs on Windows");
      const blobs = dxilBlobs(slangc, findDxcPath(), dir);
      const hash = sourceHash();
      const path = join(GENERATED, "shaders_dxil.h");
      const text = dxilHeader(blobs, hash);
      if (check) {
        const onDisk = existsSync(path) ? readFileSync(path, "utf8") : "";
        const recorded = /#define NATIVE_SHADERS_SOURCE_HASH "([0-9a-f]{64})"/.exec(onDisk);
        if (recorded === null || recorded[1] !== hash) {
          throw new Error("shaders_dxil.h was generated from a different source or shared layout; " +
            "run `node scripts/compile-shaders.ts --dxil-only` on Windows");
        }
        if (onDisk !== text) throw new Error("shaders_dxil.h is stale; run `node scripts/compile-shaders.ts --dxil-only` on Windows");
        console.log(`DXIL ok: ${blobs.length} signed entry points compare with shaders_dxil.h`);
      } else {
        writeFileSync(path, text);
        console.log("wrote packages/cli/host/compositor/generated/shaders_dxil.h");
      }
      return;
    }
    const metalOut = join(dir, "shaders_gen.metal");
    const spvOut = join(dir, "shaders.spv");
    metal(slangc, metalOut);
    spirv(slangc, opt, spvOut);
    const v = run(val, ["--target-env", "vulkan1.1", spvOut]);
    if (v.status !== 0) throw new Error(`spirv-val rejected the module:\n${v.err || v.out}`);
    checkOffsets(slangc, layoutWitness(slangc, dir), dir);

    const dxcPath = findDxcPath();
    // Signed DXIL comes from Windows' dxcompiler.dll + dxil.dll: Linux's libdxil writes a
    // non-retail hash retail D3D12 rejects without Developer Mode. So the header is generated and
    // byte-compared on Windows; elsewhere, with a Linux DXC present, the source is compiled and
    // validated with dxv as a structure check but the signed header is left as committed.
    const generateDxil = process.platform === "win32";
    let dxil: { name: string; stage: string; bytes: Buffer }[] | undefined;
    if (generateDxil) {
      dxil = dxilBlobs(slangc, dxcPath, dir);
    } else if (dxcPath !== undefined) {
      const dxv = tool("--dxv", ["DXV"], "dxv");
      for (const blob of dxilBlobs(slangc, dxcPath, dir)) {
        const path = join(dir, blob.name + ".struct.dxil");
        writeFileSync(path, blob.bytes);
        const r = run(dxv, [path], dir);
        if (r.status !== 0) throw new Error(`dxv rejected ${blob.name}: ${r.err || r.out}`);
      }
    }

    const hash = sourceHash();
    const metalBanner = "// Generated by scripts/compile-shaders.ts from compositor/shaders.slang. Do not edit.\n" +
      `// source-hash: ${hash}\n`;
    const files: { path: string; text: string }[] = [
      { path: join(GENERATED, "shaders_gen.metal"), text: metalBanner + readFileSync(metalOut, "utf8") },
      { path: join(GENERATED, "shaders_spv.h"), text: spvHeader(readFileSync(spvOut), hash) },
    ];
    if (dxil !== undefined) {
      files.push({ path: join(GENERATED, "shaders_dxil.h"), text: dxilHeader(dxil, hash) });
    }

    if (check) {
      // Every header records the source+layout digest it was generated from. Checking that first
      // catches a stale header even on a host that cannot regenerate it (the signed DXIL header
      // is only rebuilt on Windows).
      const recorded = (text: string): string | null => {
        const m = /^\/\/ source-hash: ([0-9a-f]{64})$/m.exec(text) ??
          /#define NATIVE_SHADERS_SOURCE_HASH "([0-9a-f]{64})"/.exec(text);
        return m === null ? null : m[1];
      };
      for (const name of ["shaders_gen.metal", "shaders_spv.h", "shaders_dxil.h"]) {
        const path = join(GENERATED, name);
        if (!existsSync(path)) throw new Error(`${name} is missing; run \`node scripts/compile-shaders.ts\` and commit it`);
        const text = readFileSync(path, "utf8");
        const have = recorded(text);
        if (have === null) throw new Error(`${name} records no source hash; regenerate it with scripts/compile-shaders.ts`);
        if (have !== hash) {
          throw new Error(`${name} was generated from a different source or shared layout ` +
            `(recorded ${have}, current ${hash}); regenerate it` +
            (name === "shaders_dxil.h" ? " on Windows with \`node scripts/compile-shaders.ts --dxil-only\`" : ""));
        }
      }
      const stale: string[] = [];
      for (const file of files) {
        const onDisk = existsSync(file.path) ? readFileSync(file.path, "utf8") : "";
        if (onDisk !== file.text) stale.push(file.path.slice(ROOT.length + 1));
      }
      // On a machine without DXC the DXIL header is validated as committed rather than regenerated.
      if (dxil === undefined) {
        const committed = join(GENERATED, "shaders_dxil.h");
        if (!existsSync(committed)) throw new Error("shaders_dxil.h is missing; generate it on Windows");
        const blobs = decodeDxilHeader(readFileSync(committed, "utf8"));
        if (blobs.size !== ENTRIES.length) throw new Error(`shaders_dxil.h has ${blobs.size} blobs, expected ${ENTRIES.length}`);
        const dxv = tool("--dxv", ["DXV"], "dxv");
        for (const entry of ENTRIES) {
          const bytes = blobs.get(entry.name);
          if (bytes === undefined) throw new Error(`shaders_dxil.h is missing ${entry.name}`);
          const path = join(dir, entry.name + ".committed.dxil");
          writeFileSync(path, bytes);
          const r = run(dxv, [path], dir);
          if (r.status !== 0) throw new Error(`dxv rejected the committed ${entry.name}: ${r.err || r.out}`);
        }
      }
      if (stale.length > 0) {
        throw new Error(`the generated shader headers are stale: ${stale.join(", ")}\n` +
          "run `node scripts/compile-shaders.ts` and commit the result");
      }
      console.log(`shaders ok: ${ENTRIES.length} entry points, Slang ${SLANG_VERSION}, spirv-val and std430 offsets pass` +
        (dxil === undefined ? ", committed DXIL validated" : ", DXIL regenerated and compared"));
      return;
    }

    writeFileSync(join(GENERATED, "shaders_gen.metal"), metalBanner + readFileSync(metalOut, "utf8"));
    writeFileSync(join(GENERATED, "shaders_spv.h"), spvHeader(readFileSync(spvOut), hash));
    if (dxil !== undefined) writeFileSync(join(GENERATED, "shaders_dxil.h"), dxilHeader(dxil, hash));
    console.log(`wrote ${files.map((f) => f.path.slice(ROOT.length + 1)).join(", ")}` +
      (dxil === undefined ? "; shaders_dxil.h left as committed (run on Windows to regenerate)" : ""));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
