// text-wrap and hyphens: a balanced block spreads its words evenly over the lines it wraps to,
// a pretty one doesn't end on a lone word, `nowrap` keeps the text on one line, and a soft hyphen
// is a break opportunity with the mark drawn only where the break is taken.
//   npm test

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

interface Image {
  w: number;
  h: number;
  bpp: number;
  rgba: Uint8Array;
}

function decodePng(path: string): Image {
  const b = readFileSync(path);
  let i = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idat: Buffer[] = [];
  while (i < b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString("ascii", i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
    }
    if (type === "IDAT") idat.push(data);
    i += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp + 1;
  const out = new Uint8Array(w * h * bpp);
  let prev = new Uint8Array(w * bpp);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * stride];
    const line = raw.subarray(y * stride + 1, y * stride + 1 + w * bpp);
    const cur = new Uint8Array(w * bpp);
    for (let x = 0; x < w * bpp; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const up = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur[x] = v & 255;
    }
    out.set(cur, y * w * bpp);
    prev = cur;
  }
  return { w, h, bpp, rgba: out };
}

/** The spans of a paragraph of words, one span each: words of one width, so a balanced line is
 * told apart from a wrapped one by the words it holds. */
function words(n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push("<span>aaa</span>");
  return out.join(" ");
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=600, height=3000"><style>
body { margin: 0; font-size: 16px; font-family: Helvetica; line-height: 20px; color: black; }
.row { width: 200px; }
/* The rows that measure text against a box use the bundled Inter fixture, so their widths are the
   same on every platform. */
@font-face { font-family: "Fixture"; src: url("inter-regular.ttf"); }
.fx { font-family: Fixture; width: 100px; }
.ib { display: inline-block; width: 20px; height: 10px; }
.big { font-size: 40px; line-height: 50px; width: 60px; height: 100px; }
</style></head><body>
<div class="row" id="w1">${words(9)}</div>
<div class="row" id="b1" style="text-wrap: balance">${words(9)}</div>
<div class="row" id="w2">${words(16)}</div>
<div class="row" id="b2" style="text-wrap: balance">${words(16)}</div>
<div class="row" id="w6">${words(33)}</div>
<div class="row" id="b6" style="text-wrap: balance">${words(33)}</div>
<div class="row" id="w7">${words(37)}</div>
<div class="row" id="b7" style="text-wrap: balance">${words(37)}</div>
<div class="row" id="wbr">${words(8)}<br>${words(8)}</div>
<div class="row" id="bbr" style="text-wrap: balance">${words(8)}<br>${words(8)}</div>
<div class="row" id="wnl" style="white-space: pre-wrap">${words(8)}\n${words(8)}</div>
<div class="row" id="bnl" style="white-space: pre-wrap; text-wrap: balance">${words(8)}\n${words(8)}</div>
<div class="row" id="wcl">${words(8)}<br style="clear: both">${words(8)}</div>
<div class="row" id="bcl" style="text-wrap: balance">${words(8)}<br style="clear: both">${words(8)}</div>
<div class="row" id="wcl1">${words(1)}<br style="clear: both">${words(8)}</div>
<div class="row" id="bcl1" style="text-wrap: balance">${words(1)}<br style="clear: both">${words(8)}</div>
<div class="row" id="wcl7">${words(40)}<br style="clear: both">${words(8)}</div>
<div class="row" id="bcl7" style="text-wrap: balance">${words(40)}<br style="clear: both">${words(8)}</div>
<div id="hostile" style="text-wrap: balance; width: 7200px; font-size: 16px; line-height: 20px"></div>
<div class="row" id="w3">${words(7)}</div>
<div class="row" id="p3" style="text-wrap: pretty">${words(7)}</div>
<div class="row" id="w4">${words(8)}</div>
<div class="row" id="p4" style="text-wrap: pretty">${words(8)}</div>
<div class="row" id="n1" style="text-wrap: nowrap">${words(16)}</div>
<div class="row" id="n2" style="white-space: nowrap">${words(16)}</div>
<div class="row" id="n3" style="text-wrap: nowrap; white-space: normal">${words(16)}</div>
<div class="row" id="n4" style="text-wrap: balance; white-space: nowrap">${words(16)}</div>
<div class="row" id="m1" style="text-wrap: balance; width: 120px"><span style="white-space: nowrap">aaaa bbbbbb</span> <span>ccc</span></div>
<div class="row" id="m2" style="text-wrap: balance; width: 120px"><span style="white-space: nowrap">aaaa <span style="white-space: normal"> bbbbbb</span></span> <span>ccc</span></div>
<div class="row" id="m3" style="text-wrap: balance; width: 120px"><span style="text-wrap: nowrap">aaaa <span style="text-wrap: wrap"> bbbbbb</span></span> <span>ccc</span></div>
<div class="row" id="j1" style="text-wrap: balance; width: 120px"><span>aaaa</span> <span style="display: inline-block; width: 45px; height: 10px"></span>\u2060<span>bbbbbb</span> <span>i</span></div>
<div class="row fx" id="ba0" style="word-break: break-all"><span>nnnnnnnnnnnnnn</span></div>
<div class="row fx" id="ba1" style="word-break: break-all; text-wrap: balance"><span>nnnnnnnnnnnnnn</span></div>
<div class="row fx" id="ai0"><span>nnnnnnn</span><span class="ib"></span><span>nnnnn</span></div>
<div class="row fx" id="ai1" style="text-wrap: balance"><span>nnnnnnn</span><span class="ib"></span><span>nnnnn</span></div>
<div class="row fx" id="ai2" style="text-wrap: balance"><span>nnnnnnn</span><span style="hyphens:none">&shy;</span><span class="ib"></span><span>nnnnn</span></div>
<div class="fx"><span id="qa" style="white-space: nowrap">nnnnnnn</span> <span id="qb" style="white-space: nowrap">nnnnn</span></div>
<div class="big" id="h1" style="hyphens: manual">hy&#173;phen</div>
<div class="big" id="h2" style="hyphens: none">hy&#173;phen</div>
<div class="big" id="h3" style="hyphens: auto">hy&#173;phen</div>
<div class="big" id="h4" style="width: 200px">hy&#173;phen</div>
<div class="big" id="h5">hyphen</div>
<div class="big" id="h6">hy-</div>
<div class="big" id="h7">hy</div>
<div class="row fx" id="shy0"><span>nnn&shy;nnnn&shy;nnn</span></div>
<div class="row fx" id="shy1" style="text-wrap: balance"><span>nnn&shy;nnnn&shy;nnn</span></div>
<div class="fx"><span id="r1" style="white-space: nowrap">nnn</span></div>
<div class="fx"><span id="r2" style="white-space: nowrap">nnnn</span></div>
<div class="fx"><span id="r3" style="white-space: nowrap">nnn</span></div>
<div class="fx"><span id="rh" style="white-space: nowrap">-</span></div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
interface Stats { words: number; left: number; right: number; top: number; }
const box = (id: string) => document.getElementById(id)!;
function stats(id: string): Stats[] {
  const el = box(id);
  const out: Stats[] = [];
  for (let i = 0; i < el.children.length; i++) {
    const rects = el.children[i].getClientRects();
    for (const r of rects) {
      const t = Math.round(r.top);
      let k = -1;
      for (let j = 0; j < out.length; j++) if (out[j].top === t) k = j;
      if (k < 0) out.push({ words: 1, left: r.left, right: r.right, top: t });
      else {
        const s = out[k];
        s.words++;
        if (r.left < s.left) s.left = r.left;
        if (r.right > s.right) s.right = r.right;
      }
    }
  }
  return out;
}
// Hostile text for text-wrap: balance: many space-separated words that each break only at a
// soft hyphen. It still wraps to a handful of lines, so the six-line limit does not stop the
// search from seeing thousands of break opportunities; laying it out must stay quick.
const hostile = document.getElementById("hostile")!;
const hostileWords: string[] = [];
for (let i = 0; i < 1200; i++) hostileWords.push("a\u00adb");
const hostileStart = performance.now();
hostile.textContent = hostileWords.join(" ");
void hostile.offsetHeight;
console.log("hostile=" + (performance.now() - hostileStart));

requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    const out: string[] = [];
    for (const id of ["w1", "b1", "w2", "b2", "w6", "b6", "w7", "b7",
      "wbr", "bbr", "wnl", "bnl", "wcl", "bcl", "wcl1", "bcl1", "wcl7", "bcl7",
      "w3", "p3", "w4", "p4",
      "n1", "n2", "n3", "n4", "m1", "m2", "m3", "j1", "h1", "h2", "h3", "h4", "h5", "h6", "h7",
      "shy0", "shy1"]) {
      const st = stats(id);
      const parts: string[] = [];
      for (const s of st) parts.push(s.words + ":" + (s.right - s.left).toFixed(1));
      out.push(id + "=" + parts.join(","));
    }
    for (const id of ["w1", "b1", "n1", "n2", "n3", "n4", "h1", "h2", "h3", "h4", "h5", "h6", "h7"]) {
      out.push("r" + id + "=" + box(id).getBoundingClientRect().top.toFixed(1) + "/" + box(id).getBoundingClientRect().height.toFixed(1));
    }
    for (const id of ["w1", "b1", "n1", "n2", "n3", "n4", "h1", "h2", "h3", "h4"]) {
      const cs = getComputedStyle(box(id));
      out.push("t" + id + "=" + cs.textWrap + "|" + cs.hyphens + "|" + cs.whiteSpace);
    }
    // The measured rows group their children's rects by the 20px line box their middle falls in,
    // since an inline-block and the text beside it don't share a top.
    for (const id of ["ba0", "ba1", "ai0", "ai1", "ai2"]) {
      const el = box(id);
      const top = el.getBoundingClientRect().top;
      const spans: number[][] = [];
      for (let i = 0; i < el.children.length; i++) {
        for (const r of el.children[i].getClientRects()) {
          if (r.width < 0.01) continue;
          const k = Math.floor((r.top + r.height / 2 - top) / 20);
          while (spans.length <= k) spans.push([]);
          spans[k].push(r.left, r.right);
        }
      }
      const parts: string[] = [];
      for (const sp of spans) {
        if (sp.length === 0) continue;
        let lo = sp[0];
        let hi = sp[0];
        for (const v of sp) {
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        parts.push((sp.length / 2) + ":" + (hi - lo).toFixed(1));
      }
      out.push(id + "=" + parts.join(","));
    }
    for (const id of ["qa", "qb", "r1", "r2", "r3", "rh"]) out.push(id + "=" + box(id).getBoundingClientRect().width.toFixed(1));
    // A word joiner adds no width, so a box and the text it joins sit side by side only when the
    // line break was not taken there: one non-empty rect per child, as left/right/top.
    for (const id of ["j1"]) {
      const el = box(id);
      const parts: string[] = [];
      for (let i = 0; i < el.children.length; i++) {
        const rects = el.children[i].getClientRects();
        for (let j = 0; j < rects.length; j++) {
          if (rects[j].width < 0.01) continue;
          parts.push(rects[j].left.toFixed(1) + ":" + rects[j].right.toFixed(1) + ":" + rects[j].top.toFixed(1));
          break;
        }
      }
      out.push("x" + id + "=" + parts.join(","));
    }
    console.log(out.join("\\n"));
  });
});
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-wrap-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
copyFileSync(join(FIXTURES, "inter-regular.ttf"), join(dir, "inter-regular.ttf"));
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame | frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
const img = decodePng(png);

interface Line {
  words: number;
  width: number;
}
const logged: Record<string, string> = {};
for (const line of r.stdout.split("\n")) {
  const m = /^([a-z0-9]+)=(.*)$/.exec(line.trim());
  if (m) logged[m[1]] = m[2];
}

/** The lines of a paragraph: their words, and the width from the first word to the last. */
function lines(id: string): Line[] {
  const text = logged[id] ?? "";
  return text.split(",").map((p) => {
    const [w, width] = p.split(":");
    return { words: Number(w), width: Number(width) };
  });
}
/** A paragraph's height, in line boxes of 20px. */
function lineCount(id: string): number {
  return Number((logged["r" + id] ?? "0/0").split("/")[1]) / 20;
}
function computed(id: string): string[] {
  return (logged["t" + id] ?? "").split("|");
}
/** The rects of a row's children (left, right, top): one per child, empty fragments left out. */
function childRects(id: string): number[][] {
  return (logged["x" + id] ?? "").split(",").filter((p) => p !== "").map((p) => p.split(":").map(Number));
}
const spread = (ls: Line[]): number => {
  let lo = Number.POSITIVE_INFINITY;
  let hi = 0;
  for (const l of ls) {
    if (l.width < lo) lo = l.width;
    if (l.width > hi) hi = l.width;
  }
  return hi - lo;
};
const same = (a: Line[], b: Line[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].words !== b[i].words || Math.abs(a[i].width - b[i].width) > 0.2) return false;
  }
  return true;
};

// The snapshot is taken at the display's backing scale, so one CSS pixel is `scale` image pixels.
const scale = img.w / 600;
/** The ink of one 50px band of a big row, in CSS pixels. */
function ink(id: string, line: number): { count: number; left: number; right: number } {
  const top = Math.round((Number((logged["r" + id] ?? "0/0").split("/")[0]) + line * 50) * scale);
  const bottom = Math.round((Number((logged["r" + id] ?? "0/0").split("/")[0]) + (line + 1) * 50) * scale);
  let count = 0;
  let left = img.w;
  let right = -1;
  for (let y = top; y < bottom && y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const o = (y * img.w + x) * img.bpp;
      if (img.rgba[o] >= 245 && img.rgba[o + 1] >= 245 && img.rgba[o + 2] >= 245) continue;
      count++;
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }
  return { count, left: left / scale, right: right / scale };
}
/** Whether a 40px row's 50px line box below the first holds any ink: a second line. */
const secondLine = (id: string): boolean => ink(id, 1).count > 0;

check("a balanced block keeps the number of lines it wraps to",
  lineCount("b1") === lineCount("w1") && lineCount("b2") === lineCount("w2"),
  `${lineCount("b1")} against ${lineCount("w1")}, and ${lineCount("b2")} against ${lineCount("w2")}`);
check("balance evens out the lines",
  spread(lines("b1")) < spread(lines("w1")) / 2,
  `balanced lines spread ${spread(lines("b1")).toFixed(1)}px, wrapped ones ${spread(lines("w1")).toFixed(1)}px`);
check("balance spreads the words over the lines",
  lines("b1")[0].words < lines("w1")[0].words && lines("b1")[1].words > lines("w1")[1].words,
  `${lines("b1").map((l) => l.words).join("/")} against ${lines("w1").map((l) => l.words).join("/")}`);
// Words of one width can only be evened out so far: the evenest three lines hold 6, 5 and 5
// of them, and the room the last line leaves is then exactly half the wrapped block's.
check("balance evens out a block of three lines too",
  spread(lines("b2")) <= spread(lines("w2")) / 2 && lines("b2").length === 3,
  `balanced ${lines("b2").map((l) => l.width.toFixed(0)).join("/")}, wrapped ${lines("w2").map((l) => l.width.toFixed(0)).join("/")}`);
check("a block of six lines is balanced",
  spread(lines("b6")) < spread(lines("w6")) && lines("b6").length === 6,
  `balanced ${lines("b6").map((l) => l.width.toFixed(0)).join("/")}, wrapped ${lines("w6").map((l) => l.width.toFixed(0)).join("/")}`);
check("a block of more than six lines is left as it wrapped",
  same(lines("b7"), lines("w7")) && lines("b7").length === 7,
  `${lines("b7").map((l) => l.width.toFixed(0)).join("/")} against ${lines("w7").map((l) => l.width.toFixed(0)).join("/")}`);

// A forced break ends the balance pass: Chrome balances the lines before the first break and
// leaves the groups after it as they wrapped. The `<br>` element also has a rect of its own on
// the line it ends, so the first group is checked by its widths, the second by its words.
check("a <br> leaves the lines before it balanced, as Chrome does",
  lines("bbr").length === lines("wbr").length &&
  lines("bbr")[0].words === 4 && lines("bbr")[0].width < lines("wbr")[0].width - 30 &&
  lines("bbr")[1].width > 100,
  `balanced ${lines("bbr").map((l) => l.words + ":" + l.width.toFixed(0)).join("/")}, wrapped ${lines("wbr").map((l) => l.words + ":" + l.width.toFixed(0)).join("/")}`);
check("and the segment after the forced break keeps the lines it wrapped to",
  same(lines("bbr").slice(2), lines("wbr").slice(2)),
  `${lines("bbr").slice(2).map((l) => l.words).join("/")} against ${lines("wbr").slice(2).map((l) => l.words).join("/")}`);
check("a preserved newline balances the segment before it too",
  lines("bnl").length === lines("wnl").length && lines("bnl")[0].words === 4 && lines("bnl")[1].words === 4,
  `${lines("bnl").map((l) => l.words).join("/")} against ${lines("wnl").map((l) => l.words).join("/")}`);
check("the lines after a preserved newline keep their wrap",
  same(lines("bnl").slice(2), lines("wnl").slice(2)),
  `${lines("bnl").slice(2).map((l) => l.words).join("/")} against ${lines("wnl").slice(2).map((l) => l.words).join("/")}`);

check("a clear break keeps the content after it",
  lines("bcl").length === lines("wcl").length &&
  lines("bcl")[0].words === 4 && lines("bcl")[2].words === lines("wcl")[2].words &&
  lines("bcl")[3].words === lines("wcl")[3].words,
  `balanced ${lines("bcl").map((l) => l.words).join("/")} against wrapped ${lines("wcl").map((l) => l.words).join("/")}`);

// A cleared break keeps the content after it in every wrap and fallback path, not only when the
// prefix balances to several lines: a one-line prefix that is left as it is, and a prefix past
// the six-line limit that falls back to natural wrapping, both must keep the wrapped lines.
const lineWords = (id: string): number[] => lines(id).map((line) => line.words);
check("a one-line prefix before a clear break keeps the content after it",
  JSON.stringify(lineWords("bcl1")) === JSON.stringify(lineWords("wcl1")),
  `balanced ${lineWords("bcl1").join("/")} against wrapped ${lineWords("wcl1").join("/")}`);
check("a long prefix that falls back to natural wrap keeps the content after a clear break",
  JSON.stringify(lineWords("bcl7")) === JSON.stringify(lineWords("wcl7")),
  `balanced ${lineWords("bcl7").join("/")} against wrapped ${lineWords("wcl7").join("/")}`);
check("many soft-hyphen opportunities stay fast", Number(logged["hostile"] ?? "9999") < 750, `${logged["hostile"]}ms`);

check("pretty moves the word before a lone last word down",
  lines("p3").length === lines("w3").length && lines("p3")[lines("p3").length - 1].words === 2 &&
  lines("w3")[lines("w3").length - 1].words === 1,
  `${lines("p3").map((l) => l.words).join("/")} against ${lines("w3").map((l) => l.words).join("/")}`);
check("pretty leaves a last line of two words alone",
  same(lines("p4"), lines("w4")),
  `${lines("p4").map((l) => l.words).join("/")} against ${lines("w4").map((l) => l.words).join("/")}`);

check("text-wrap: nowrap keeps the text on one line",
  lineCount("n1") === 1 && lineCount("n2") === 1,
  `${lineCount("n1")} and ${lineCount("n2")} lines`);
check("text-wrap computes to the mode and style it names",
  computed("w1")[0] === "wrap" && computed("b1")[0] === "balance" && computed("n1")[0] === "nowrap",
  [computed("w1")[0], computed("b1")[0], computed("n1")[0]].join(", "));
check("white-space: nowrap shows in the computed text-wrap, and a later white-space resets it",
  computed("n2")[0] === "nowrap" && computed("n3")[0] === "wrap" && lineCount("n3") > 1,
  `${computed("n2")[0]}, then ${computed("n3")[0]} over ${lineCount("n3")} lines`);
check("a balanced block that may not wrap says both",
  computed("n4")[0] === "nowrap balance" && lineCount("n4") === 1,
  `${computed("n4")[0]} over ${lineCount("n4")} lines`);
// A balanced block may take only the breaks the line breaker offers: `white-space: nowrap` keeps
// `aaaa bbbbbb` together, so the first line is as wide as that run and `ccc` wraps below it.
check("balance does not break at a space inside a nowrap run",
  lines("m1").length === 2 && lines("m1")[0].width > 90 && lines("m1")[1].width < 50,
  `${lines("m1").map((l) => l.width.toFixed(0)).join("/")}`);
// A space collapsed across an inline box edge is no break either: the nowrap run's first space
// wins over the normal-style space that opens the inner span, so `aaaa bbbbbb` stays one line.
// `text-wrap` inherits the same way, with the inner span's `wrap` resetting what the outer says.
for (const id of ["m2", "m3"]) {
  check(`${id}: balance does not break at a space collapsed across an inline box edge`,
    lines(id).length === 2 && lines(id)[0].width > 80 && lines(id)[1].width < 50,
    `${lines(id).map((l) => l.width.toFixed(0)).join("/")}`);
}
// A word joiner glues the atomic box to the word after it, and the balance search may take only
// the breaks the line breaker offers beside an atomic inline. The short word after the joined one
// gives the block a second natural line (`aaaa [box] bbbbbb`, then `i`), where the joiner holds the
// box and `bbbbbb` together past the box's edge; balancing may not end the first line there
// instead. The 45px box opens the second line, and the word it joins starts where the box ends,
// since the joiner takes no width.
const j1Rects = childRects("j1");
check("balance does not break at a word joiner beside an atomic inline",
  j1Rects.length === 4 && j1Rects[1][0] < 0.5 && Math.abs(j1Rects[2][0] - j1Rects[1][1]) < 0.5,
  j1Rects.map((r) => r.map((v) => v.toFixed(0)).join(":")).join(" | "));

// `word-break: break-all` lets a line start at any character, so a balanced block of one long
// word is cut where the two lines come out even, not where the first line runs out.
check("balance evens out a word broken by word-break: break-all",
  lines("ba1").length === 2 && lines("ba0").length === 2 &&
  spread(lines("ba1")) < spread(lines("ba0")) / 2 && spread(lines("ba1")) < 20,
  `balanced ${lines("ba1").map((l) => l.width.toFixed(0)).join("/")}, wrapped ${lines("ba0").map((l) => l.width.toFixed(0)).join("/")}`);
// A line may break before an atomic inline that directly follows text: the 20px box moves down
// to the word after it when that evens the lines out, so a block that wraps as text + box / text
// (80/50 or so in its 100px) balances to text / box + text (60/70 or so).
const qa = Number(logged["qa"] ?? "0");
const qb = Number(logged["qb"] ?? "0");
check("a wrapped block keeps the box beside the text before it",
  lines("ai0").length === 2 && Math.abs(lines("ai0")[0].width - (qa + 20)) < 1 &&
  Math.abs(lines("ai0")[1].width - qb) < 1,
  `${lines("ai0").map((l) => l.width.toFixed(1)).join("/")} for text ${qa}px, box 20px, text ${qb}px`);
check("balance breaks before an atomic inline that directly follows text",
  lines("ai1").length === 2 && Math.abs(lines("ai1")[0].width - qa) < 1 &&
  Math.abs(lines("ai1")[1].width - (20 + qb)) < 1,
  `${lines("ai1").map((l) => l.width.toFixed(1)).join("/")} for text ${qa}px, box 20px, text ${qb}px`);
// A soft hyphen that `hyphens: none` takes out leaves no text behind, so the break before the box
// stands as it does without it.
check("balance breaks before an atomic inline after a soft hyphen hyphens: none takes out",
  lines("ai2").length === 2 && Math.abs(lines("ai2")[0].width - qa) < 1 &&
  Math.abs(lines("ai2")[1].width - (20 + qb)) < 1,
  `${lines("ai2").map((l) => l.width.toFixed(1)).join("/")} for text ${qa}px, box 20px, text ${qb}px`);

check("a soft hyphen breaks the word when the line runs out",
  secondLine("h1"), "no second line");
check("hyphens: none takes the soft hyphen out and breaks nowhere",
  !secondLine("h2"), "the word broke anyway");
check("hyphens: auto breaks at the soft hyphen it finds",
  secondLine("h3"), "no second line");
check("hyphens computes to the keyword it was given",
  computed("h1")[1] === "manual" && computed("h2")[1] === "none" && computed("h3")[1] === "auto",
  [computed("h1")[1], computed("h2")[1], computed("h3")[1]].join(", "));
check("the break draws a mark past the letters it ends",
  ink("h1", 0).right > ink("h7", 0).right + 3,
  `the line ends at ${ink("h1", 0).right.toFixed(1)}px, \`hy\` alone at ${ink("h7", 0).right.toFixed(1)}px`);
check("the mark drawn is a hyphen",
  Math.abs(ink("h1", 0).right - ink("h6", 0).right) < 1.5,
  `${ink("h1", 0).right.toFixed(1)}px against a typed hyphen's ${ink("h6", 0).right.toFixed(1)}px`);
check("a soft hyphen that isn't needed draws nothing",
  !secondLine("h4") && Math.abs(ink("h4", 0).right - ink("h5", 0).right) < 1.5,
  `the word ends at ${ink("h4", 0).right.toFixed(1)}px with the soft hyphen, ${ink("h5", 0).right.toFixed(1)}px without`);

// A word whose only break opportunities are soft hyphens: the wrap fills the first line to the
// second hyphen and leaves `nnn` alone on the last one, and balancing breaks at the first hyphen
// instead so the two lines come out even. The line a taken break ends draws its mark, so each
// line is as wide as the reference spans for its letters plus the hyphen when it ends on one.
const [r1, r2, r3, rh] = ["r1", "r2", "r3", "rh"].map((id) => Number(logged[id] ?? "0"));
check("the wrap of a soft-hyphenated word leaves a short last line",
  lines("shy0").length === 2 && Math.abs(lines("shy0")[0].width - (r1 + rh + r2)) < 1 &&
  Math.abs(lines("shy0")[1].width - r3) < 1,
  `${lines("shy0").map((l) => l.width.toFixed(1)).join("/")} for ${r1.toFixed(1)}+${rh.toFixed(1)}+${r2.toFixed(1)} then ${r3.toFixed(1)}`);
check("balance breaks a word at an earlier soft hyphen to even the lines",
  lines("shy1").length === 2 && Math.abs(lines("shy1")[0].width - (r1 + rh)) < 1 &&
  Math.abs(lines("shy1")[1].width - (r2 + r3)) < 1,
  `balanced ${lines("shy1").map((l) => l.width.toFixed(1)).join("/")}, wrapped ${lines("shy0").map((l) => l.width.toFixed(1)).join("/")}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
