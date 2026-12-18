// translate, rotate and scale serialize as the bare values their own grammar takes, not as the
// transform function their row was parsed from (CSS Transforms 2 §5): `scale: 2` reads back "2",
// not "scale(2, 2)", so a value read from a style and written back parses again instead of
// dropping the declaration. The components a value only defaults are left out (§5.1), so
// `translate: 10px 20px 0px` reads as "10px 20px", `scale: 2 2 1` as "2" and `rotate: 2 0 0
// 45deg` as "x 45deg", while an identity value keeps one component and doesn't read as "none".
// Both the specified (`el.style`) and the computed values say it, the computed one with its
// relative lengths resolved.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><title>individual-transform-serialization</title></head><body>
<div id="a" style="scale: 2; rotate: 90deg; translate: 100px"></div>
<div id="b" style="translate: 10px 20px; rotate: x 45deg; scale: 2 3"></div>
<div id="c" style="translate: 50% 25%; rotate: 1 1 0 45deg; scale: 3"></div>
<div id="d" style="translate: 2em"></div>
<div id="e"></div>
<div id="f" style="translate: 10px 20px 30px; scale: 2 3 4"></div>
<div id="g" style="translate: 10px 20px 0px; rotate: 2 0 0 45deg; scale: 2 2 1"></div>
<div id="h" style="translate: 0px; rotate: 0deg; scale: 1"></div>
<div id="i" style="translate: 100px 0px 300px; scale: 2 3 1"></div>
<div id="j" style="translate: 100px 0%; rotate: -2 0 0 45deg; scale: 50%"></div>
<div id="k" style="translate: none; rotate: none; scale: none"></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
const el = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const cs = (id: string): CSSStyleDeclaration => getComputedStyle(el(id));
log("a " + cs("a").scale + " " + cs("a").rotate + " " + cs("a").translate);
log("a-written " + el("a").style.scale + " " + el("a").style.rotate + " " + el("a").style.translate);
log("b " + cs("b").translate + " " + cs("b").rotate + " " + cs("b").scale);
log("b-written " + el("b").style.translate + " " + el("b").style.rotate + " " + el("b").style.scale);
log("c " + cs("c").translate + " " + cs("c").rotate + " " + cs("c").scale);
log("d " + cs("d").translate + " " + el("d").style.translate);
log("f " + cs("f").translate + " " + cs("f").scale);
log("g " + cs("g").translate + " " + cs("g").rotate + " " + cs("g").scale);
log("g-written " + el("g").style.translate + " " + el("g").style.rotate + " " + el("g").style.scale);
log("h " + cs("h").translate + " " + cs("h").rotate + " " + cs("h").scale);
log("i " + cs("i").translate + " " + cs("i").scale);
log("j " + cs("j").translate + " " + cs("j").rotate + " " + cs("j").scale);
log("k " + cs("k").translate + " " + cs("k").rotate + " " + cs("k").scale);
el("e").style.scale = cs("a").scale;
el("e").style.rotate = cs("b").rotate;
el("e").style.translate = cs("c").translate;
log("e " + el("e").style.scale + " " + el("e").style.rotate + " " + el("e").style.translate + " | " +
  cs("e").scale + " " + cs("e").rotate + " " + cs("e").translate);
`;

const EXPECTED_LOG = [
  "a 2 90deg 100px",
  "a-written 2 90deg 100px",
  "b 10px 20px x 45deg 2 3",
  "b-written 10px 20px x 45deg 2 3",
  "c 50% 25% 1 1 0 45deg 3",
  "d 32px 2em",
  "f 10px 20px 30px 2 3 4",
  "g 10px 20px x 45deg 2",
  "g-written 10px 20px x 45deg 2",
  "h 0px 0deg 1",
  "i 100px 0px 300px 2 3",
  "j 100px 0% x -45deg 0.5",
  "k none none none",
  "e 2 x 45deg 50% 25% | 2 x 45deg 50% 25%",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-individual-transform-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
for (let i = 0; i < EXPECTED_LOG.length; i++) {
  check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
}
if (got.length !== EXPECTED_LOG.length) check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
