// Stage A pixel diff on Windows: a page of solid rects renders through the D3D12 GPU rasterizer
// (NATIVE_GPU_RASTER=1) and through the host's own replay (0), and the two pictures must agree
// except on fractional edges, where the shared scene builder snaps to device pixels and Direct2D
// antialiases. The same page is the macOS `gpu-raster-rects` scene; when a macOS reference
// snapshot is committed beside this test, the GPU picture is also compared with it within the
// rasterizer's edge tolerance.
//
// The page holds a full-page fill, overlapping z-ordered boxes, fractional boxes, two nested
// axis-aligned overflow clips and a scrolled container. Every one is a solid fill or a scroll
// translation, so the D3D12 scene must report draws > 0 and fallbacks == 0.
//   node tests/gpu-d3d12-scene.ts

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { decodePng, encodePng } from "./png.ts";
import type { Image } from "./png.ts";

if (process.platform !== "win32") {
  console.log("ok   skipped: the D3D12 scene path is Windows only");
  console.log("\nall passed");
  process.exit(0);
}

const W = 320, H = 240;
const PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=${W}, height=${H}">
<style>
html, body { margin: 0; width: ${W}px; height: ${H}px; background: #fdfdfd; }
.box { position: absolute; }
.clip { position: absolute; overflow: hidden; }
</style></head><body>
<div class="box" style="left:0;top:0;width:${W}px;height:${H}px;background:#eef2f7"></div>
<div class="box" style="left:16px;top:16px;width:120px;height:80px;background:#1d4ed8"></div>
<div class="box" style="left:96px;top:56px;width:90px;height:70px;background:#dc2626"></div>
<div class="box" style="left:120px;top:30px;width:60px;height:120px;background:#16a34a"></div>
<div class="box" style="left:211.4px;top:31.6px;width:40.3px;height:23.7px;background:#7c3aed"></div>
<div class="box" style="left:24px;top:118px;width:80px;height:60px;background:#f59e0b"></div>
<div class="box" style="left:44px;top:138px;width:80px;height:60px;background:rgba(30,64,175,0.5)"></div>
<div class="clip" style="left:196px;top:88px;width:96px;height:72px">
  <div class="box" style="left:-18px;top:-12px;width:70px;height:54px;background:#db2777"></div>
  <div class="clip" style="left:40px;top:20px;width:40px;height:34px">
    <div class="box" style="left:-14px;top:-9px;width:70px;height:50px;background:#0891b2"></div>
    <div class="box" style="left:20px;top:16px;width:60px;height:40px;background:#4d7c0f"></div>
  </div>
</div>
<div class="clip" id="scroller" style="left:20px;top:150px;width:140px;height:70px">
  <div style="position:absolute;left:0;top:0;width:140px;height:220px;background:#f1f5f9"></div>
  <div class="box" style="left:6px;top:4px;width:110px;height:26px;background:#be123c"></div>
  <div class="box" style="left:10px;top:40px;width:90px;height:30px;background:#0f766e"></div>
  <div class="box" style="left:14px;top:82px;width:100px;height:34px;background:#a16207"></div>
  <div class="box" style="left:8px;top:126px;width:80px;height:28px;background:#4338ca"></div>
</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const s = document.getElementById("scroller") as HTMLElement;
s.scrollTop = 13;
`;

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

const root = mkdtempSync(join(tmpdir(), "native-gpu-d3d12-scene-"));
const page = join(root, "rects");
mkdirSync(page, { recursive: true });
writeFileSync(join(page, "index.html"), PAGE);
writeFileSync(join(page, "app.ts"), SCRIPT);
const exe = join(page, "app");
const build = spawnSync(process.execPath, ["compiler/cli.ts", "build", page, "-o", exe], {
  encoding: "utf8",
  timeout: 1500000,
});
ok("the rect page builds", build.status === 0, ((build.stdout ?? "") + (build.stderr ?? "")).slice(-800));
if (build.status !== 0) process.exit(1);

/** `plain` takes the direct replay snapshot (NATIVE_SNAPSHOT); otherwise the composited one, which
 *  is the path the GPU scene replaces. */
function snapshot(bin: string, name: string, gpu: boolean, plain = false): { image: Image; stderr: string } {
  const out = join(root, `${name}.png`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NATIVE_GPU_RASTER: gpu ? "1" : "0",
    NATIVE_GPU_RASTER_STATS: gpu ? "1" : "0",
    NATIVE_COMPOSITOR_LIVE: "1",
    NATIVE_DAMAGE: "0",
  };
  if (plain) env.NATIVE_SNAPSHOT = out;
  else env.NATIVE_SNAPSHOT_COMPOSITED = out;
  const run = spawnSync(bin + ".exe", [], { encoding: "utf8", timeout: 300000, env });
  if (run.status !== 0 || !existsSync(out)) {
    throw new Error(`render failed (${name})\n${(run.stderr ?? "").slice(-2000)}`);
  }
  return { image: decodePng(out), stderr: run.stderr ?? "" };
}

const off = snapshot(exe, "rect-off", false);
const on = snapshot(exe, "rect-on", true);
// The direct replay is what the GPU scene draws instead of; the composited path (off) is only
// read for the stats line. Fractional boxes are snapped to device pixels by the shared scene
// builder (as macOS's replay does) while Direct2D antialiases their edges, so the comparison
// allows a rasterizer's edge coverage and requires the rest of the page to be identical.
const replay = snapshot(exe, "rect-replay", false, true);
ok("both paths render the same size", replay.image.w === on.image.w && replay.image.h === on.image.h,
   `${replay.image.w}x${replay.image.h} vs ${on.image.w}x${on.image.h}`);

function compare(a: Image, b: Image): { differing: number; max: number; average: number; count: number } {
  const count = a.w * a.h;
  let differing = 0, max = 0, sum = 0;
  for (let i = 0; i < Math.min(a.rgba.length, b.rgba.length); i += 4) {
    let worst = 0;
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(a.rgba[i + c] - b.rgba[i + c]));
    if (worst !== 0) differing++;
    if (worst > max) max = worst;
    sum += worst;
  }
  return { differing, max, average: sum / Math.max(1, count), count };
}

function reportScene(label: string, replay: Image, on: Image): void {
  const d = compare(replay, on);
  console.log(`# ${label}: ${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
  ok(`the D3D12 scene matches the D2D replay except on fractional edges (${label})`,
     d.differing <= d.count / 200 && d.max <= 96 && d.average <= 0.5,
     `${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
}

reportScene("rects", replay.image, on.image);

let draws = 0, instances = 0, fallbacks = 0;
for (const m of on.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
  draws += Number(m[1]);
  instances += Number(m[2]);
  fallbacks += Number(m[3]);
}
console.log(`# stats: draws=${draws} instances=${instances} fallbacks=${fallbacks}`);
ok("the D3D12 scene drew the rect page", draws > 0 && instances > 0, `${draws} draws, ${instances} instances`);
ok("no chunk needed the fallback", fallbacks === 0, `${fallbacks} fallback spans`);
ok("the flag-off path does not run the GPU rasterizer", !/gpu_raster:/.test(off.stderr));

// --- an image chunk: the decoded WIC PBGRA bytes upload straight into a D3D12 BGRA8 texture ---
{
  const imgPage = join(root, "image");
  mkdirSync(imgPage, { recursive: true });
  const size = 64;
  writeFileSync(join(imgPage, "checker.png"), encodePng(size, size, (x, y) => {
    const light = (((x >> 3) + (y >> 3)) & 1) === 0;
    return light ? [220, 40, 40, 255] : [40, 80, 220, 255];
  }));
  writeFileSync(join(imgPage, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=200, height=160">
<style>html, body { margin: 0; width: 200px; height: 160px; background: #ffffff; }</style>
</head><body>
<div style="position:absolute;left:0;top:0;width:200px;height:160px;background:#f3f4f6"></div>
<img src="checker.png" style="position:absolute;left:32px;top:24px;width:${size}px;height:${size}px;image-rendering:pixelated">
</body></html>`);
  writeFileSync(join(imgPage, "app.ts"), "");
  const imgExe = join(imgPage, "app");
  const imgBuild = spawnSync(process.execPath, ["compiler/cli.ts", "build", imgPage, "-o", imgExe], {
    encoding: "utf8", timeout: 1500000,
  });
  ok("the image page builds", imgBuild.status === 0, ((imgBuild.stdout ?? "") + (imgBuild.stderr ?? "")).slice(-800));
  if (imgBuild.status === 0) {
    const imgOn = snapshot(imgExe, "image-on", true);
    const imgReplay = snapshot(imgExe, "image-replay", false, true);
    ok("both image paths render the same size",
       imgReplay.image.w === imgOn.image.w && imgReplay.image.h === imgOn.image.h,
       `${imgReplay.image.w}x${imgReplay.image.h} vs ${imgOn.image.w}x${imgOn.image.h}`);
    const d = compare(imgReplay.image, imgOn.image);
    console.log(`# image: ${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
    ok("an unscaled integer-positioned image is pixel-identical on the GPU", d.differing === 0,
       `${d.differing}/${d.count} pixels differ, max ${d.max}/255`);
    let imgDraws = 0, imgFallbacks = 0;
    for (const m of imgOn.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
      imgDraws += Number(m[1]);
      imgFallbacks += Number(m[3]);
    }
    ok("the D3D12 scene drew the image with no fallback", imgDraws > 0 && imgFallbacks === 0,
       `${imgDraws} draws, ${imgFallbacks} fallback spans`);

    // A decoded image whose CPU pixels were not kept can only be drawn by the host's raster: the
    // frame must decline rather than omit the picture. The seam frees the retained pixels.
    process.env.NATIVE_GPU_DROP_IMAGE_PIXELS = "1";
    try {
      const droppedOff = snapshot(imgExe, "image-dropped-off", false);
      const droppedOn = snapshot(imgExe, "image-dropped-on", true);
      const dd = compare(droppedOff.image, droppedOn.image);
      console.log(`# image without pixels: ${dd.differing}/${dd.count} pixels differ, max ${dd.max}/255`);
      ok("an image whose pixels were not kept is replayed, not omitted", dd.differing === 0,
         `${dd.differing}/${dd.count} pixels differ, max ${dd.max}/255`);
      ok("the missing pixels declined the frame",
         /an image texture failed, replaying the frame/.test(droppedOn.stderr),
         droppedOn.stderr.split("\n").filter((l) => l.includes("gpu_raster")).slice(-2).join(" | "));
    } finally {
      delete process.env.NATIVE_GPU_DROP_IMAGE_PIXELS;
    }
  }
}

// --- more images than the D3D12 texture table holds ---
// The 257th decoded image cannot get a texture. The scene answers -1 for it, which on its own
// would omit the picture; the frame must decline to the host's replay instead, so the flag-on
// snapshot is the same picture as the flag-off compositor.
{
  const manyPage = join(root, "many");
  mkdirSync(manyPage, { recursive: true });
  let tags = "";
  for (let i = 0; i < 257; i++) {
    const shade = 40 + (i % 6) * 30;
    writeFileSync(join(manyPage, `i${i}.png`), encodePng(4, 4, () => [shade, 255 - shade, (i * 37) % 255, 255]));
    const x = 2 + (i % 25) * 8, y = 2 + Math.floor(i / 25) * 14;
    tags += `<img src="i${i}.png" style="position:absolute;left:${x}px;top:${y}px;width:4px;height:4px;image-rendering:pixelated">`;
  }
  writeFileSync(join(manyPage, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=200, height=160">
<style>html, body { margin: 0; width: 200px; height: 160px; background: #ffffff; }</style>
</head><body>${tags}</body></html>`);
  writeFileSync(join(manyPage, "app.ts"), "");
  const manyExe = join(manyPage, "app");
  const manyBuild = spawnSync(process.execPath, ["compiler/cli.ts", "build", manyPage, "-o", manyExe], {
    encoding: "utf8", timeout: 1500000,
  });
  ok("the many-images page builds", manyBuild.status === 0, ((manyBuild.stdout ?? "") + (manyBuild.stderr ?? "")).slice(-800));
  if (manyBuild.status === 0) {
    const manyOff = snapshot(manyExe, "many-off", false);
    const manyOn = snapshot(manyExe, "many-on", true);
    ok("both many-images paths render the same size",
       manyOff.image.w === manyOn.image.w && manyOff.image.h === manyOn.image.h,
       `${manyOff.image.w}x${manyOff.image.h} vs ${manyOn.image.w}x${manyOn.image.h}`);
    const d = compare(manyOff.image, manyOn.image);
    console.log(`# many images: ${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
    ok("a picture whose texture cannot be made is replayed, not omitted", d.differing === 0,
       `${d.differing}/${d.count} pixels differ, max ${d.max}/255`);
    ok("the texture-table limit declined the frame",
       /an image texture failed, replaying the frame/.test(manyOn.stderr),
       manyOn.stderr.split("\n").filter((l) => l.includes("gpu_raster")).slice(-2).join(" | "));
  }
}

// --- a chunk the scene cannot lower: text is rastered by the host and placed as a span ---
// Windows has no glyph pipelines yet, so a text chunk declines. The fallback raster hook draws it
// with Direct2D into a cached texture and the scene places it as an image; the frame stays on the
// GPU instead of replaying whole, and the picture is the replay's.
{
  const textPage = join(root, "text");
  mkdirSync(textPage, { recursive: true });
  writeFileSync(join(textPage, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=240, height=120">
<style>html, body { margin: 0; width: 240px; height: 120px; background: #ffffff; }
span { position: absolute; font-family: sans-serif; }</style></head><body>
<div style="position:absolute;left:0;top:0;width:240px;height:120px;background:#f8fafc"></div>
<span style="left:12px;top:16px;font-size:18px;color:#0f172a">Fallback span text</span>
<span style="left:12px;top:48px;font-size:14px;color:#b91c1c">second line, smaller</span>
</body></html>`);
  writeFileSync(join(textPage, "app.ts"), "");
  const textExe = join(textPage, "app");
  const textBuild = spawnSync(process.execPath, ["compiler/cli.ts", "build", textPage, "-o", textExe], {
    encoding: "utf8", timeout: 1500000,
  });
  ok("the text page builds", textBuild.status === 0, ((textBuild.stdout ?? "") + (textBuild.stderr ?? "")).slice(-800));
  if (textBuild.status === 0) {
    const textOn = snapshot(textExe, "text-on", true);
    const textReplay = snapshot(textExe, "text-replay", false, true);
    ok("both text paths render the same size",
       textReplay.image.w === textOn.image.w && textReplay.image.h === textOn.image.h,
       `${textReplay.image.w}x${textReplay.image.h} vs ${textOn.image.w}x${textOn.image.h}`);
    const d = compare(textReplay.image, textOn.image);
    console.log(`# text span: ${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
    ok("a text chunk is rastered by the host and stays on the GPU frame",
       d.differing <= d.count / 200 && d.max <= 96 && d.average <= 0.5,
       `${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
    let spanDraws = 0, spanFallbacks = 0;
    for (const m of textOn.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+)/g)) {
      spanDraws = Math.max(spanDraws, Number(m[1]));
      spanFallbacks = Math.max(spanFallbacks, Number(m[3]));
    }
    ok("the text page was drawn on the GPU with a fallback span", spanDraws > 0 && spanFallbacks > 0,
       `${spanDraws} draws, ${spanFallbacks} fallback spans`);
    ok("the text page did not replay whole", !/the scene build declined/.test(textOn.stderr),
       textOn.stderr.split("\n").filter((l) => l.includes("gpu_raster")).slice(-3).join(" | "));
  }
}

// --- two overlapping chunks whose clips share a box and a radius but not their corners ---
// The span key carries each clip's box and its largest radius; the corners it cuts are a per-corner
// set beside it. Two chunks with the same commands, the same clip box and the same largest radius,
// one rounded on all four corners and one square on top, are the same key without them: the later
// chunk is handed the earlier one's raster and paints its corners.
{
  const cornersPage = join(root, "clip-corners");
  mkdirSync(cornersPage, { recursive: true });
  const card = `<span class="card" style="left:0;top:0">Corner text in a rounded clip</span>`;
  writeFileSync(join(cornersPage, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=240, height=160">
<style>html, body { margin: 0; width: 240px; height: 160px; background: #ffffff; }
.clip { position: absolute; left: 32px; top: 48px; width: 96px; height: 72px; overflow: hidden; }
.a { border-radius: 12px; }
.b { border-radius: 12px 12px 0 0; }
.card { position: absolute; width: 96px; height: 72px; background: #1d4ed8; color: #ffffff;
        font-family: sans-serif; font-size: 11px; line-height: 14px; }</style></head><body>
<div class="clip a">${card}</div>
<div class="clip b">${card}</div>
</body></html>`);
  writeFileSync(join(cornersPage, "app.ts"), "");
  const cornersExe = join(cornersPage, "app");
  const cornersBuild = spawnSync(process.execPath, ["compiler/cli.ts", "build", cornersPage, "-o", cornersExe], {
    encoding: "utf8", timeout: 1500000,
  });
  ok("the clip-corners page builds", cornersBuild.status === 0,
     ((cornersBuild.stdout ?? "") + (cornersBuild.stderr ?? "")).slice(-800));
  if (cornersBuild.status === 0) {
    const cornersOn = snapshot(cornersExe, "clip-corners-on", true);
    const cornersReplay = snapshot(cornersExe, "clip-corners-replay", false, true);
    ok("both clip-corners paths render the same size",
       cornersReplay.image.w === cornersOn.image.w && cornersReplay.image.h === cornersOn.image.h);
    const d = compare(cornersReplay.image, cornersOn.image);
    console.log(`# clip corners: ${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
    ok("a clip's own corners decide its raster, not another clip's",
       d.differing <= d.count / 200 && d.max <= 96 && d.average <= 0.5,
       `${d.differing}/${d.count} pixels differ, max ${d.max}/255, mean ${d.average.toFixed(3)}`);
    let cornerUploads = 0;
    for (const m of cornersOn.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+) fallback_uploads=(\d+)/g)) {
      cornerUploads = Math.max(cornerUploads, Number(m[4]));
    }
    ok("each chunk's clip corners get their own span", cornerUploads >= 2,
       `${cornerUploads} uploads`);
  }
}

// --- scrolling a viewport-sized text chunk, frame after frame ---
// The span clamps to the frame, so its region does not move when the scroller scrolls; the span
// key must change with the translation or the next frame reuses the picture from before the
// scroll. The app scrolls itself twice while its window runs; the fallback cache must upload a
// new span after each.
if (process.platform === "win32") {
  const scrollPage = join(root, "scroll");
  mkdirSync(scrollPage, { recursive: true });
  let lines = "";
  for (let i = 0; i < 12; i++) {
    lines += `<span style="position:absolute;left:8px;top:${i * 40 + 8}px;font-size:16px;color:#0f172a">scrolled line ${i}</span>`;
  }
  writeFileSync(join(scrollPage, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=200, height=120">
<style>html, body { margin: 0; width: 200px; height: 120px; background: #ffffff; }
#s { position: absolute; left: 0; top: 0; width: 200px; height: 120px; overflow: hidden; }
#c { position: absolute; left: 0; top: 0; width: 200px; height: 480px; background: #ffffff; }</style>
</head><body><div id="s"><div id="c">${lines}</div></div></body></html>`);
  writeFileSync(join(scrollPage, "app.ts"), `const s = document.getElementById("s") as HTMLElement;
setTimeout(() => { s.scrollTop = 40; }, 150);
setTimeout(() => { s.scrollTop = 90; }, 400);
`);
  const scrollExe = join(scrollPage, "app");
  const scrollBuild = spawnSync(process.execPath, ["compiler/cli.ts", "build", scrollPage, "-o", scrollExe], {
    encoding: "utf8", timeout: 1500000,
  });
  ok("the scroll page builds", scrollBuild.status === 0, ((scrollBuild.stdout ?? "") + (scrollBuild.stderr ?? "")).slice(-800));
  if (scrollBuild.status === 0 && process.env.CI === undefined) {
    const out = await new Promise<string>((resolve) => {
      const child = spawn(scrollExe + ".exe", [], {
        env: { ...process.env, NATIVE_GPU_RASTER: "1", NATIVE_GPU_RASTER_STATS: "1" },
      });
      let log = "";
      child.stderr.on("data", (d) => { log += d; });
      child.stdout.on("data", (d) => { log += d; });
      setTimeout(() => {
        child.kill();
        setTimeout(() => resolve(log), 250);
      }, 1500);
    });
    const frames = [...out.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+) fallback_uploads=(\d+)/g)];
    const last = frames[frames.length - 1];
    console.log(`# scroll window: ${frames.length} GPU frames, last ${last === undefined ? "-" : last.slice(1).join("/")}`);
    ok("a scrolled text chunk uploads a span per scroll step",
       last !== undefined && Number(last[3]) > 0 && Number(last[4]) >= 2,
       last === undefined ? "no GPU frame" : `fallbacks=${last[3]} uploads=${last[4]}`);
  }
}

// --- two overlapping canvases whose scripts have drawn the same number of times ---
// A canvas is a fallback span whose pixels no command in the list records, and the span key mixes
// how often the canvas's own GL calls have drawn into it. Two canvases at the same device box with
// the same count are otherwise the same key, and the second one is handed the first one's raster:
// the top canvas then shows the bottom canvas's pixels.
{
  const canvasPage = join(root, "canvases");
  mkdirSync(canvasPage, { recursive: true });
  writeFileSync(join(canvasPage, "index.html"), `<!doctype html>
<html><head><meta charset="utf-8">
<meta name="native-window" content="width=240, height=160">
<style>html, body { margin: 0; width: 240px; height: 160px; background: #ffffff; }
.layer { position: absolute; left: 32px; top: 48px; width: 96px; height: 72px; overflow: hidden; }
canvas { display: block; width: 96px; height: 72px; }</style></head><body>
<div class="layer"><canvas id="a" width="96" height="72"></canvas></div>
<div class="layer"><canvas id="b" width="96" height="72"></canvas></div>
<script src="app.ts"></script>
</body></html>`);
  writeFileSync(join(canvasPage, "app.ts"), `function paint(id: string, r: number, g: number, b: number): WebGL2RenderingContext | null {
  const el = document.getElementById(id) as HTMLCanvasElement;
  const gl = el.getContext("webgl2") as WebGL2RenderingContext | null;
  if (gl === null) console.log("probe webgl=null " + id);
  else {
    gl.clearColor(r, g, b, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.finish();
  }
  return gl;
}
const bottom = paint("a", 0.85, 0.15, 0.15);
const top = paint("b", 0.15, 0.25, 0.85);
console.log("probe canvases=" + (bottom !== null) + "," + (top !== null));
`);
  const canvasExe = join(canvasPage, "app");
  const canvasBuild = spawnSync(process.execPath, ["compiler/cli.ts", "build", canvasPage, "-o", canvasExe], {
    encoding: "utf8", timeout: 1500000,
  });
  ok("the canvases page builds", canvasBuild.status === 0, ((canvasBuild.stdout ?? "") + (canvasBuild.stderr ?? "")).slice(-800));
  if (canvasBuild.status !== 0) {
    // the rest of the file still reports
  } else {
    const canvasOn = snapshot(canvasExe, "canvases-on", true);
    const canvasOff = snapshot(canvasExe, "canvases-off", false);
    const box = { x: 32, y: 48, w: 96, h: 72 };
    let worst = 0, differing = 0, sum = 0;
    for (let y = box.y; y < box.y + box.h; y++) {
      for (let x = box.x; x < box.x + box.w; x++) {
        if (y >= canvasOn.image.h || x >= canvasOn.image.w || y >= canvasOff.image.h || x >= canvasOff.image.w) continue;
        const i = (y * canvasOn.image.w + x) * 4;
        const j = (y * canvasOff.image.w + x) * 4;
        let pixel = 0;
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(canvasOn.image.rgba[i + c] - canvasOff.image.rgba[j + c]);
          sum += d;
          if (d > pixel) pixel = d;
        }
        if (pixel > 0) differing++;
        if (pixel > worst) worst = pixel;
      }
    }
    const count = box.w * box.h;
    console.log(`# canvases: ${differing}/${count} pixels differ, max ${worst}/255, mean ${(sum / (3 * count)).toFixed(3)}`);
    ok("two overlapping canvases each draw their own pixels on the GPU",
       differing === 0, `${differing}/${count} pixels differ, max ${worst}/255`);
    let canvasFrames = 0, canvasUploads = 0;
    for (const m of canvasOn.stderr.matchAll(/gpu_raster: draws=(\d+) instances=(\d+) fallbacks=(\d+) fallback_uploads=(\d+)/g)) {
      canvasFrames++;
      canvasUploads = Math.max(canvasUploads, Number(m[4]));
    }
    ok("the canvases were rastered into spans on the GPU",
       canvasFrames > 0 && canvasUploads >= 1,
       `${canvasFrames} GPU frames, ${canvasUploads} uploads`);
  }
}

// The macOS reference snapshot, generated by the macOS gpu-raster-rects scene on macos-26-a.
// Edges are AA'd differently by CoreGraphics and D3D12, so only the edge tolerance is compared.
const reference = join(import.meta.dirname, "gpu-raster", "rects", "macos-on.png");
if (existsSync(reference)) {
  const ref = decodePng(reference);
  let edge = 0, edgeMax = 0;
  const w = Math.min(ref.w, on.image.w), h = Math.min(ref.h, on.image.h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * ref.w + x) * 4, j = (y * on.image.w + x) * 4;
      let worst = 0;
      for (let c = 0; c < 4; c++) worst = Math.max(worst, Math.abs(ref.rgba[i + c] - on.image.rgba[j + c]));
      if (worst > 2) edge++;
      if (worst > edgeMax) edgeMax = worst;
    }
  }
  ok("the D3D12 scene matches the macOS reference", ref.w === on.image.w && ref.h === on.image.h && edge === 0,
     `${ref.w}x${ref.h} vs ${on.image.w}x${on.image.h}, ${edge} pixels over 2/255, max ${edgeMax}/255`);
} else {
  console.log("ok   skipped the macOS reference comparison: tests/gpu-raster/rects/macos-on.png is not committed");
}

if (process.env.GPU_RASTER_KEEP !== undefined && process.env.GPU_RASTER_KEEP !== "0") {
  const keep = process.env.GPU_RASTER_KEEP_DIR ?? join(homedir(), ".native-gpu-raster-keep");
  mkdirSync(keep, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(keep, "d3d12-run-"));
  writeFileSync(join(dir, "off.png"), readFileSync(join(root, "off.png")));
  writeFileSync(join(dir, "on.png"), readFileSync(join(root, "on.png")));
  console.log(`# kept ${dir}/{off,on}.png`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
