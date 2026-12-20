// A filter list needs no whitespace between its functions: `saturate(.45)contrast(.72)brightness(1.1)`
// (what a Tailwind 4 build writes) parses and applies exactly like the spaced form, and junk between
// functions is still rejected.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inflateSync } from "node:zlib";

interface Image {
  w: number;
  h: number;
  rgba: Uint8Array;
}

function decodePng(path: string): Image {
  const b = readFileSync(path);
  let i = 8;
  let w = 0;
  let h = 0;
  const idat: Buffer[] = [];
  while (i < b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString("ascii", i + 4, i + 8);
    const data = b.subarray(i + 8, i + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    }
    if (type === "IDAT") idat.push(data);
    i += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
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
  return { w, h, rgba: out };
}

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=270, height=80"><style>
  body { margin: 0; }
  .box { position: absolute; top: 0; width: 80px; height: 80px; background: #ff8000; }
  #adj { left: 0; filter: saturate(.45)contrast(.72)brightness(1.1); }
  #sp { left: 90px; filter: saturate(.45) contrast(.72) brightness(1.1); }
  #plain { left: 180px; }
  #junk { left: 0; top: 0; width: 1px; height: 1px; filter: saturate(.45)junk; }
  #bd { backdrop-filter: saturate(.45)contrast(.72); }
</style></head><body>
<div class="box" id="adj"></div><div class="box" id="sp"></div><div class="box" id="plain"></div><div id="junk"></div><div id="bd"></div>
<script>
  const f = (id: string): string => getComputedStyle(document.getElementById(id) as HTMLElement).filter;
  console.log("adj " + f("adj"));
  console.log("spaced " + f("sp"));
  console.log("junk " + f("junk"));
  console.log("backdrop " + getComputedStyle(document.getElementById("bd") as HTMLElement).backdropFilter);
</script>
</body></html>`;

const EXPECTED_LOG = [
  "adj saturate(0.45) contrast(0.72) brightness(1.1)",
  "spaced saturate(0.45) contrast(0.72) brightness(1.1)",
  "junk none",
  "backdrop saturate(0.45) contrast(0.72)",
];

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-filter-list-"));
writeFileSync(join(dir, "index.html"), PAGE);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const png = join(dir, "out.png");
const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png, NATIVE_STEPS: "frame" } });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
if (got.length === EXPECTED_LOG.length) {
  for (let i = 0; i < got.length; i++) check(EXPECTED_LOG[i], got[i] === EXPECTED_LOG[i], `got ${JSON.stringify(got[i])}`);
} else {
  check(`log lines (${EXPECTED_LOG.length})`, false, `got ${got.length}`);
}

// The pixel check: the adjacent list must be applied, so its box matches the spaced form's and
// differs from the unfiltered box.
const img = decodePng(png);
const at = (x: number, y: number): string => [0, 1, 2].map((k) => img.rgba[(y * img.w + x) * 4 + k]).join(",");
const adj = at(80, 80), sp = at(260, 80), plain = at(440, 80);
check(`pixels adj=${adj} spaced=${sp} plain=${plain}`, adj === sp && adj !== plain, `adj ${adj} spaced ${sp} plain ${plain}`);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
