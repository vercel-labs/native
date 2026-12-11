// Tonal, a RAW editor mid-edit: the tone curve's highlight point is dragged and the photograph
// regrades as it moves. Every frame the curve is refitted, a 256-entry table is rebuilt from it
// and applied to the picture's pixels, the histogram follows the table, and a wipe divides the
// flat original from the graded picture. React renders the window, the controls come from the
// UI SDK, and the picture, the curve and the histogram are drawn from one frame callback.

import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Toggle, ToggleGroup } from "@ui-sdk/react/toggle";

// The photograph on screen is 832 by 468, drawn at twice that.
const W = 1664;
const H = 936;
const PLOT = 252;
const UNIT = PLOT / 255;

// The curve's points as input and output levels; the fourth is the one being dragged.
const INPUTS: number[] = [0, 62, 150, 210, 255];
const OUTPUTS: number[] = [0, 32, 118, 198, 255];
const HOT = 3;
const REST = 198;

// Where the luma probe sits on the photograph, in its own 832 by 468.
const PROBE_X = 668;
const PROBE_Y = 186;

const LOOKS = [
  { name: "Neutral", filter: "saturate(0.8) contrast(0.92)" },
  { name: "Warm", filter: "sepia(0.25) saturate(1.15)" },
  { name: "Cool", filter: "saturate(0.75) hue-rotate(-8deg) brightness(1.04)" },
  { name: "Low Tide", filter: "none" },
  { name: "Mono", filter: "grayscale(1) contrast(1.12)" },
  { name: "Matte", filter: "contrast(0.8) brightness(1.1) saturate(0.7)" },
  { name: "Dusk", filter: "brightness(0.86) contrast(1.14) saturate(0.9)" },
  { name: "Ember", filter: "sepia(0.4) saturate(1.3) contrast(1.05)" },
  { name: "Slate", filter: "saturate(0.35) contrast(1.08) brightness(0.98)" },
];
const MATCHED = 6;

const ADJUSTMENTS = [
  { name: "Exposure", value: 0.35, min: -5, max: 5, step: 0.05, digits: 2 },
  { name: "Contrast", value: 18, min: -100, max: 100, step: 1, digits: 0 },
  { name: "Highlights", value: 0, min: -100, max: 100, step: 1, digits: 0 },
  { name: "Shadows", value: 27, min: -100, max: 100, step: 1, digits: 0 },
  { name: "Clarity", value: 12, min: -100, max: 100, step: 1, digits: 0 },
  { name: "Dehaze", value: 6, min: -100, max: 100, step: 1, digits: 0 },
  { name: "Kelvin", value: 5850, min: 2000, max: 9000, step: 50, digits: 0 },
  { name: "Tint", value: -2, min: -100, max: 100, step: 1, digits: 0 },
];

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function easeOut(t: number): number {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u;
}

function easeInOut(t: number): number {
  const u = clamp(t, 0, 1);
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

// The opening: the point is dragged up to 232, the wipe slides left, the last looks arrive,
// and the point eases back to 222.
function scriptedOutput(elapsed: number): number {
  if (elapsed < 900) return REST + 34 * easeOut(elapsed / 900);
  if (elapsed < 1700) return 232;
  return 232 - 10 * easeInOut((elapsed - 1700) / 900);
}

function scriptedWipe(elapsed: number): number {
  if (elapsed < 900) return 366;
  return 366 - 216 * easeInOut((elapsed - 900) / 800);
}

// The curve through the points: each span a cubic whose handles follow its neighbours.
function spans(xs: number[], ys: number[]): number[][] {
  const out: number[][] = [];
  const last = xs.length - 1;
  for (let i = 0; i < last; i++) {
    const a = Math.max(0, i - 1);
    const e = Math.min(last, i + 2);
    out.push([
      xs[i], ys[i],
      xs[i] + (xs[i + 1] - xs[a]) / 6, ys[i] + (ys[i + 1] - ys[a]) / 6,
      xs[i + 1] - (xs[e] - xs[i]) / 6, ys[i + 1] - (ys[e] - ys[i]) / 6,
      xs[i + 1], ys[i + 1],
    ]);
  }
  return out;
}

function plotY(level: number): number {
  return PLOT - level * UNIT;
}

function pathOf(outputs: number[]): string {
  let d = "M0 " + plotY(outputs[0]).toFixed(2);
  for (const span of spans(INPUTS, outputs)) {
    d += " C" + (span[2] * UNIT).toFixed(2) + " " + plotY(span[3]).toFixed(2) + " " + (span[4] * UNIT).toFixed(2) + " " + plotY(span[5]).toFixed(2) + " " + (span[6] * UNIT).toFixed(2) + " " + plotY(span[7]).toFixed(2);
  }
  return d;
}

// The table the curve stands for: an output level for each of the 256 input levels.
function buildTable(outputs: number[], table: Uint8Array): void {
  let px = 0;
  let py = outputs[0];
  table[0] = clamp(Math.round(py), 0, 255);
  for (const span of spans(INPUTS, outputs)) {
    for (let step = 1; step <= 24; step++) {
      const t = step / 24;
      const u = 1 - t;
      const x = u * u * u * span[0] + 3 * u * u * t * span[2] + 3 * u * t * t * span[4] + t * t * t * span[6];
      const y = u * u * u * span[1] + 3 * u * u * t * span[3] + 3 * u * t * t * span[5] + t * t * t * span[7];
      for (let level = Math.floor(px) + 1; level <= Math.floor(x) && level < 256; level++) {
        const value = x === px ? y : py + ((y - py) * (level - px)) / (x - px);
        table[level] = clamp(Math.round(value), 0, 255);
      }
      px = x;
      py = y;
    }
  }
}

function luma(r: number, g: number, b: number): number {
  return Math.round(r * 0.3 + g * 0.59 + b * 0.11);
}

function signed(value: number, digits: number): string {
  return (value > 0 ? "+" : value < 0 ? "−" : "") + Math.abs(value).toFixed(digits);
}

// What the frame callback hands to the parts React owns.
let showHighlights: (value: number) => void = (value: number) => {};

function Adjust(props: { index: number }) {
  const spec = ADJUSTMENTS[props.index];
  const [value, setValue] = useState(spec.value);
  const hot = spec.name === "Highlights";
  if (hot) {
    showHighlights = (next: number) => {
      setValue(next);
    };
  }
  const middle = (spec.min + spec.max) / 2;
  const at = ((value - spec.min) / (spec.max - spec.min)) * 100;
  const zero = ((middle - spec.min) / (spec.max - spec.min)) * 100;
  const text = spec.name === "Kelvin" ? String(Math.round(value)) : signed(value, spec.digits);

  // A press on the track moves the thumb there, and it follows the pointer until release.
  function follow(event: any): void {
    const rect = event.currentTarget.getBoundingClientRect();
    const share = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    setValue(Math.round((spec.min + share * (spec.max - spec.min)) / spec.step) * spec.step);
  }
  function press(event: any): void {
    event.currentTarget.setPointerCapture(event.pointerId);
    follow(event);
  }
  function move(event: any): void {
    if (event.buttons === 1) follow(event);
  }

  return (
    <div className={hot ? "row hot" : "row"}>
      {spec.name}
      <div role="slider" aria-label={spec.name} aria-valuemin={spec.min} aria-valuemax={spec.max} aria-valuenow={value} className="slider" onPointerDown={press} onPointerMove={move}>
        <div className="track">
          <i className="zero"></i>
          <i className="fill" style={{ left: String(Math.min(at, zero)) + "%", width: String(Math.abs(at - zero)) + "%" }}></i>
          <i className="thumb" style={{ left: String(at) + "%" }}></i>
        </div>
      </div>
      <Input id={"value-" + String(props.index)} className="field" aria-label={spec.name + " value"} value={text} readOnly />
    </div>
  );
}

const GRID: number[] = [1, 2, 3];
const ZONES: number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

function App() {
  // How many looks have been matched to this sky.
  const [matched, setMatched] = useState(MATCHED);

  useEffect(() => {
    const photo = document.getElementById("photo") as HTMLImageElement;
    const before = (document.getElementById("before") as HTMLCanvasElement).getContext("2d")!;
    const afterCanvas = document.getElementById("after") as HTMLCanvasElement;
    const after = afterCanvas.getContext("2d")!;
    const histogram = (document.getElementById("histogram") as HTMLCanvasElement).getContext("2d")!;
    const frameEl = document.getElementById("frame")!;
    const wipe = document.getElementById("wipe")!;
    const live = document.getElementById("live")!;
    const reading = document.getElementById("reading")!;
    const plot = document.getElementById("plot")!;
    const curve = document.getElementById("curve-path")!;
    const guideV = document.getElementById("guide-v")!;
    const guideH = document.getElementById("guide-h")!;
    const delta = document.getElementById("delta")!;
    const handle = document.getElementById("handle")!;
    const read = document.getElementById("read")!;
    const ioOut = document.getElementById("io-out")!;
    const ioGain = document.getElementById("io-gain")!;
    const zones: HTMLElement[] = [];
    for (const zone of ZONES) zones.push(document.getElementById("zone-" + String(zone))!);

    const table = new Uint8Array(256);
    const outputs: number[] = OUTPUTS.slice();
    const counts: Float64Array[] = [new Float64Array(256), new Float64Array(256), new Float64Array(256), new Float64Array(256)];
    const bins: Float64Array = new Float64Array(64);
    const FILLS: string[] = ["rgba(176, 128, 96, 0.16)", "rgba(120, 150, 120, 0.16)", "rgba(100, 130, 170, 0.18)", "rgba(60, 60, 58, 0.34)"];

    let source: Uint8ClampedArray = new Uint8ClampedArray(4);
    let graded: ImageData = after.createImageData(1, 1);
    let peak = 1;
    let probe = 0;
    let ready = false;
    let drawn = false;
    let start = -1;
    let free = false;
    let played = false;
    let output = REST;
    let wipeX = 366;
    let shownOutput = -1;
    let shownWipe = -1;
    let shownLooks = MATCHED;
    let draggingPoint = false;
    let draggingWipe = false;
    let raf = 0;

    function drawHistogram(): void {
      histogram.setTransform(2, 0, 0, 2, 0, 0);
      histogram.clearRect(0, 0, PLOT, PLOT);
      for (let channel = 0; channel < 4; channel++) {
        for (let i = 0; i < 64; i++) bins[i] = 0;
        for (let level = 0; level < 256; level++) bins[table[level] >> 2] += counts[channel][level];
        histogram.fillStyle = FILLS[channel];
        histogram.beginPath();
        histogram.moveTo(0, PLOT);
        for (let i = 0; i < 64; i++) {
          const smooth = (bins[Math.max(0, i - 1)] + bins[i] * 2 + bins[Math.min(63, i + 1)]) / 4;
          histogram.lineTo((i / 63) * PLOT, PLOT - Math.pow(Math.min(1, smooth / peak), 0.6) * PLOT * 0.7);
        }
        histogram.lineTo(PLOT, PLOT);
        histogram.fill();
      }
    }

    // The regrade: every pixel of the picture through the table.
    function regrade(): void {
      const pixels = graded.data;
      for (let i = 0; i < source.length; i += 4) {
        pixels[i] = table[source[i]];
        pixels[i + 1] = table[source[i + 1]];
        pixels[i + 2] = table[source[i + 2]];
      }
      after.putImageData(graded, 0, 0);
    }

    function showOutput(): void {
      outputs[HOT] = output;
      buildTable(outputs, table);
      if (ready) {
        regrade();
        drawHistogram();
      }

      const x = INPUTS[HOT] * UNIT;
      const y = plotY(output);
      const level = Math.round(output);
      curve.setAttribute("d", pathOf(outputs));
      guideV.setAttribute("y1", y.toFixed(2));
      guideH.setAttribute("y1", y.toFixed(2));
      guideH.setAttribute("y2", y.toFixed(2));
      delta.setAttribute("y2", (y + 6).toFixed(2));
      handle.setAttribute("y", (y - 5.5).toFixed(2));
      read.style.transform = "translate(" + (x - 106).toFixed(1) + "px, " + (y - 26).toFixed(1) + "px)";
      read.innerHTML = String(INPUTS[HOT]) + " <em>→ " + String(level) + "</em>";
      ioOut.textContent = String(level);
      ioGain.textContent = signed((output - REST) / 85, 1);
      reading.innerHTML = "L " + String(probe) + " <em>→ " + String(table[probe]) + "</em>";
      showHighlights(Math.round((output - REST) * 2));
      const zone = clamp(Math.round(Math.pow(output / 255, 1 / 0.9) * 10), 0, 10);
      for (let i = 0; i < zones.length; i++) zones[i].className = i === zone ? "at" : "";
    }

    function showWipe(): void {
      afterCanvas.style.clipPath = "inset(0 0 0 " + wipeX.toFixed(1) + "px)";
      wipe.style.transform = "translateX(" + wipeX.toFixed(1) + "px)";
      live.style.transform = "translateX(" + (wipeX + 12).toFixed(1) + "px)";
    }

    function frame(time: number): void {
      raf = window.requestAnimationFrame(frame);
      // The clock doesn't wait for the photograph to decode: until it has, the curve and the
      // readouts move over an empty picture, and the first frame after that regrades it.
      if (start < 0) start = time;
      if (ready !== drawn) {
        drawn = ready;
        shownOutput = -1;
      }
      // The opening plays once; a frame that lands after its end still shows where it ends.
      const elapsed = Math.min(time - start, 2600);
      if (!free && !played) {
        if (elapsed >= 2600) played = true;
        output = scriptedOutput(elapsed);
        wipeX = scriptedWipe(elapsed);
        const looks = elapsed < 1100 ? MATCHED : Math.min(LOOKS.length, MATCHED + 1 + Math.floor((elapsed - 1100) / 300));
        if (looks !== shownLooks) {
          shownLooks = looks;
          setMatched(looks);
        }
      }
      if (output !== shownOutput) {
        shownOutput = output;
        showOutput();
      }
      if (wipeX !== shownWipe) {
        shownWipe = wipeX;
        showWipe();
      }
    }

    function onPlotDown(event: PointerEvent): void {
      free = true;
      draggingPoint = true;
      plot.setPointerCapture(event.pointerId);
      onPlotMove(event);
    }

    function onPlotMove(event: PointerEvent): void {
      if (!draggingPoint) return;
      const rect = plot.getBoundingClientRect();
      output = clamp(255 * (1 - (event.clientY - rect.top) / PLOT), 150, 250);
    }

    function onPlotUp(event: PointerEvent): void {
      if (!draggingPoint) return;
      draggingPoint = false;
      plot.releasePointerCapture(event.pointerId);
    }

    function onWipeDown(event: PointerEvent): void {
      free = true;
      draggingWipe = true;
      wipe.setPointerCapture(event.pointerId);
    }

    function onWipeMove(event: PointerEvent): void {
      if (!draggingWipe) return;
      const rect = frameEl.getBoundingClientRect();
      wipeX = clamp(event.clientX - rect.left, 16, 816);
    }

    function onWipeUp(event: PointerEvent): void {
      if (!draggingWipe) return;
      draggingWipe = false;
      wipe.releasePointerCapture(event.pointerId);
    }

    // R replays the opening, unless the key is being typed into a field.
    function onKey(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key === "r" || event.key === "R") {
        free = false;
        played = false;
        start = -1;
        shownLooks = MATCHED;
        setMatched(MATCHED);
      }
    }

    async function load(): Promise<void> {
      try {
        await photo.decode();
      } catch (error) {
        console.log("tonal: the photograph didn't decode");
      }
      before.drawImage(photo, 0, 0, W, H);
      source = before.getImageData(0, 0, W, H).data;
      graded = after.createImageData(W, H);
      const pixels = graded.data;
      for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;

      // The histogram's source counts, a level for every third pixel.
      for (let i = 0; i < source.length; i += 12) {
        counts[0][source[i]] += 1;
        counts[1][source[i + 1]] += 1;
        counts[2][source[i + 2]] += 1;
        counts[3][luma(source[i], source[i + 1], source[i + 2])] += 1;
      }
      for (let channel = 0; channel < 4; channel++) {
        for (let i = 2; i < 62; i++) {
          let sum = 0;
          for (let level = i * 4; level < i * 4 + 4; level++) sum += counts[channel][level];
          if (sum > peak) peak = sum;
        }
      }
      const at = (PROBE_Y * 2 * W + PROBE_X * 2) * 4;
      probe = luma(source[at], source[at + 1], source[at + 2]);

      // The looks: the same picture through each look's filter.
      for (let i = 0; i < LOOKS.length; i++) {
        const ctx = (document.getElementById("look-" + String(i)) as HTMLCanvasElement).getContext("2d")!;
        ctx.filter = LOOKS[i].filter;
        ctx.drawImage(photo, photo.naturalWidth * 0.3, photo.naturalHeight * 0.1, photo.naturalWidth * 0.66, photo.naturalHeight * 0.74, 0, 0, 160, 100);
      }
      ready = true;
    }

    load();
    raf = window.requestAnimationFrame(frame);
    plot.addEventListener("pointerdown", onPlotDown);
    plot.addEventListener("pointermove", onPlotMove);
    plot.addEventListener("pointerup", onPlotUp);
    wipe.addEventListener("pointerdown", onWipeDown);
    wipe.addEventListener("pointermove", onWipeMove);
    wipe.addEventListener("pointerup", onWipeUp);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(raf);
      plot.removeEventListener("pointerdown", onPlotDown);
      plot.removeEventListener("pointermove", onPlotMove);
      plot.removeEventListener("pointerup", onPlotUp);
      wipe.removeEventListener("pointerdown", onWipeDown);
      wipe.removeEventListener("pointermove", onWipeMove);
      wipe.removeEventListener("pointerup", onWipeUp);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const x = (INPUTS[HOT] * UNIT).toFixed(2);
  const rest = plotY(REST);

  return (
    <div className="app">
      <div className="top"></div>
      <div className="title">Low Tide<span>Frame 014 · RAW</span></div>
      <SegmentedControl aria-label="Tools" defaultValue="light">
        <SegmentedControlIndicator />
        <SegmentedControlItem value="light">Light</SegmentedControlItem>
        <SegmentedControlItem value="colour">Colour</SegmentedControlItem>
        <SegmentedControlItem value="detail">Detail</SegmentedControlItem>
        <SegmentedControlItem value="optics">Optics</SegmentedControlItem>
      </SegmentedControl>
      <div className="zoom">100%</div>
      <Button id="share" className="share">Share</Button>

      <div className="surround"></div>
      <div id="frame" className="photo">
        <canvas id="before" width={W} height={H}></canvas>
        <canvas id="after" width={W} height={H} style={{ clipPath: "inset(0 0 0 366px)" }}></canvas>
        <div className="chip">Before</div>
        <div id="live" className="chip live" style={{ transform: "translateX(378px)" }}>Regrade live</div>
        <div className="probe" style={{ left: String(PROBE_X) + "px", top: String(PROBE_Y) + "px" }}></div>
        <div id="reading" className="reading" style={{ left: String(PROBE_X + 23) + "px", top: String(PROBE_Y - 24) + "px" }}>L</div>
        <div id="wipe" className="wipe" style={{ transform: "translateX(366px)" }}><i></i></div>
      </div>
      <div className="meta"><span>ISO 100 · 35 mm · f/8 · 1/1000 s</span><span>6240 × 3510 · 16 bit</span></div>

      <div className="tools">
        <section className="panel">
          <div className="label">Exposure<b>Edited</b></div>
          {ADJUSTMENTS.map((spec, index) => <Adjust key={spec.name} index={index} />)}
        </section>

        <section className="panel">
          <div className="label">Looks<b id="matched">{matched} of 9</b></div>
          <div className="grid">
            {LOOKS.map((look, index) => (
              <div key={look.name} className={index === 3 ? "look on" : "look"}>
                <div style={{ opacity: index < matched ? 1 : 0 }}>
                  <canvas id={"look-" + String(index)} width={160} height={100}></canvas>
                  <span>{look.name}</span>
                </div>
              </div>
            ))}
          </div>
          <div className="matching">
            Matching sky
            <div role="progressbar" aria-label="Matching sky" aria-valuemin={0} aria-valuemax={9} aria-valuenow={matched} className="progress">
              <div className="progress-fill" style={{ width: String((matched / LOOKS.length) * 100) + "%" }}></div>
            </div>
            <span>{matched} / 9</span>
          </div>
        </section>

        <section className="panel last">
          <div className="label">
            Tone curve
            <ToggleGroup aria-label="Channel" defaultValue={["l"]} deselectable={false}>
              <Toggle value="l">L</Toggle>
              <Toggle value="r">R</Toggle>
              <Toggle value="g">G</Toggle>
              <Toggle value="b">B</Toggle>
            </ToggleGroup>
          </div>
          <div id="plot" className="plot">
            <canvas id="histogram" width={PLOT * 2} height={PLOT * 2}></canvas>
            <svg viewBox="0 0 252 252">
              {GRID.map((line) => <line key={"v" + String(line)} x1={line * 63} y1="0" x2={line * 63} y2="252" stroke="#d6d6d3" />)}
              {GRID.map((line) => <line key={"h" + String(line)} x1="0" y1={line * 63} x2="252" y2={line * 63} stroke="#d6d6d3" />)}
              <line x1="0" y1="252" x2="252" y2="0" stroke="#b0b0ac" strokeDasharray="3 3" />
              <path d={pathOf(OUTPUTS)} fill="none" stroke="#a8a8a4" strokeWidth="1" />
              <path id="curve-path" d={pathOf(OUTPUTS)} fill="none" stroke="#1b1b1a" strokeWidth="1.6" strokeLinecap="round" />
              <line id="guide-v" x1={x} y1={rest} x2={x} y2="252" stroke="#f26a1b" strokeWidth="1" strokeDasharray="2 3" />
              <line id="guide-h" x1="0" y1={rest} x2={x} y2={rest} stroke="#f26a1b" strokeWidth="1" strokeDasharray="2 3" />
              <line id="delta" x1={x} y1={rest} x2={x} y2={rest} stroke="#f26a1b" strokeWidth="1.5" />
              <rect x={INPUTS[1] * UNIT - 3.5} y={plotY(OUTPUTS[1]) - 3.5} width="7" height="7" fill="#ffffff" stroke="#1b1b1a" strokeWidth="1.4" />
              <rect x={INPUTS[2] * UNIT - 3.5} y={plotY(OUTPUTS[2]) - 3.5} width="7" height="7" fill="#ffffff" stroke="#1b1b1a" strokeWidth="1.4" />
              <rect x={INPUTS[HOT] * UNIT - 3} y={rest - 3} width="6" height="6" fill="none" stroke="#a8a8a4" strokeWidth="1" />
              <rect id="handle" x={INPUTS[HOT] * UNIT - 5.5} y={rest - 5.5} width="11" height="11" fill="#f26a1b" stroke="#ffffff" strokeWidth="1.5" />
            </svg>
            <div id="read" className="read" style={{ left: "0px", top: "0px" }}>210</div>
          </div>
          <div className="zones">
            {ZONES.map((zone) => {
              const grey = Math.round(Math.pow(zone / 10, 0.9) * 255);
              return <i key={zone} id={"zone-" + String(zone)} style={{ background: "rgb(" + String(grey) + "," + String(grey) + "," + String(grey) + ")" }}></i>;
            })}
          </div>
          <div className="io">
            <div><span>Input</span><b>210</b></div>
            <div className="hot"><span>Output</span><b id="io-out">198</b></div>
            <div><span>Gain</span><b id="io-gain">0.0</b></div>
            <div className="small"><span>Points</span><b>3</b></div>
            <div className="small"><span>Channel</span><b>Luma</b></div>
          </div>
        </section>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
