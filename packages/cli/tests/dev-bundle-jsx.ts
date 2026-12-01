// A dev build bundles an app's scripts with esbuild, which names JSX options its own way: the
// classic runtime's fragment is esbuild's jsxFragment, which tsconfig calls jsxFragmentFactory.
// Both an app on the classic runtime (jsxFactory h, jsxFragmentFactory Fragment) and one on the
// automatic runtime have to bundle.
//
//   node tests/dev-bundle-jsx.ts

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { jsxSettings } from "../compiler/build.ts";
import { esbuildJsx } from "../compiler/dev-bundle.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

async function bundles(compilerOptions: Record<string, string>, source: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "native-dev-jsx-"));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions }));
  const result = await build({
    stdin: { contents: source, loader: "tsx", resolveDir: dir },
    write: false,
    bundle: false,
    logLevel: "silent",
    absWorkingDir: dir,
    ...esbuildJsx(jsxSettings(dir, true)),
  });
  return result.outputFiles[0].text;
}

const classicSource = "declare function h(...a: unknown[]): unknown; declare const Fragment: unknown;\nexport const view = <><b>hi</b></>;";
try {
  const out = await bundles({ jsx: "react", jsxFactory: "h", jsxFragmentFactory: "Fragment" }, classicSource);
  check("the classic runtime's factory and fragment bundle", out.includes("h(") && out.includes("Fragment"), out);
} catch (error) {
  check("the classic runtime's factory and fragment bundle", false, error instanceof Error ? error.message : String(error));
}

try {
  const out = await bundles({ jsx: "react-jsx", jsxImportSource: "preact" }, "export const view = <b>hi</b>;");
  check("the automatic runtime bundles", out.includes("preact/jsx-dev-runtime") || out.includes("preact/jsx-runtime"), out);
} catch (error) {
  check("the automatic runtime bundles", false, error instanceof Error ? error.message : String(error));
}

if (failed > 0) process.exit(1);
