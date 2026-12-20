// An overlay scrollbar fades out 900 ms after its scroller last moved, on the wall clock. Every
// recording of one frame sees the same instant: NATIVE_VERIFY_DAMAGE records the page twice, a
// full reference and then the damaged list, and a bar whose fade fell between the two used to
// differ between them. A slow reference (a page full of text after the panel) widens that gap,
// and six runs each check the frame the bar fades in.
//   node tests/damage-scrollbar-fade.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// The panel of tests/damage-streaming-scroller.ts with an auto bar: a positioned scroller, a
// streaming row between other rows. Everything the full reference records after it (a page of
// small text) widens the gap between the two recordings, where the bar's fade used to fall.
const rows = Array.from({ length: 24 }, (_, i) => `<div class="row">row ${i + 1}</div>`);
rows.splice(18, 0, `<div class="row" id="stream">streaming:</div>`);
const filler = Array.from({ length: 2500 }, (_, i) => `<i>${i}</i>`).join(" ");

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=800, height=600"><style>
html, body { margin: 0; background: #ffffff; font: 13px/1.4 sans-serif; }
#panel { position: absolute; left: 10px; top: 10px; width: 380px; height: 280px; overflow: auto;
  border: 1px solid #cccccc; background: #fafafa; }
.row { padding: 4px 6px; border-bottom: 1px solid #e5e5e5; color: #222222; }
#filler { position: absolute; left: 10px; top: 360px; width: 780px; font-size: 9px; color: #888888; }
</style></head><body>
<div id="panel">${rows.join("")}</div>
<div id="filler">${filler}</div>
<script src="app.ts"></script></body></html>`;

const SCRIPT = `
const panel = document.getElementById("panel") as HTMLElement;
const stream = document.getElementById("stream")!;
// A whole-pixel offset: a fractional one is the scroll wrapper case of tests/damage-streaming-scroller.ts.
panel.scrollTop = 300;
let n = 0;
// The streaming row grows every frame, so every frame repaints the panel through damage, the
// frame its bar fades in included.
setInterval(() => { stream.textContent = (stream.textContent ?? "") + " t" + (++n); }, 8);
`;

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const dir = mkdtempSync(join(tmpdir(), "native-damage-fade-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);

// Frames about 16 ms apart, from before the first fade to after the last.
const steps = ["frame 0", ...Array.from({ length: 80 }, () => "wait 16")].join(" | ");
let verified = 0;
const bad: string[] = [];
for (let run = 0; run < 6; run++) {
  const r = spawnSync(exe, [], {
    encoding: "utf8",
    // No compositor, as in a headless run with no retained picture: the damaged list is painted and
    // verified instead of the frame falling back to a full paint.
    env: { ...process.env, NATIVE_STEPS: steps, NATIVE_INCREMENTAL_LAYOUT: "1", NATIVE_COMPOSITOR: "0", NATIVE_VERIFY_DAMAGE: "1", NATIVE_DAMAGE_STATS: "1", NATIVE_FRAME_TIMES: "1" },
  });
  if (r.status !== 0) throw new Error(`run failed\n${r.stderr}`);
  for (const line of r.stderr.split("\n")) {
    const v = /^native: damage verify mismatched=(\d+) rects=(\d+) frame=(\d+)$/.exec(line);
    if (v === null) continue;
    verified++;
    if (Number(v[1]) > 0 || Number(v[3]) > 0) bad.push(`run ${run}: ${line}`);
  }
}
check("the damaged frames were verified", verified > 0, String(verified));
check("no frame's recordings disagree about a fading bar", bad.length === 0, bad.slice(0, 5).join("; "));

process.exit(failed === 0 ? 0 : 1);
