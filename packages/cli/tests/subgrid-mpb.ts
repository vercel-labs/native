// A subgrid's own margin, border and padding (CSS Grid 2 §9): in each axis it subgrids they are an
// extra layer of margin on the items at its edges, so the parent's track sizing gives the first
// track it spans its start-side margin, border and padding and the last track its end-side ones,
// and its items sit inside its content box on the tracks that are left. A subgrid spanning one
// track gives that track both, a nested subgrid adds its own on top of its parent subgrid's, and a
// subgrid with no items still asks for them on its edge tracks. Every value below is what Chrome
// lays the same page out to.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=600, height=900"><style>
body { margin: 0; }
.ig { display: inline-grid; vertical-align: top; }
.sc { display: grid; grid-template-columns: subgrid; }
.sr { display: grid; grid-template-rows: subgrid; }
.e { height: 5px; }
.g { display: grid; grid-template: subgrid / subgrid; padding: 11px 3px 9px 7px; }
.a { width: 50px; } .b { width: 60px; } .c { width: 70px; } .t { width: 10px; }
.z { width: 0; }
</style><script src="app.ts"></script></head>
<body>
<div><div class="ig" id="h1" style="grid-template-columns: auto auto auto"><div class="sc" style="grid-column: 1 / span 3; margin-left: 4px; border-left: 3px solid; padding: 0 7px 0 13px; border-right: 2px solid; margin-right: 1px"><div class="e a" id="h1a" style="grid-column: 1"></div><div class="e b" id="h1b" style="grid-column: 2"></div><div class="e c" id="h1c" style="grid-column: 3"></div></div><div class="e" id="h1d" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="v1" style="grid-template-rows: auto auto; width: 200px"><div class="sr" id="v1s" style="grid-row: 1 / span 2; margin-top: 10px; border-top: 4px solid; padding-top: 6px; padding-bottom: 2px; margin-bottom: 3px"><div style="height: 30px"></div><div id="v1i" style="height: 50px"></div></div></div></div>
<div><div class="ig" id="v2" style="grid-template-rows: auto auto; width: 200px"><div class="sr" style="grid-row: 1 / span 2; padding-top: 10%"><div style="height: 30px"></div><div id="v2i" style="height: 50px"></div></div></div></div>
<div><div class="ig" id="o1" style="grid-template-columns: auto"><div class="sc" style="grid-column: 1; padding: 0 7px 0 5px"><div class="e a" id="o1i"></div></div></div></div>
<div><div class="ig" id="o2" style="grid-template-columns: 50px"><div class="sr" style="grid-row: 1; margin: 3px 0 4px; padding: 5px 0 6px"><div id="o2i" style="height: 20px"></div></div></div></div>
<div><div class="ig" id="n1" style="grid-template-columns: repeat(3, auto)"><div class="sc" style="grid-column: 1 / span 3; padding-left: 10px"><div class="sc" style="grid-column: 1 / span 3; padding-left: 5px; padding-right: 8px"><div class="e a" id="n1a" style="grid-column: 1"></div><div class="e b" id="n1b" style="grid-column: 2"></div><div class="e c" id="n1c" style="grid-column: 3"></div></div></div></div></div>
<div><div class="ig" id="x1" style="grid-template-columns: auto auto auto"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"></div><div class="e t" id="x1a" style="grid-row: 2; grid-column: 1"></div><div class="e t" id="x1b" style="grid-row: 2; grid-column: 2"></div><div class="e t" id="x1c" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="x2" style="grid-template-rows: auto auto; grid-template-columns: 20px 20px"><div class="sr" style="grid-row: 1 / span 2; grid-column: 1; padding-top: 30px"></div><div id="x2a" style="grid-column: 2; grid-row: 1; height: 10px"></div><div id="x2b" style="grid-column: 2; grid-row: 2; height: 10px"></div></div></div>
<div><div class="ig" id="x3" style="grid: repeat(3, auto) / repeat(5, auto)"><div style="display: grid; grid-area: 1 / 1 / -1 / -1; grid-template: subgrid / subgrid; padding: 11px 7px 20px 13px; border: solid; border-width: 14px 18px 5px 12px"><div style="display: grid; grid-area: 1 / 1 / -1 / -1; grid-template: subgrid / subgrid; padding: 11px 7px 20px 13px; border: solid; border-width: 14px 18px 5px 12px"></div></div></div></div>
<div><div class="ig" id="x4" style="grid: repeat(2, auto) / repeat(4, auto)"><div class="g" style="grid-column: span 4; grid-row: span 2; gap: 20px 10px"><div class="g" style="grid-column: span 2; grid-row: span 2"><div class="g"></div><div class="g"></div><div class="g"></div><div class="g"></div></div><div class="g" style="grid-column: span 2; grid-row: span 2"><div class="g"></div><div class="g"></div><div class="g"></div><div class="g"></div></div></div></div></div>
<div><div class="ig" id="i1" style="grid-template-columns: auto auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 20px"><div class="e a" id="i1a" style="grid-column: 1"></div><div class="e t" id="i1b" style="grid-column: 2"></div></div><div class="e b" id="i1c" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="i2" style="grid-template-columns: min-content max-content"><div class="sc" style="grid-column: 1 / span 2; padding-right: 15px; border-left: 3px solid"><div class="e a" id="i2a" style="grid-column: 1"></div><div class="e b" id="i2b" style="grid-column: 2"></div></div></div></div>
<div><div class="ig" id="i3" style="grid-template-rows: min-content max-content; width: 200px"><div class="sr" style="grid-row: 1 / span 2; border-top: 4px solid; margin-bottom: 6px; padding-bottom: 2px"><div style="height: 30px"></div><div id="i3i" style="height: 50px"></div></div></div></div>
<div><div class="ig" id="i4" style="grid-template-columns: 1fr 1fr; width: 200px"><div class="sc" style="grid-column: 1 / span 2; margin-left: 40px"><div class="e" id="i4a" style="grid-column: 1"></div><div class="e" id="i4b" style="grid-column: 2"></div></div></div></div>
<div dir="rtl"><div class="ig" id="r1" style="grid-template-columns: auto auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 20px"><div class="e a" id="r1a" style="grid-column: 1"></div><div class="e b" id="r1b" style="grid-column: 2"></div></div><div class="e" id="r1c" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="o3" style="grid-template-columns: auto"><div class="sc" style="grid-column: 1; width: 200px; padding: 0 7px 0 5px"><div class="e a" id="o3i"></div></div></div></div>
<div style="width: 300px"><div id="o4" style="display: grid; grid-template-columns: auto 1fr"><div class="sc" style="grid-column: 1; width: 200px; padding: 0 7px 0 5px"><div class="e a"></div></div><div class="e" id="o4b" style="grid-column: 2"></div></div></div>
<div><div class="ig" id="m1" style="grid-template-columns: auto auto"><div class="sc" dir="rtl" style="grid-column: 1 / span 2; padding-left: 10px"><div class="e" id="m1a" style="grid-column: 1; width: 80px"></div><div class="e" id="m1b" style="grid-column: 2; width: 20px"></div></div><div class="e" id="m1c" style="grid-row: 2; grid-column: 1"></div><div class="e" id="m1d" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="p1" style="grid-template-columns: auto auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 10%"><div class="e a" id="p1a" style="grid-column: 1"></div><div class="e a" id="p1b" style="grid-column: 2"></div></div></div></div>
<div><div class="ig" id="e1" style="grid-template-columns: 20px auto auto"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"><div class="e a" id="e1i" style="grid-column: 2"></div></div><div class="e" id="e1a" style="grid-row: 2; grid-column: 1"></div><div class="e" id="e1b" style="grid-row: 2; grid-column: 2"></div><div class="e" id="e1c" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="e2" style="grid-template-columns: auto auto auto"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"><div class="e a" style="grid-column: 2"></div></div><div class="e" id="e2a" style="grid-row: 2; grid-column: 1"></div><div class="e" id="e2b" style="grid-row: 2; grid-column: 2"></div><div class="e" id="e2c" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="e3" style="grid-template-columns: 20px auto auto"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"><div class="e a" id="e3i" style="grid-column: 2 / span 2"></div></div><div class="e" id="e3a" style="grid-row: 2; grid-column: 1"></div><div class="e" id="e3b" style="grid-row: 2; grid-column: 2"></div><div class="e" id="e3c" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="e4" style="grid-template-columns: auto auto auto"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"><div class="e a" style="grid-column: 2 / span 2"></div></div><div class="e" id="e4a" style="grid-row: 2; grid-column: 1"></div><div class="e" id="e4b" style="grid-row: 2; grid-column: 2"></div><div class="e" id="e4c" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="s1" style="grid-template-columns: auto 40px auto"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"><div class="e a" id="s1i" style="grid-column: 1 / span 3"></div></div><div class="e" id="s1a" style="grid-row: 2; grid-column: 1"></div><div class="e" id="s1b" style="grid-row: 2; grid-column: 2"></div><div class="e" id="s1c" style="grid-row: 2; grid-column: 3"></div></div></div>
<div><div class="ig" id="j1" style="grid-template-columns: 20px 40px 50px"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px; justify-content: end"><div class="e t" id="j1i" style="grid-column: 2"></div></div></div></div>
<div><div class="ig" id="j2" style="grid-template-columns: 20px 40px 50px"><div class="sc" style="grid-column: 1 / span 3; padding-left: 30px"><div class="sc" style="grid-column: 1 / span 3"><div class="e t" id="j2i" style="grid-column: 2"></div></div></div></div></div>
<div><div class="ig" id="k1" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 30px"><div class="e a" id="k1i" style="grid-column: 1 / span 2"></div></div><div class="e z" id="k1a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k1b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k2" style="grid-template-columns: auto 20px"><div class="sc" style="grid-column: 1 / span 2; padding-right: 30px"><div class="e a" id="k2i" style="grid-column: 1 / span 2"></div></div><div class="e z" id="k2a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k2b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k3" style="grid-template-columns: auto auto auto auto"><div class="sc" style="grid-column: 1 / span 4; padding-left: 12px"><div class="e a" id="k3i" style="grid-column: 3"></div></div><div class="e z" id="k3a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k3b" style="grid-row: 2; grid-column: 2"></div><div class="e z" id="k3c" style="grid-row: 2; grid-column: 3"></div><div class="e z" id="k3d" style="grid-row: 2; grid-column: 4"></div></div></div>
<div><div class="ig" id="k4" style="grid-template-rows: 20px 50px; width: 200px"><div class="sr" style="grid-row: 1 / span 2; padding-top: 30px"><div style="height: 10px"></div><div id="k4i" style="height: 10px"></div></div></div></div>
<div><div class="ig" id="k5" style="grid-template-rows: 30px 30px; width: 200px"><div class="sr" style="grid-row: 1 / span 2; padding-top: 50px"><div class="sr" style="grid-row: 1 / span 2; padding-top: 5px"><div style="height: 10px"></div><div id="k5i" style="height: 10px"></div></div></div></div></div>
<div><div class="ig" id="k6" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 30px"><div class="sc" style="grid-column: 1 / span 2"><div class="e a" id="k6i" style="grid-column: 1 / span 2"></div></div></div><div class="e z" id="k6a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k6b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k7" style="grid-template-rows: 20px 50px; width: 200px"><div class="sr" style="grid-row: 1 / span 2; padding-top: 30px; align-content: end"><div style="height: 10px"></div><div id="k7i" style="height: 10px"></div></div></div></div>
<div><div class="ig" id="k8" style="grid-template-rows: 20px 50px; width: 200px"><div class="sr" style="grid-row: 1 / span 2; padding-top: 30px; align-content: center"><div style="height: 10px"></div><div id="k8i" style="height: 10px"></div></div></div></div>
<div><div class="ig" id="k9" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 30px"><div class="sc" style="grid-column: 1 / span 2; grid-row: 1"><div class="e" style="grid-column: 1 / span 2; width: 50px"></div></div><div class="sc" style="grid-column: 1 / span 2; grid-row: 2"><div class="e" style="grid-column: 1 / span 2; width: 50px"></div></div></div><div class="e z" id="k9a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k9b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k14" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 30px"><div class="sc" style="grid-column: 1 / span 2; grid-row: 1"><div class="e" style="grid-column: 1 / span 2; width: 20px"></div></div><div class="sc" style="grid-column: 1 / span 2; grid-row: 2"><div class="e" style="grid-column: 1 / span 2; width: 80px"></div></div></div><div class="e z" id="k14a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k14b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k10" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 30px"><div class="sc" style="grid-column: 1 / span 2; grid-row: 1"><div class="e" style="grid-column: 1 / span 2; width: 80px"></div></div><div class="sc" style="grid-column: 1 / span 2; grid-row: 2"><div class="e" style="grid-column: 1 / span 2; width: 20px"></div></div></div><div class="e z" id="k10a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k10b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k11" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; padding-left: 30px"><div class="sc" style="grid-column: 1 / span 2"><div class="e a" id="k11i" style="grid-column: 2"></div></div></div><div class="e z" id="k11a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k11b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k12" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; margin-left: -20px"><div class="e a" style="grid-column: 1 / span 2"></div></div><div class="e z" id="k12a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k12b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="k13" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2; margin-left: -20px"><div class="sc" style="grid-column: 1 / span 2"><div class="e a" style="grid-column: 1 / span 2"></div></div></div><div class="e z" id="k13a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="k13b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="q1" style="grid-template-columns: 40px auto"><div class="sc" style="grid-column: 1 / span 2"><div class="e a" id="q1i" style="grid-column: 1"></div></div><div class="e z" id="q1a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="q1b" style="grid-row: 2; grid-column: 2"></div></div></div>
<div><div class="ig" id="q2" style="grid-template-columns: auto auto"><div class="sc" id="q2s" style="grid-column: 1 / span 2; column-gap: 20px"></div></div></div>
<div><div class="ig" id="q3" style="grid-template-columns: 40px auto; gap: 10px"><div class="sc" style="grid-column: 1 / span 2; column-gap: 20px"><div class="e a" id="q3i" style="grid-column: 1 / span 2"></div></div><div class="e z" id="q3a" style="grid-row: 2; grid-column: 1"></div><div class="e z" id="q3b" style="grid-row: 2; grid-column: 2"></div></div></div>
</body></html>`;

const SCRIPT = `
window.addEventListener("load", () => {
  const b = (id: string) => document.getElementById(id)!.getBoundingClientRect();
  const w = (id: string): number => Math.round(b(id).width);
  const h = (id: string): number => Math.round(b(id).height);
  const x = (p: string, i: string): number => Math.round(b(i).left - b(p).left);
  const y = (p: string, i: string): number => Math.round(b(i).top - b(p).top);
  const xs = (p: string, ...ids: string[]): string => ids.map((i) => x(p, i)).join(",");
  console.log("h1 " + w("h1") + " " + xs("h1", "h1a", "h1b", "h1c") + " d" + x("h1", "h1d") + "/" + w("h1d"));
  console.log("v1 " + h("v1") + " s" + y("v1", "v1s") + " i" + y("v1", "v1i"));
  console.log("v2 " + h("v2") + " i" + y("v2", "v2i"));
  console.log("o1 " + w("o1") + " " + x("o1", "o1i"));
  console.log("o2 " + h("o2") + " " + y("o2", "o2i"));
  console.log("n1 " + w("n1") + " " + xs("n1", "n1a", "n1b", "n1c"));
  console.log("x1 " + w("x1") + " " + xs("x1", "x1a", "x1b", "x1c"));
  console.log("x2 " + h("x2") + " " + y("x2", "x2a") + "," + y("x2", "x2b"));
  console.log("x3 " + w("x3") + "x" + h("x3"));
  console.log("x4 " + w("x4") + "x" + h("x4"));
  console.log("i1 " + w("i1") + " " + xs("i1", "i1a", "i1b", "i1c"));
  console.log("i2 " + w("i2") + " " + xs("i2", "i2a", "i2b"));
  console.log("i3 " + h("i3") + " " + y("i3", "i3i"));
  console.log("i4 " + x("i4", "i4a") + "/" + w("i4a") + " " + x("i4", "i4b") + "/" + w("i4b"));
  console.log("r1 " + w("r1") + " " + xs("r1", "r1a", "r1b", "r1c") + " c" + w("r1c"));
  const xw = (p: string, ...ids: string[]): string => ids.map((i) => x(p, i) + "/" + w(i)).join(",");
  console.log("o3 " + w("o3") + " " + x("o3", "o3i"));
  console.log("o4 " + x("o4", "o4b"));
  console.log("m1 " + w("m1") + " " + xw("m1", "m1c", "m1d") + " " + xs("m1", "m1a", "m1b"));
  console.log("p1 " + w("p1") + " " + xs("p1", "p1a", "p1b"));
  console.log("e1 " + w("e1") + " " + xw("e1", "e1a", "e1b", "e1c") + " i" + x("e1", "e1i"));
  console.log("e2 " + w("e2") + " " + xw("e2", "e2a", "e2b", "e2c"));
  console.log("e3 " + w("e3") + " " + xw("e3", "e3a", "e3b", "e3c") + " i" + x("e3", "e3i"));
  console.log("e4 " + w("e4") + " " + xw("e4", "e4a", "e4b", "e4c"));
  console.log("j1 " + w("j1") + " " + x("j1", "j1i"));
  console.log("j2 " + w("j2") + " " + x("j2", "j2i"));
  console.log("s1 " + w("s1") + " " + xw("s1", "s1a", "s1b", "s1c") + " i" + x("s1", "s1i"));
  console.log("k1 " + w("k1") + " " + xs("k1", "k1a", "k1b") + " i" + x("k1", "k1i"));
  console.log("k2 " + w("k2") + " " + xs("k2", "k2a", "k2b") + " i" + x("k2", "k2i"));
  console.log("k3 " + w("k3") + " " + xs("k3", "k3a", "k3b", "k3c", "k3d"));
  console.log("k4 " + h("k4") + " i" + y("k4", "k4i"));
  console.log("k5 " + h("k5") + " i" + y("k5", "k5i"));
  console.log("k6 " + w("k6") + " " + xs("k6", "k6a", "k6b") + " i" + x("k6", "k6i"));
  console.log("k7 " + h("k7") + " i" + y("k7", "k7i"));
  console.log("k8 " + h("k8") + " i" + y("k8", "k8i"));
  console.log("k9 " + w("k9") + " " + xs("k9", "k9a", "k9b"));
  console.log("k10 " + w("k10") + " " + xs("k10", "k10a", "k10b"));
  console.log("k11 " + w("k11") + " " + xs("k11", "k11a", "k11b"));
  console.log("k12 " + w("k12") + " " + xs("k12", "k12a", "k12b"));
  console.log("k13 " + w("k13") + " " + xs("k13", "k13a", "k13b"));
  console.log("k14 " + w("k14") + " " + xs("k14", "k14a", "k14b"));
  console.log("q1 " + w("q1") + " " + xw("q1", "q1a", "q1b", "q1i"));
  console.log("q2 " + w("q2") + " s" + w("q2s"));
  console.log("q3 " + w("q3") + " " + xw("q3", "q3a", "q3b", "q3i"));
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-subgrid-mpb-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const built = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (built.status !== 0) throw new Error(`build failed\n${built.stderr}`);
const run = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: join(dir, "out.png") } });
const out = `${run.stdout}${run.stderr}`;
/** The line the page logged for one case, without its label. */
const got = (label: string): string => {
  const line = out.split("\n").find((l) => l.startsWith(`${label} `));
  return line === undefined ? "(missing)" : line.slice(label.length + 1).trim();
};
const expect = (name: string, label: string, want: string): void =>
  check(name, got(label) === want, `want ${want}, got ${got(label)}`);

// Horizontal: 4 + 3 + 13 = 20 on the first column and 7 + 2 + 1 = 10 on the last, so the columns
// are 70, 60 and 80; the subgrid's items sit 20 in, and an item of the parent's own in the last
// column keeps the whole of it.
expect("a column-subgrid's start margin, border and padding go on its first column and the end ones on its last",
  "h1", "210 20,70,130 d130/80");
// Vertical: 10 + 4 + 6 = 20 above the first row and 2 + 3 = 5 below the last: rows 50 and 55.
expect("a row-subgrid's block margin, border and padding go on its outer rows, its margin included",
  "v1", "105 s10 i50");
// A percentage padding asks the rows for nothing while they are sized — the subgrid's area is
// what is being sized — and then resolves against the inline size of that area: 20 of 200, out
// of the first row.
expect("and a percentage padding resolves against the inline size of its area once its rows are sized",
  "v2", "80 i30");
// A single track takes both ends.
expect("a column-subgrid spanning one column gives it both its start and end padding",
  "o1", "62 5");
expect("a row-subgrid spanning one row gives it both its start and end margin and padding",
  "o2", "38 8");
// Nested: the outer subgrid's 10 and the inner one's 5 both land on the first column, and the
// inner one's 8 on the last.
expect("a nested subgrid's margin, border and padding add to its parent subgrid's on the edge tracks",
  "n1", "203 15,65,125");
// No items: the padding still lands on the edge track, not spread over the tracks it spans.
expect("a column-subgrid with no items still puts its padding on its first column",
  "x1", "50 0,30,40");
expect("a row-subgrid with no items still puts its padding on its first row",
  "x2", "40 0,30");
expect("nested subgrids with no items reserve both layers of border and padding on each side",
  "x3", "100x100");
// Columns 7 + 7 + 10 + 5 = 29, 10 + 3 + 10 = 23, 10 + 7 + 10 = 27 and 10 + 3 + 3 + 5 = 21; rows
// 20 + 11 + 11 + 10 = 52 and 20 + 9 + 9 + 10 = 48: the inner subgrids inherit the outer one's
// gutters, so only the outer one's differ from the parent's.
expect("nested empty subgrids inheriting a gutter share out only the outer subgrid's gutter difference",
  "x4", "100x100");
// Intrinsic outer tracks: the parent's own width is worked out with the subgrid's columns mapped
// one to one, so an item of the parent's own in the second column widens only that column.
expect("an intrinsically sized parent maps the subgrid's padding and items onto the columns it spans",
  "i1", "130 20,70,70");
expect("min-content and max-content columns take a subgrid's border and padding at its edges",
  "i2", "128 3,53");
expect("min-content and max-content rows take a row-subgrid's rows with its border, padding and margin",
  "i3", "92 34");
expect("a margin on a subgrid over flexible columns comes out of the first column it spans",
  "i4", "40/60 100/100");
// Right to left: the first column is on the right, so the subgrid's left padding is its end
// padding and widens the column on the left.
expect("in a right-to-left grid a subgrid's left padding goes on the last column it spans",
  "r1", "130 80,20,0 c80");
// A subgrid is empty for track sizing in its columns even when it spans one: its own width takes
// no part, only its item's 50 and its padding's 5 and 7.
expect("a column-subgrid spanning one intrinsic column asks it only for its items and its insets",
  "o3", "62 5");
expect("and so does one laid out in a definite-width grid next to a flexible column",
  "o4", "62");
// A right-to-left subgrid in a left-to-right grid numbers its columns from the right: its first
// column's 80 goes on the parent's right-hand column, and its second's 20 with its 10px left
// padding on the left-hand one.
expect("a subgrid running against its parent's direction adopts the tracks it spans reversed",
  "m1", "110 0/30,30/80 30,10");
// The subgrid's area is what its padding's percentage resolves against, so it asks the columns
// for nothing while they are sized (not 10% of the 600px the grid sits in) and takes 10 of 100.
expect("a percentage inline padding on a subgrid resolves against its own area, after the columns are sized",
  "p1", "100 10,50");
// The first column the subgrid spans holds none of its items, so its padding reaches the track
// sizing through a placeholder spanning from that edge to its item (CSS Grid 2 §9). Only the empty
// edge columns grow for it: over a fixed 20 the 10 the placeholder's 50 + 30 still lacks is not
// handed to the occupied auto column, which keeps its item's 50, and the padding overflows. The
// subgrid's lines are still its parent's, so its item starts on the parent's line 2, at 20 — 10
// before its content box — rather than after a first column squeezed to nothing.
expect("a subgrid's padding at a fixed empty edge track does not widen the occupied column",
  "e1", "70 0/20,20/50,70/0 i20");
// With an auto edge column the placeholder's shortfall all goes on that empty column.
expect("a subgrid's padding at a growable empty edge track widens only that track",
  "e2", "80 0/30,30/50,80/0");
// An item spanning two auto columns shares its 50 between them, and the placeholder spans from the
// edge to its last column: over a fixed 20 nothing else grows, over an auto edge the 30 lands there.
expect("a spanning item next to a fixed empty edge track keeps its share and does not take the padding",
  "e3", "70 0/20,20/25,45/25 i20");
expect("a spanning item next to a growable empty edge track leaves the padding to that track",
  "e4", "80 0/30,30/25,55/25");
// An item spanning all of a subgrid's columns over the parent's `auto 40px auto`: the fixed 40
// keeps its size and takes 40 of the item's 50, the two auto columns share the 10 left, and the
// padding goes on the first column on top of its share — 30 + 5, 40 and 5.
expect("an item spanning a fixed column of a subgrid's parent shares only what that column leaves",
  "s1", "80 0/35,35/40,75/5 i30");
// A subgrid's columns are its parent's, so its own justify-content has no free space to move them
// by: its padding reaching past the fixed 20px first column leaves its item on the parent's line 2.
expect("justify-content on a subgrid whose padding overflows its first column leaves its lines on the parent's",
  "j1", "110 20");
// A nested subgrid starting on its parent subgrid's first line keeps that one's second line where
// the outer padding put it, at the grid's line 2.
expect("a nested subgrid inherits its parent subgrid's lines past a padding that overflows the first column",
  "j2", "110 20");
// A fixed edge column keeps its size, so an item spanning from it takes the subgrid's padding
// into the span instead: 50 + 30 - 40 leaves the auto column 40, and the item sits 30 in. The same
// at the end: over `auto 20px` the 50px item and 30px padding ask the auto column for 60.
expect("an item spanning from a fixed edge column carries the subgrid's padding there",
  "k1", "80 0,40 i30");
expect("and one spanning to a fixed end column carries the subgrid's end padding there",
  "k2", "80 0,60 i0");
// Two empty tracks lead to the item, and the whole 12px padding goes on the one at the edge: 12
// then 0, not 6 and 6.
expect("a subgrid's padding over two empty edge tracks all goes on the edge one",
  "k3", "62 0,12,12,62");
// A 30px start padding over a 20px first row leaves that row nothing, but the second row still
// starts on the parent's line 2, at 20 rather than after the padding at 30.
expect("a row-subgrid's start padding wider than its first row keeps its later rows on the parent's lines",
  "k4", "70 i20");
expect("and a nested row-subgrid inherits the lines its parent subgrid's padding left it",
  "k5", "60 i30");
// A subgrid's rows sit on its parent's lines, so align-content has nothing to pack there: the
// second row stays on the parent's line 2, at 20, whether the packing is normal, end or center.
expect("align-content end on a row-subgrid leaves its rows on the parent's lines",
  "k7", "70 i20");
expect("and center leaves them there too",
  "k8", "70 i20");
// The padding of the subgrid a fixed edge column cannot take reaches the outer tracks through a
// nested subgrid as it does directly: the auto column still asks for 50 + 30 - 40.
expect("a nested column-subgrid carries the padding of the subgrid it sits in",
  "k6", "80 0,40 i30");
// Nested siblings in separate rows each ask for the padding through their own spanning items, so
// the auto column takes the largest of their items' size + 30 - 40, in either order, rather than
// the padding once per sibling: 50 + 30 - 40 for two 50px items, 80 + 30 - 40 for 80px and 20px.
expect("nested column-subgrid siblings charge their shared outer padding once",
  "k9", "80 0,40");
expect("and the larger sibling decides, first",
  "k10", "110 0,40");
expect("or second",
  "k14", "110 0,40");
// The nested subgrid spans the fixed edge column but its only item does not, so the outer padding
// stays on the fixed column and the auto column takes the item's 50.
expect("a nested subgrid whose items do not span from the fixed edge leaves the padding there",
  "k11", "90 0,40");
// A negative margin takes room back from an item spanning from the fixed edge: 50 - 20 - 40 asks
// nothing of the auto column, whether the item sits in the subgrid or in one nested in it.
expect("a negative subgrid margin at a fixed edge column takes room back from a spanning item",
  "k12", "40 0,40");
expect("and the same through a nested subgrid",
  "k13", "40 0,40");
// The placeholder an empty edge column takes its inset through holds the item closest to that
// edge, but a fixed column gives the item in it that size and no more: the 10 the 50px item asks
// beyond the fixed 40 overflows rather than reaching the empty `auto` column, which stays at
// nothing and leaves the grid 40 wide.
expect("an edge placeholder does not charge a fixed column's item overflow to the empty edge column",
  "q1", "40 0/0,40/0,0/50");
// A subgrid's own gutter only sets how far apart its contents sit, so an empty one asks for no
// room at all: the `inline-grid` holding it stays at nothing rather than at its 20px gap.
expect("an empty column-subgrid's own gutter asks a shrink-to-fit parent for no room",
  "q2", "0 s0");
// A spanning item's room already reaches across the subgrid's own gutters, so the difference
// between them and the parent's is not asked for again: the 50px item over the parent's
// `40px auto` and 10px gap leaves the `auto` column at nothing, not at the 5 a second share of
// the 10px gutter difference would add.
expect("the gutter difference is not asked for on top of a spanning item's room",
  "q3", "50 0/0,50/0,0/50");

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed\n${out.trim()}`);
process.exit(failed === 0 ? 0 : 1);
