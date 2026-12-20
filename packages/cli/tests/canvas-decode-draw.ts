// Images decoded then drawn at once: several <img> elements are awaited one after another with
// decode(), and each is drawn into a canvas on the same turn the promise resolves. Chromium draws
// every one; a host that decodes on a thread of its own once drew only the first, because decode()
// resolved on the host's ready flag before the element's own load had made it drawable, and
// drawImage of an element with no decoded id paints nothing (naturalWidth 0, complete false).
// A host that decodes on the calling thread settles every element before the script runs, so this
// only shows on one of those — it must pass on all of them.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { encodePng } from "./png.ts";

// Two 768x512 frames and three 1536x1024 ones, each a colour of its own with enough noise that the
// decoder does real work (a flat fill decodes too fast to race).
const IMAGES: Array<{ w: number; h: number; rgb: number[] }> = [
  { w: 768, h: 512, rgb: [190, 60, 40] },
  { w: 1536, h: 1024, rgb: [40, 150, 70] },
  { w: 1536, h: 1024, rgb: [50, 70, 190] },
  { w: 768, h: 512, rgb: [200, 170, 30] },
  { w: 1536, h: 1024, rgb: [150, 40, 170] },
];

const imgs = IMAGES.map((_, i) => `<img id="i${i}" src="img${i}.png" alt="" hidden>`).join("");
const canvases = IMAGES.map((_, i) => `<canvas id="c${i}" width="240" height="160"></canvas>`).join("");

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=800, height=600"><style>
body { margin: 0; background: #19191a; }
canvas { display: inline-block; width: 120px; height: 80px; margin: 2px; }
</style></head><body>
${canvases}<canvas id="src" width="240" height="160"></canvas>
${imgs}
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
function look(canvas: HTMLCanvasElement): string {
  const px = canvas.getContext("2d")!.getImageData(120, 80, 1, 1).data;
  return px[3] + " " + px[0] + "," + px[1] + "," + px[2];
}
async function run(): Promise<void> {
  // The host's decoders finish on threads of their own, and an element's load arrives with the
  // page's next poll. Asking for the pixels after that gap — a frame later, or after the page's
  // own work — is the state the race lived in; the wait holds it still with no poll in between,
  // so the contract is checked rather than raced for.
  await new Promise<void>((resolve) => { setTimeout(() => resolve(), 1200); });
  for (let i = 0; i < ${IMAGES.length}; i++) {
    const image = document.getElementById("i" + i) as HTMLImageElement;
    await image.decode();
    const canvas = document.getElementById("c" + i) as HTMLCanvasElement;
    canvas.getContext("2d")!.drawImage(image, 0, 0, 240, 160);
    console.log("row " + i + " " + image.naturalWidth + " " + image.naturalHeight + " " + image.complete + " " + look(canvas));
  }
  // A source rect into a scaled destination rect, the way a viewer draws a crop. The picture is
  // on the element now, so it draws on this turn.
  const big = document.getElementById("i1") as HTMLImageElement;
  const src = document.getElementById("src") as HTMLCanvasElement;
  src.getContext("2d")!.drawImage(big, 0, 0, 1536, 1024, 0, 0, 240, 160);
  console.log("src " + look(src));
}
run();
`;

const dir = mkdtempSync(join(tmpdir(), "native-decode-draw-"));
for (let i = 0; i < IMAGES.length; i++) {
  const { w, h, rgb } = IMAGES[i];
  let seed = 1234 + i;
  const rnd = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const png = encodePng(w, h, (x, y) => {
    const d = ((x * 7 + y * 13) % 61) - 30 + (rnd() - 0.5) * 40;
    const c = (v: number): number => Math.max(0, Math.min(255, Math.round(v + d)));
    return [c(rgb[0]), c(rgb[1]), c(rgb[2]), 255];
  });
  writeFileSync(join(dir, `img${i}.png`), png);
}
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

// The page's own wait outlasts the decodes, so its rows are printed before this wait ends; the
// frames after it are a headless run's turns, for anything the page leaves pending.
const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "wait 2500 | frame 0 | frame 16 | frame 32" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const lines = r.stdout.split("\n").filter((l) => l !== "");
const rows = lines.filter((l) => l.startsWith("row "));
check(`printed a row per image (${IMAGES.length})`, rows.length === IMAGES.length, `got ${rows.length}`);

for (let i = 0; i < IMAGES.length; i++) {
  const row = rows.find((l) => l.split(" ")[1] === String(i));
  const spec = IMAGES[i];
  if (row === undefined) {
    check(`row ${i} drawn`, false, "no row");
    continue;
  }
  const [, , nw, nh, complete, alpha, rgb] = row.split(" ");
  check(`row ${i} natural size ${spec.w}x${spec.h}`, Number(nw) === spec.w && Number(nh) === spec.h, `got ${nw}x${nh}`);
  check(`row ${i} complete`, complete === "true", `got ${complete}`);
  check(`row ${i} painted (alpha 255)`, alpha === "255", `got alpha ${alpha}`);
  const got = rgb.split(",").map(Number);
  const far = Math.max(...got.map((v, c) => Math.abs(v - spec.rgb[c])));
  check(`row ${i} has the image's colour (within 48)`, far <= 48, `got ${rgb}, expected about ${spec.rgb.join(",")}`);
}

const srcLine = lines.find((l) => l.startsWith("src "));
check("a source-rect draw right after decode paints", srcLine !== undefined && srcLine.startsWith("src 255 "),
  srcLine === undefined ? "no line" : srcLine);
if (srcLine !== undefined) {
  const got = srcLine.slice(4).split(" ")[1].split(",").map(Number);
  const far = Math.max(...got.map((v, c) => Math.abs(v - IMAGES[1].rgb[c])));
  check("the source-rect draw has the image's colour (within 48)", far <= 48, `got ${got.join(",")}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
