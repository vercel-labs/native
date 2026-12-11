// A streaming row in a positioned scroller at a fractional scroll offset, with rows above and
// below it (the shape of a chat or log panel): every damage-limited frame paints what a full
// repaint paints, pixel for pixel. A damaged list used to leave out the transform wrapper a
// positioned box carries for the scroll containers outside it, so the host snapped the box's
// borders in page space instead of device space and drew them half a pixel off.
//   node tests/damage-streaming-scroller.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const rows = Array.from({ length: 24 }, (_, i) => `<div class="row">row ${i + 1}</div>`);
// The streaming row sits in the middle: rows below it move when it wraps to another line, so the
// damage is the panel, which is small enough in the window for a damage-limited frame.
rows.splice(18, 0, `<div class="row" id="stream">streaming:</div>`);

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 sans-serif; }
/* overflow-y: scroll keeps the bar drawn: an auto bar fades 900 ms after the scroll, on the wall
   clock, and a fade that lands between the verify pass's two recordings is not a damage miss. */
#panel { position: absolute; left: 10px; top: 10px; width: 380px; height: 280px; overflow-y: scroll;
  border: 1px solid #cccccc; background: #fafafa; }
.row { padding: 4px 6px; border-bottom: 1px solid #e5e5e5; color: #222222; }
</style></head><body>
<div id="panel">${rows.join("")}</div>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const panel = document.getElementById("panel") as HTMLElement;
const stream = document.getElementById("stream")!;
// The rows are 27.2 px tall, so this offset is fractional, and the streaming row is on screen.
panel.scrollTop = 300.4;
let n = 0;
setInterval(() => {
  stream.textContent = (stream.textContent ?? "") + " token" + (++n);
}, 40);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-damage-stream-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

const r = spawnSync(exe, [], {
  encoding: "utf8",
  env: {
    ...process.env,
    NATIVE_STEPS: "frame 0 | wait 400 | wait 400",
    NATIVE_INCREMENTAL_LAYOUT: "1",
    NATIVE_VERIFY_DAMAGE: "1",
    NATIVE_DAMAGE_STATS: "1",
    NATIVE_FRAME_TIMES: "1",
  },
});
if (r.status !== 0) throw new Error(`run failed\n${r.stderr}\n${r.stdout}`);

const verify: { bad: number; frame: number }[] = [];
let limited = 0;
for (const line of r.stderr.split("\n")) {
  const v = /^native: damage verify mismatched=(\d+) rects=(\d+) frame=(\d+)$/.exec(line);
  if (v !== null) verify.push({ bad: Number(v[1]), frame: Number(v[3]) });
  if (/^native: damage limited=1 /.test(line)) limited++;
}
check("the streaming row's frames paint only damage", limited > 0, r.stderr.slice(0, 400));
check("the verify pass ran on them", verify.length > 0);
check("every damaged frame matches the full repaint", verify.every((v) => v.bad === 0 && v.frame === 0),
  JSON.stringify(verify.filter((v) => v.bad > 0 || v.frame > 0).slice(0, 5)));

process.exit(failed === 0 ? 0 : 1);
