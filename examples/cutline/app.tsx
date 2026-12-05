// Cutline, a film editor being scrubbed: the playhead moves along a five-track timeline and
// every frame the viewer draws the picture under it, the timecode ticks, a ribbon of frames
// slides through its centre, the RGB parade is redrawn from the picture's own pixels and the
// track meters follow the sound under the playhead. React renders the window, the controls come
// from the UI SDK, and the pictures are drawn on canvases from one frame callback.

import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Avatar, AvatarFallback } from "@ui-sdk/react/avatar";
import { Button } from "@ui-sdk/react/button";
import { Meter, MeterIndicator, MeterTrack } from "@ui-sdk/react/meter";
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/react/number-input";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Slider, SliderControl, SliderThumb, SliderTrack } from "@ui-sdk/react/slider";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";

// The timeline's scale: a second is 31.5 px, and the playhead starts at 00:01:42:05.
const PX_PER_SECOND = 31.5;
const LANE = 846;
const START_X = 470;
const START_SECONDS = 102 + 5 / 24;
const FPS = 24;

const VIEW_W = 1324;
const VIEW_H = 596;
const ASPECT = VIEW_W / VIEW_H;

interface Shot {
  image: string;
  from: number;
  to: number;
  zoomFrom: number;
  zoomTo: number;
  y: number;
}

interface Clip {
  name: string;
  x: number;
  width: number;
  shot: number;
}

// How each shot's camera moves over its plate: the crop's centre and width, start to end.
const SHOTS: Shot[] = [
  { image: "shot-a012", from: 0.44, to: 0.56, zoomFrom: 0.86, zoomTo: 0.8, y: 0.5 },
  { image: "shot-a013", from: 0.5, to: 0.5, zoomFrom: 0.92, zoomTo: 0.78, y: 0.56 },
  { image: "shot-a014", from: 0.43, to: 0.57, zoomFrom: 0.84, zoomTo: 0.78, y: 0.64 },
  { image: "shot-a015", from: 0.47, to: 0.53, zoomFrom: 0.9, zoomTo: 0.84, y: 0.66 },
  { image: "shot-drone", from: 0.58, to: 0.46, zoomFrom: 0.8, zoomTo: 0.9, y: 0.6 },
];

const V1: Clip[] = [
  { name: "A012 Ridge", x: 0, width: 196, shot: 0 },
  { name: "A013 Tracks", x: 200, width: 146, shot: 1 },
  { name: "A014 Rider", x: 350, width: 300, shot: 2 },
  { name: "A015 Camp", x: 654, width: 240, shot: 3 },
];
const V2: Clip[] = [{ name: "Drone 02", x: 640, width: 172, shot: 4 }];
const TITLE = { x: 318, width: 214 };
const DISSOLVES: number[] = [198, 652];

interface Region {
  name: string;
  x: number;
  width: number;
  seed: number;
}

const A1: Region[] = [
  { name: "Dialogue", x: 0, width: 348, seed: 11 },
  { name: "Rider lav", x: 352, width: 296, seed: 12 },
  { name: "Camp amb", x: 652, width: 240, seed: 13 },
];
const A2: Region[] = [
  { name: "Wind bed", x: 60, width: 470, seed: 14 },
  { name: "Engine", x: 540, width: 330, seed: 15 },
];
const M1: Region[] = [{ name: "Score · Mirage", x: 0, width: 920, seed: 16 }];

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A sound's envelope, 0 to 1, two pixels a sample: smooth noise shaped into phrases.
function envelope(seed: number, count: number, frequency: number, power: number, beat: number): number[] {
  const random = seeded(seed);
  const lattice = seeded(seed + 3);
  const grid: number[] = [];
  for (let i = 0; i < 512; i++) grid.push(lattice());
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    let value = 0;
    let amplitude = 0.5;
    let scale = 1;
    let total = 0;
    for (let octave = 0; octave < 3; octave++) {
      const x = (i / count) * frequency * scale + octave * 17.3;
      const whole = Math.floor(x);
      const part = x - whole;
      const a = grid[whole & 511];
      const b = grid[(whole + 1) & 511];
      value += (a + (b - a) * part * part * (3 - 2 * part)) * amplitude;
      total += amplitude;
      amplitude *= 0.5;
      scale *= 2;
    }
    const shaped = Math.pow(value / total, power);
    const pulse = beat > 0 ? Math.pow(1 - (((i / count) * beat) % 1), 3) * 0.7 : 0;
    out.push(clamp((shaped * 1.5 + pulse) * (0.45 + random() * 0.55), 0.03, 1));
  }
  return out;
}

function regionEnvelope(region: Region, music: boolean): number[] {
  const count = Math.floor(region.width / 2);
  if (music) return envelope(region.seed * 13, count, 5, 0.8, region.width / PX_PER_SECOND);
  return envelope(region.seed * 13, count, region.width / 40, region.seed === 14 ? 0.6 : 2.2, 0);
}

const ENVELOPES: number[][][] = [
  A1.map((region) => regionEnvelope(region, false)),
  A2.map((region) => regionEnvelope(region, false)),
  M1.map((region) => regionEnvelope(region, true)),
];
const AUDIO: Region[][] = [A1, A2, M1];

// The level of an audio track at a lane position: its region's envelope under the playhead.
function levelAt(track: number, x: number): number {
  const regions = AUDIO[track];
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    if (x >= region.x && x < region.x + region.width) {
      const samples = ENVELOPES[track][i];
      return samples[clamp(Math.floor((x - region.x) / 2), 0, samples.length - 1)];
    }
  }
  return 0;
}

function two(value: number): string {
  return value < 10 ? "0" + String(value) : String(value);
}

function framesAt(x: number): number {
  return Math.round((START_SECONDS + (x - START_X) / PX_PER_SECOND) * FPS);
}

// The motion of the opening: hold, scrub right 220 px, stop, come back 90 px, settle.
function bezier(t: number): number {
  // cubic-bezier(.2, 0, 0, 1), solved for the curve's own parameter by bisection.
  let low = 0;
  let high = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    const x = 3 * (1 - mid) * (1 - mid) * mid * 0.2 + mid * mid * mid;
    if (x < t) low = mid;
    else high = mid;
  }
  const u = (low + high) / 2;
  return 3 * (1 - u) * u * u + u * u * u;
}

function scriptedX(elapsed: number): number {
  if (elapsed < 300) return START_X;
  if (elapsed < 1500) return START_X + 220 * bezier((elapsed - 300) / 1200);
  if (elapsed < 1800) return START_X + 220;
  if (elapsed < 2600) return START_X + 220 - (90 * (elapsed - 1800)) / 800;
  return START_X + 130;
}

function clipAt(clips: Clip[], x: number): Clip | null {
  for (const clip of clips) {
    if (x >= clip.x && x < clip.x + clip.width) return clip;
  }
  return null;
}

function drawShot(ctx: CanvasRenderingContext2D, images: HTMLImageElement[], clip: Clip, x: number, width: number, height: number): void {
  const shot = SHOTS[clip.shot];
  const image = images[clip.shot];
  const u = clamp((x - clip.x) / clip.width, 0, 1);
  const zoom = shot.zoomFrom + (shot.zoomTo - shot.zoomFrom) * u;
  const sw = image.naturalWidth * zoom;
  const sh = sw / ASPECT;
  const centre = shot.from + (shot.to - shot.from) * u;
  const sx = clamp(image.naturalWidth * centre - sw / 2, 0, image.naturalWidth - sw);
  const sy = clamp(image.naturalHeight * shot.y - sh / 2, 0, image.naturalHeight - sh);
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, width, height);
}

// The programme at a lane position: the top video track wins, and a dissolve mixes two shots.
function drawProgramme(ctx: CanvasRenderingContext2D, images: HTMLImageElement[], x: number, width: number, height: number): void {
  ctx.globalAlpha = 1;
  const over = clipAt(V2, x);
  if (over !== null) {
    drawShot(ctx, images, over, x, width, height);
    return;
  }
  for (const at of DISSOLVES) {
    if (x >= at - 10 && x < at + 10) {
      const before = clipAt(V1, at - 3);
      const after = clipAt(V1, at + 3);
      if (before !== null && after !== null) {
        drawShot(ctx, images, before, x, width, height);
        ctx.globalAlpha = (x - (at - 10)) / 20;
        drawShot(ctx, images, after, x, width, height);
        ctx.globalAlpha = 1;
        return;
      }
    }
  }
  const under = clipAt(V1, x);
  if (under !== null) {
    drawShot(ctx, images, under, x, width, height);
    return;
  }
  ctx.fillStyle = "#050505";
  ctx.fillRect(0, 0, width, height);
}

// The RGB parade: for every column of the picture, where its red, green and blue values fall.
const SCOPE_W = 416;
const SCOPE_H = 168;
const SAMPLE_W = 132;
const SAMPLE_H = 96;
const TINTS: number[][] = [[214, 120, 110], [130, 200, 140], [120, 160, 214]];

function drawParade(scope: CanvasRenderingContext2D, sample: CanvasRenderingContext2D, view: HTMLCanvasElement, out: ImageData): void {
  sample.drawImage(view, 0, 0, SAMPLE_W, SAMPLE_H);
  const source = sample.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
  const pixels = out.data;
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 11;
    pixels[i + 1] = 11;
    pixels[i + 2] = 12;
    pixels[i + 3] = 255;
  }
  for (let channel = 0; channel < 3; channel++) {
    const tint = TINTS[channel];
    const left = channel * 140 + 2;
    for (let column = 0; column < SAMPLE_W; column++) {
      for (let row = 0; row < SAMPLE_H; row++) {
        const value = source[(row * SAMPLE_W + column) * 4 + channel];
        const y = SCOPE_H - 6 - Math.round((value / 255) * (SCOPE_H - 12));
        const at = (y * SCOPE_W + left + column) * 4;
        pixels[at] = Math.min(255, pixels[at] + tint[0] * 0.2);
        pixels[at + 1] = Math.min(255, pixels[at + 1] + tint[1] * 0.2);
        pixels[at + 2] = Math.min(255, pixels[at + 2] + tint[2] * 0.2);
      }
    }
  }
  scope.putImageData(out, 0, 0);
}

// The ribbon: a frame every 10 px of timeline (about a third of a second), largest at the centre.
const SIZES: number[] = [150, 118, 92, 72, 56, 44, 34];
const FRAMES = 13;
const FRAME_STEP = 10;

function ribbonWidth(distance: number): number {
  const a = Math.min(Math.floor(distance), SIZES.length - 2);
  return SIZES[a] + (SIZES[a + 1] - SIZES[a]) * Math.min(1, distance - a);
}

function ribbonOffset(distance: number): number {
  let offset = 0;
  const whole = Math.min(Math.floor(distance), SIZES.length - 2);
  for (let i = 0; i < whole; i++) offset += SIZES[i] / 2 + SIZES[i + 1] / 2 + 9;
  const step = SIZES[whole] / 2 + SIZES[whole + 1] / 2 + 9;
  return offset + step * Math.min(1, distance - whole);
}

// What the frame callback hands to the parts React owns.
let showScrub: (value: number) => void = (value: number) => {};
const showLevel: ((value: number) => void)[] = [
  (value: number) => {}, (value: number) => {}, (value: number) => {}, (value: number) => {}, (value: number) => {},
];

function Scrub() {
  const [value, setValue] = useState((START_X / LANE) * 100);
  showScrub = (next: number) => {
    setValue(next);
  };
  return (
    <Slider value={value} min={0} max={100} aria-label="Playhead" className="scrub">
      <SliderControl className="scrub-control">
        <SliderTrack className="scrub-track">
          <i className="range"></i>
          <SliderThumb className="scrub-thumb" />
        </SliderTrack>
      </SliderControl>
    </Slider>
  );
}

function Level(props: { index: number; start: number }) {
  const [value, setValue] = useState(props.start);
  showLevel[props.index] = (next: number) => {
    setValue(next);
  };
  return (
    <Meter value={value} min={0} max={100} aria-label="Level" className="meter">
      <MeterTrack className="meter-track">
        <MeterIndicator className="meter-fill" />
      </MeterTrack>
    </Meter>
  );
}

function Wave(props: { track: number; index: number; region: Region; music: boolean }) {
  const region = props.region;
  return (
    <div className={props.music ? "clip music" : "clip audio"} style={{ left: String(region.x) + "px", width: String(region.width) + "px" }}>
      <canvas id={"wave-" + String(props.track) + "-" + String(props.index)} width={region.width * 2} height={props.music ? 130 : 70}></canvas>
      <div className="n">{region.name}</div>
    </div>
  );
}

function Strip(props: { id: string; clip: Clip; selected: boolean }) {
  const clip = props.clip;
  return (
    <div className={props.selected ? "clip video selected" : "clip video"} style={{ left: String(clip.x) + "px", width: String(clip.width) + "px" }}>
      <canvas id={props.id} width={clip.width * 2} height={134}></canvas>
      <div className="n">{clip.name}</div>
    </div>
  );
}

const TRANSPORT = [
  { name: "First frame", path: "M1 1h1.6v8H1zM9 1v8L3.4 5z" },
  { name: "Play reverse", path: "M8.500 1v8L2 5z" },
  { name: "Pause", path: "M2 1h2v8H2zM6 1h2v8H6z" },
  { name: "Play", path: "M1.500 1v8L8 5z" },
  { name: "Last frame", path: "M7.400 1H9v8H7.400zM1 1v8l5.600-4z" },
];

const TICKS: number[] = [];
for (let second = 88; second <= 114; second++) TICKS.push(second);

const FRAME_SLOTS: number[] = [];
for (let i = 0; i < FRAMES; i++) FRAME_SLOTS.push(i);

function App() {
  const [clipName, setClipName] = useState("A014 Rider");
  const [clipLength, setClipLength] = useState("00:09:14");
  useEffect(() => {
    const view = document.getElementById("view") as HTMLCanvasElement;
    const viewCtx = view.getContext("2d")!;
    const scope = (document.getElementById("scope") as HTMLCanvasElement).getContext("2d")!;
    const sampleCanvas = document.createElement("canvas");
    sampleCanvas.width = SAMPLE_W;
    sampleCanvas.height = SAMPLE_H;
    const sample = sampleCanvas.getContext("2d")!;
    const parade = scope.createImageData(SCOPE_W, SCOPE_H);
    const digits = document.getElementById("digits")!;
    let shownClipName = "";
    const flag = document.getElementById("flag")!;
    const playhead = document.getElementById("playhead")!;
    const title = document.getElementById("super")!;
    const meta = document.getElementById("meta")!;
    const grab = document.getElementById("grab")!;

    const frames: HTMLElement[] = [];
    const frameCtx: CanvasRenderingContext2D[] = [];
    const frameLabel: HTMLElement[] = [];
    const frameHolds: number[] = [];
    for (let i = 0; i < FRAMES; i++) {
      frames.push(document.getElementById("frame-" + String(i))!);
      frameCtx.push((document.getElementById("thumb-" + String(i)) as HTMLCanvasElement).getContext("2d")!);
      frameLabel.push(document.getElementById("stamp-" + String(i))!);
      frameHolds.push(-100000);
    }

    const images: HTMLImageElement[] = [];
    for (const shot of SHOTS) images.push(document.getElementById(shot.image) as HTMLImageElement);

    let ready = false;
    let drawn = false;
    let start = -1;
    let dragging = false;
    let free = false;
    let dragX = START_X + 130;
    let shown = -1;
    let handle = 0;
    const levels: number[] = [0, 0, 0];

    function drawStrips(): void {
      const strips: Clip[] = [V1[0], V1[1], V1[2], V1[3], V2[0]];
      for (let i = 0; i < strips.length; i++) {
        const clip = strips[i];
        const canvas = document.getElementById("strip-" + String(i)) as HTMLCanvasElement;
        const ctx = canvas.getContext("2d")!;
        const tile = 124;
        const count = Math.ceil(canvas.width / tile);
        for (let t = 0; t < count; t++) {
          ctx.save();
          ctx.translate(t * tile, 0);
          ctx.beginPath();
          ctx.rect(0, 0, tile - 2, canvas.height);
          ctx.clip();
          // A tile is a taller slice than the frame, so the picture is centred in it.
          const width = canvas.height * ASPECT;
          ctx.translate((tile - width) / 2, 0);
          drawShot(ctx, images, clip, clip.x + ((t + 0.5) / count) * clip.width, width, canvas.height);
          ctx.restore();
        }
      }
    }

    function drawWaves(): void {
      for (let track = 0; track < AUDIO.length; track++) {
        for (let i = 0; i < AUDIO[track].length; i++) {
          const canvas = document.getElementById("wave-" + String(track) + "-" + String(i)) as HTMLCanvasElement;
          const ctx = canvas.getContext("2d")!;
          const samples = ENVELOPES[track][i];
          const middle = canvas.height / 2;
          ctx.fillStyle = track === 2 ? "rgba(206, 202, 170, 0.9)" : "rgba(150, 196, 170, 0.9)";
          for (let s = 0; s < samples.length; s++) {
            const half = samples[s] * (middle - 6);
            ctx.fillRect(s * 4, middle - half, 2.4, Math.max(2, half * 2));
          }
        }
      }
    }

    function show(x: number, time: number): void {
      // The picture, the scope and the title only change when the playhead does. The clock
      // doesn't wait for the shots to decode: until they have, the readouts move and the
      // pictures stay empty, and the first frame after that draws them where the playhead is.
      if (x !== shown || ready !== drawn) {
        shown = x;
        if (ready !== drawn) {
          drawn = ready;
          for (let i = 0; i < FRAMES; i++) frameHolds[i] = -100000;
        }
        if (ready) drawProgramme(viewCtx, images, x, VIEW_W, VIEW_H);
        const total = framesAt(x);
        const frame = total % FPS;
        const seconds = Math.floor(total / FPS);
        const stamp = two(seconds % 60) + ":" + two(frame);
        digits.textContent = stamp;
        flag.textContent = two(Math.floor(seconds / 60)) + ":" + stamp;
        playhead.style.transform = "translateX(" + x.toFixed(2) + "px)";
        showScrub((x / LANE) * 100);
        const top = clipAt(V2, x);
        const playing = top !== null ? top : clipAt(V1, x);
        meta.textContent = (playing === null ? "—" : playing.name.split(" ")[0]) + " · 24 fps · 6K";
        const shownName = playing === null ? "—" : playing.name;
        if (shownName !== shownClipName) {
          shownClipName = shownName;
          setClipName(shownName);
          let length = "—";
          if (playing !== null) {
            const span = Math.max(1, Math.round((framesAt(playing.x + playing.width) - framesAt(playing.x)) / FPS));
            length = two(Math.floor(span / 3600)) + ":" + two(Math.floor(span / 60) % 60) + ":" + two(span % 60);
          }
          setClipLength(length);
        }
        const fade = Math.min(x - TITLE.x, TITLE.x + TITLE.width - x) / 24;
        title.style.opacity = String(clamp(fade, 0, 1));

        const position = x / FRAME_STEP;
        const nearest = Math.round(position);
        for (let k = -6; k <= 6; k++) {
          const index = nearest + k;
          const slot = ((index % FRAMES) + FRAMES) % FRAMES;
          const node = frames[slot];
          if (frameHolds[slot] !== index) {
            frameHolds[slot] = index;
            if (ready) drawProgramme(frameCtx[slot], images, index * FRAME_STEP, 300, 168);
            const at = framesAt(index * FRAME_STEP);
            frameLabel[slot].textContent = two(Math.floor(at / FPS) % 60) + ":" + two(at % FPS);
          }
          const offset = index - position;
          const distance = Math.abs(offset);
          const scale = ribbonWidth(distance) / 150;
          const shift = (offset < 0 ? -1 : 1) * ribbonOffset(distance);
          node.style.transform = "translateX(" + shift.toFixed(2) + "px) scale(" + scale.toFixed(4) + ")";
          node.style.opacity = String(clamp(1 - distance * 0.14, 0, 1));
          node.style.zIndex = String(20 - Math.round(distance));
          frameLabel[slot].style.opacity = distance < 2.5 ? "1" : "0";
        }
      }
      // The scope is sampled afresh every frame, and the meters ride the sound.
      if (ready) drawParade(scope, sample, view, parade);
      for (let track = 0; track < 3; track++) {
        const flutter = 0.86 + 0.14 * Math.sin(time / 47 + track * 2.1) * Math.sin(time / 131 + track);
        const target = levelAt(track, x) * flutter;
        levels[track] += (target - levels[track]) * 0.35;
        showLevel[track](Math.round(levels[track] * 100));
      }
    }

    function frame(time: number): void {
      handle = window.requestAnimationFrame(frame);
      if (start < 0) start = time;
      const elapsed = time - start;
      show(dragging || free || elapsed > 3000 ? dragX : scriptedX(elapsed), time);
    }

    function laneX(event: PointerEvent): number {
      const rect = grab.getBoundingClientRect();
      return clamp(event.clientX - rect.left, 0, LANE);
    }

    function onDown(event: PointerEvent): void {
      dragging = true;
      dragX = laneX(event);
      grab.setPointerCapture(event.pointerId);
    }

    function onMove(event: PointerEvent): void {
      if (dragging) dragX = laneX(event);
    }

    function onUp(event: PointerEvent): void {
      if (!dragging) return;
      dragging = false;
      free = true;
      grab.releasePointerCapture(event.pointerId);
    }

    // R replays the opening, unless the key is being typed into a field.
    function onKey(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key === "r" || event.key === "R") {
        start = -1;
        dragX = START_X + 130;
        dragging = false;
        free = false;
      }
    }

    async function load(): Promise<void> {
      try {
        for (const image of images) await image.decode();
      } catch (error) {
        console.log("cutline: a shot didn't decode");
      }
      drawStrips();
      drawWaves();
      ready = true;
    }

    load();
    handle = window.requestAnimationFrame(frame);
    grab.addEventListener("pointerdown", onDown);
    grab.addEventListener("pointermove", onMove);
    grab.addEventListener("pointerup", onUp);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(handle);
      grab.removeEventListener("pointerdown", onDown);
      grab.removeEventListener("pointermove", onMove);
      grab.removeEventListener("pointerup", onUp);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  return (
    <div className="app">
      <div className="top"></div>
      <div className="title">Dune Run<span>Cut 7</span></div>
      <SegmentedControl aria-label="Workspace" defaultValue="edit">
        <SegmentedControlIndicator />
        <SegmentedControlItem value="media">Media</SegmentedControlItem>
        <SegmentedControlItem value="edit">Edit</SegmentedControlItem>
        <SegmentedControlItem value="color">Color</SegmentedControlItem>
        <SegmentedControlItem value="sound">Sound</SegmentedControlItem>
      </SegmentedControl>
      <div className="avatars">
        <Avatar style={{ background: "#6d6d72" }}><AvatarFallback>M</AvatarFallback></Avatar>
        <Avatar style={{ background: "#9a9aa0" }}><AvatarFallback>J</AvatarFallback></Avatar>
        <Avatar style={{ background: "#c9c9cd" }}><AvatarFallback>R</AvatarFallback></Avatar>
      </div>
      <Button id="export" className="export">Export</Button>

      <div className="stage"></div>
      <div className="viewer">
        <canvas id="view" width={VIEW_W} height={VIEW_H}></canvas>
        <i className="guide v" style={{ left: "220.5px" }}></i>
        <i className="guide v" style={{ left: "441px" }}></i>
        <i className="guide h" style={{ top: "99px" }}></i>
        <i className="guide h" style={{ top: "198px" }}></i>
        <div id="super" className="super">Dune Run</div>
      </div>

      <div className="below">
        <div className="timecode">
          <div className="t">00:01:<em id="digits">42:05</em></div>
          <div id="meta" className="m">A014 · 24 fps · 6K</div>
        </div>
        <div className="transport">
          {TRANSPORT.map((control) => (
            <Tooltip key={control.name}>
              <TooltipTrigger className={control.name === "Pause" ? "on" : ""} aria-label={control.name}>
                <svg viewBox="0 0 10 10"><path d={control.path} /></svg>
              </TooltipTrigger>
              <TooltipContent>{control.name}</TooltipContent>
            </Tooltip>
          ))}
        </div>
        <Scrub />
      </div>

      <div className="side">
        <section className="panel">
          <div className="label"><span>Parade</span><b>Rec. 709</b></div>
          <div className="scope">
            <canvas id="scope" width={SCOPE_W} height={SCOPE_H}></canvas>
            <i style={{ top: "21px" }}></i><i style={{ top: "42px" }}></i><i style={{ top: "63px" }}></i>
          </div>
        </section>
        <section className="panel">
          <div className="label"><span>Primaries</span><b>Dusk 03</b></div>
          <div className="wheels">
            <div className="wheel"><i style={{ "--x": "24px", "--y": "30px" } as any}></i>Lift<em>-0.02</em></div>
            <div className="wheel"><i style={{ "--x": "29px", "--y": "25px" } as any}></i>Gamma<em>+0.04</em></div>
            <div className="wheel"><i style={{ "--x": "32px", "--y": "22px" } as any}></i>Gain<em>+0.11</em></div>
          </div>
        </section>
        <section className="panel grow">
          <div className="label"><span>Clip</span><b id="clip-name">{clipName}</b></div>
          <div className="rows">
            <span>Duration</span><b>{clipLength}</b>
            <span>Speed</span>
            <NumberInput id="speed" aria-label="Speed" defaultValue={1} format={{ style: "percent" }}>
              <NumberInputGroup className="field"><NumberInputControl /></NumberInputGroup>
            </NumberInput>
            <span>Opacity</span>
            <NumberInput aria-label="Opacity" defaultValue={100} format={{ minimumFractionDigits: 1, maximumFractionDigits: 1 }}>
              <NumberInputGroup className="field"><NumberInputControl /></NumberInputGroup>
            </NumberInput>
            <span>Zoom</span>
            <NumberInput aria-label="Zoom" defaultValue={1} format={{ minimumFractionDigits: 3, maximumFractionDigits: 3 }}>
              <NumberInputGroup className="field"><NumberInputControl /></NumberInputGroup>
            </NumberInput>
          </div>
        </section>
      </div>

      <div className="ribbon">
        {FRAME_SLOTS.map((slot) => (
          <div key={slot} id={"frame-" + String(slot)} className="frame" style={{ opacity: 0 }}>
            <canvas id={"thumb-" + String(slot)} width={300} height={168}></canvas>
            <u id={"stamp-" + String(slot)}></u>
          </div>
        ))}
        <div className="centre"></div>
      </div>

      <div className="timeline">
        <div className="ruler">
          {TICKS.map((second) => {
            const x = START_X + (second - START_SECONDS) * PX_PER_SECOND;
            const major = second % 4 === 0;
            return (
              <div key={second}>
                <i style={{ left: x.toFixed(1) + "px", height: major ? "10px" : "5px" }}></i>
                {major && <span style={{ left: (x + 5).toFixed(1) + "px" }}>{"01:" + two(second - 60)}</span>}
              </div>
            );
          })}
        </div>

        <div className="track" style={{ top: "27px", height: "52px" }}>
          <div className="head"><Level index={3} start={0} />V2</div>
          <div className="lane">
            <div className="clip text" style={{ left: String(TITLE.x) + "px", width: String(TITLE.width) + "px" }}><div className="n">Title · Dune Run</div></div>
            <Strip id="strip-4" clip={V2[0]} selected={false} />
          </div>
        </div>
        <div className="track" style={{ top: "81px", height: "86px" }}>
          <div className="head"><Level index={4} start={0} />V1</div>
          <div className="lane">
            {V1.map((clip, index) => <Strip key={clip.name} id={"strip-" + String(index)} clip={clip} selected={index === 2} />)}
            {DISSOLVES.map((at) => <i key={at} className="dissolve" style={{ left: String(at) + "px" }}></i>)}
            <div className="keys" style={{ left: "350px", width: "300px" }}>
              <i style={{ left: "40px" }}></i><i style={{ left: "118px" }}></i><i style={{ left: "226px" }}></i>
            </div>
          </div>
        </div>
        <div className="track" style={{ top: "169px", height: "54px" }}>
          <div className="head"><Level index={0} start={72} />A1</div>
          <div className="lane">{A1.map((region, index) => <Wave key={region.name} track={0} index={index} region={region} music={false} />)}</div>
        </div>
        <div className="track" style={{ top: "225px", height: "54px" }}>
          <div className="head"><Level index={1} start={48} />A2</div>
          <div className="lane">{A2.map((region, index) => <Wave key={region.name} track={1} index={index} region={region} music={false} />)}</div>
        </div>
        <div className="track" style={{ top: "281px", height: "84px" }}>
          <div className="head"><Level index={2} start={86} />M1</div>
          <div className="lane">{M1.map((region, index) => <Wave key={region.name} track={2} index={index} region={region} music={true} />)}</div>
        </div>

        <div id="playhead" className="playhead" style={{ transform: "translateX(" + String(START_X) + "px)" }}><b id="flag">01:42:05</b></div>
        <div id="grab" className="grab"></div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
