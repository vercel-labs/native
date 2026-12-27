// The Stage E media page and its fixture image. The same page is rendered by the app
// (flag off and flag on) and by Chrome for the reference screenshot.
//
// 240x270 CSS px at 2x: gradients top, images middle (1:1, pixelated, scaled, border-image
// slices), a 2D canvas and a WebGL canvas at the bottom.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from "../png.ts";

export const W = 240, H = 270;
export const IMG_W = 128, IMG_H = 96;

/** The fixture: smooth waves with a soft translucent disc, so a scaled draw has no hard edge. */
export function mediaPixel(x: number, y: number): number[] {
  const fx = x / (IMG_W - 1), fy = y / (IMG_H - 1);
  let r = Math.trunc(127.5 + 110 * Math.sin(fx * 3 * Math.PI));
  let g = Math.trunc(127.5 + 110 * Math.cos(fy * 2 * Math.PI + fx));
  let b = Math.trunc(255 * fx * (0.35 + 0.65 * fy));
  const dx = (x - 96) / 22, dy = (y - 32) / 22;
  const d2 = dx * dx + dy * dy;
  if (d2 < 1) {
    const a = 0.6 * (1 - d2);
    r = Math.round(r * (1 - a) + 220 * a);
    g = Math.round(g * (1 - a) + 20 * a);
    b = Math.round(b * (1 - a) + 90 * a);
    return [r, g, b, Math.round(255 * (1 - a * 0.5))];
  }
  return [r, g, b, 255];
}

const START = `<!doctype html>
<html><head><meta name="native-window" content="width=${W}, height=${H}"><style>
body { margin: 0; background: #ffffff; }
.g { position: absolute; width: 100px; height: 60px; }
#g1 { left: 10px; top: 10px; background: linear-gradient(90deg, #ff0000, #00ff00 25%, #0000ff 50%, #ffff00 75%, #ff00ff); }
#g2 { left: 120px; top: 10px; background: radial-gradient(40px 30px at 50% 50%, #ff0000, #0000ff); }
#g3 { left: 10px; top: 80px; background: conic-gradient(from 30deg, #ff0000, #ffff00, #00ff00, #0000ff, #ff0000); }
#g4 { left: 120px; top: 80px; background: linear-gradient(#000000 0 50%, #ffffff 50% 100%); }
img, canvas { position: absolute; }
#i1 { left: 10px; top: 150px; width: 64px; height: 48px; }
#i2 { left: 84px; top: 150px; width: 64px; height: 48px; image-rendering: pixelated; }
#i3 { left: 158px; top: 150px; width: 80px; height: 60px; }
#i4 { position: absolute; left: 10px; top: 210px; width: 64px; height: 48px; background-repeat: no-repeat;
      border: 0; background-image: url(media.png); background-size: 64px 48px; }
#b1 { left: 84px; top: 210px; width: 64px; height: 48px; }
#w1 { left: 158px; top: 210px; width: 64px; height: 48px; }
</style></head><body>
<div id="g1" class="g"></div><div id="g2" class="g"></div>
<div id="g3" class="g"></div><div id="g4" class="g"></div>
<img id="i1" src="media.png"><img id="i2" src="media.png"><img id="i3" src="media.png">
<div id="i4"></div>
<canvas id="b1" width="128" height="96"></canvas>
<canvas id="w1" width="128" height="96"></canvas>
<script>
const c = (document.getElementById("b1") as HTMLCanvasElement).getContext("2d")!;
c.fillStyle = "#2060c0"; c.fillRect(0, 0, 128, 96);
c.fillStyle = "rgba(250,180,20,0.6)"; c.fillRect(16, 12, 60, 50);
c.fillStyle = "#e03020"; c.beginPath(); c.arc(96, 64, 22.5, 0, Math.PI * 2); c.fill();
const gl = (document.getElementById("w1") as HTMLCanvasElement).getContext("webgl");
if (gl) { gl.clearColor(0.1, 0.7, 0.35, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
</script>
</body></html>`;

export function pageHtml(): string {
  return START;
}

/** Writes the app directory: index.html and the fixture image. */
export function writeApp(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "media.png"), encodePng(IMG_W, IMG_H, mediaPixel));
  writeFileSync(join(dir, "index.html"), START);
}
