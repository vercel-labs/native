// The UA's modal-dialog insets only fill in the sides the author left alone. An author's own
// `auto` — written directly, through a var()-valued shorthand, or as a logical property — is a
// declaration that beats the UA rule, so the dialog stays where `auto` puts it (its static
// position, or pinned by the remaining UA side) instead of being forced to the top edge.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

/** A page 300x200 with one modal 100x60 dialog, positioned by `style` (and `script`). */
function page(style: string, script = ""): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=300, height=200"><style>
body { margin: 0; }
dialog { width: 100px; height: 60px; border: 0; padding: 0; background: #000; }
${style}
</style></head><body>
<dialog id="dlg"></dialog>
<script>
${script}
document.getElementById("dlg")!.showModal();
requestAnimationFrame(() => {
  const r = document.getElementById("dlg")!.getBoundingClientRect();
  console.log("rect " + Math.round(r.left) + " " + Math.round(r.top));
});
</script>
</body></html>`;
}

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

/** Builds and runs one page, returning the dialog's rounded left/top. */
function rectOf(style: string, script = ""): { left: number; top: number } {
  const dir = mkdtempSync(join(tmpdir(), "native-dialog-inset-"));
  writeFileSync(join(dir, "index.html"), page(style, script));
  const exe = join(dir, "app");
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame 0|frame 16" } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  const line = r.stdout.split("\n").find((l) => l.startsWith("rect ")) ?? "";
  const [, left, top] = line.split(" ").map(Number);
  return { left, top };
}

// No author inset: the UA's zero insets and auto margins centre the dialog.
{
  const { left, top } = rectOf("");
  check("a modal dialog with no author inset is centred", left === 100 && top === 70, `at ${left},${top}`);
}

// `inset: var(--i)` with `auto`: every side is the author's, so the dialog sits at its static
// position. Forcing the UA's zero block insets would centre it instead.
{
  const { left, top } = rectOf(":root { --i: auto; } #dlg { inset: var(--i); }");
  check("a var()-valued inset shorthand keeps the author's auto", left === 0 && top === 0, `at ${left},${top}`);
}

// `inset-block: var(--i)` with `auto`: the block sides are the author's, the inline sides keep the
// UA's zeros, so it is centred across and at its static top.
{
  const { left, top } = rectOf(":root { --i: auto; } #dlg { inset-block: var(--i); }");
  check("a var()-valued inset-block shorthand keeps the author's auto", left === 100 && top === 0, `at ${left},${top}`);
}

// `inset-block-start: var(--i)` with `auto`: start is the author's, the UA's end stays 0, so the
// dialog is pinned to the bottom. Forcing start to 0 would put it at the top.
{
  const { left, top } = rectOf(":root { --i: auto; } #dlg { inset-block-start: var(--i); }");
  check("a var()-valued logical inset keeps the author's auto", left === 100 && top === 140, `at ${left},${top}`);
}

// The same through an inline shorthand: all four sides auto, so the static position.
{
  const { left, top } = rectOf("", 'document.getElementById("dlg")!.style.inset = "auto";');
  check("an inline inset shorthand keeps the author's auto", left === 0 && top === 0, `at ${left},${top}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
