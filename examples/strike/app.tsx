// Strike, a dense trading terminal for one pair on one screen: a command line, the last price, a
// candle chart with a volume profile and two liquidity walls, a cumulative depth chart, an order
// book, a trade tape and a position, PnL and ticket row. The feed is a function of the frame
// clock: the book and the tape change every 100 ms, the price every 250 ms, and every four seconds
// a large buy eats a third of the ask wall, which then refills. Three canvases redraw every frame.

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@ui-sdk/react/button";
import { Meter, MeterIndicator, MeterTrack } from "@ui-sdk/react/meter";
import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";

const AMBER = "#ff9f1a";
const BID = "95,174,124";
const ASK = "200,99,90";
const DIM = "#7d776a";

// The feed's clock, in milliseconds.
const TICK = 100; // the book and the tape
const PRICE_TICK = 250;
const CYCLE = 4000; // one large buy and one refill
const BUY_AT = 900;
const WALL_DROP = 300;
const REFILL_AT = 1900;
const WALL_REFILL = 400;
const INVERT = 120; // a changed digit stays inverted this long

const LAST = 3482.16;
const ENTRY = 3391.2;
const POSITION = 12.4;
const OPEN = LAST / 1.0284;
const ASK_WALL = 3487;
const BID_WALL = 3478.5;
const ASK_WALL_SIZE = 412.3;
const BID_WALL_SIZE = 388.1;
const BOOK_ROWS = 12;
const TAPE_ROWS = 15;

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function mix(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}

// A hash of two integers to [0, 1): the feed's only source of randomness, so every frame of it
// can be computed again from its time.
function hash(a: number, b: number): number {
  let h = (a * 374761393 + b * 668265263 + 974711) % 4294967296;
  h = ((h ^ (h >>> 13)) * 1274126177) % 4294967296;
  h = (h ^ (h >>> 16)) >>> 0;
  return h / 4294967296;
}

// Smooth one-dimensional value noise in [0, 1].
function noise(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const s = f * f * (3 - 2 * f);
  return mix(hash(i, seed), hash(i + 1, seed), s);
}

function pad2(n: number): string {
  return n < 10 ? "0" + String(n) : String(n);
}

// 3482.16 as "3,482.16".
function money(value: number, digits: number): string {
  const fixed = Math.abs(value).toFixed(digits);
  const dot = fixed.indexOf(".");
  let whole = dot < 0 ? fixed : fixed.slice(0, dot);
  const rest = dot < 0 ? "" : fixed.slice(dot);
  let out = "";
  while (whole.length > 3) {
    out = "," + whole.slice(whole.length - 3) + out;
    whole = whole.slice(0, whole.length - 3);
  }
  return (value < 0 ? "−" : "") + whole + out + rest;
}

function clockAt(time: number): string {
  const seconds = 14 * 3600 + 32 * 60 + 47 + Math.floor(time / 1000);
  return pad2(Math.floor(seconds / 3600) % 24) + ":" + pad2(Math.floor(seconds / 60) % 60) + ":" + pad2(seconds % 60);
}

// ---- The price -----------------------------------------------------------------------------

// The price at a price tick. Within a cycle it wobbles around the last price, steps up through
// three ticks after the large buy and eases back by the end, so the cycle closes where it began.
function tickPrice(index: number): number {
  const perCycle = CYCLE / PRICE_TICK;
  const k = ((index % perCycle) + perCycle) % perCycle;
  const wobble = k === 0 ? 0 : (hash(index, 11) - 0.5) * 0.26;
  let bump = 0;
  if (k >= 4) bump = 0.42;
  if (k >= 5) bump = 0.8;
  if (k >= 6) bump = 1.14;
  if (k > 7) bump = 1.14 * (1 - (k - 7) / (perCycle - 7));
  return Math.round((LAST + wobble + bump) * 100) / 100;
}

// The price drawn at a time: linear between its ticks.
function priceAt(time: number): number {
  const index = Math.floor(time / PRICE_TICK);
  return mix(tickPrice(index), tickPrice(index + 1), (time - index * PRICE_TICK) / PRICE_TICK);
}

// How much of the ask wall is left at a time: the large buy takes a third, the refill returns it.
function wallAt(time: number): number {
  const t = ((time % CYCLE) + CYCLE) % CYCLE;
  if (t < BUY_AT) return 1;
  if (t < REFILL_AT) return 1 - 0.33 * clamp01((t - BUY_AT) / WALL_DROP);
  return 0.67 + 0.33 * clamp01((t - REFILL_AT) / WALL_REFILL);
}

// ---- The order book --------------------------------------------------------------------------

interface Level {
  price: number;
  size: number;
  total: number;
  wall: boolean;
  changed: boolean;
}

// A level's size at a tick: it keeps the size it took at its last change, and about a third of
// the levels change on any tick. `level` is the price in half-dollar ticks.
function levelSize(level: number, tick: number): number {
  let last = tick - 40;
  for (let t = tick; t > tick - 40; t--) {
    if (hash(level, t) < 0.33) {
      last = t;
      break;
    }
  }
  return 2 + hash(level * 7 + 1, last) * 38;
}

function bookSide(asks: boolean, tick: number): Level[] {
  const time = tick * TICK;
  const base = Math.floor(tickPrice(Math.floor(time / PRICE_TICK)) * 2);
  const rows: Level[] = [];
  let total = 0;
  for (let i = 0; i < BOOK_ROWS; i++) {
    const level = asks ? base + 1 + i : base - i;
    const price = level / 2;
    let size = levelSize(level, tick);
    let changed = hash(level, tick) < 0.33;
    let wall = false;
    if (price === ASK_WALL) {
      const left = wallAt(time);
      size = ASK_WALL_SIZE * left;
      wall = true;
      changed = left !== wallAt(time - TICK);
    } else if (price === BID_WALL) {
      size = BID_WALL_SIZE;
      wall = true;
      changed = false;
    }
    total += size;
    rows.push({ price: price, size: size, total: total, wall: wall, changed: changed });
  }
  return rows;
}

// ---- The tape --------------------------------------------------------------------------------

interface Print {
  key: number;
  price: number;
  size: number;
  buy: boolean;
  large: boolean;
  at: string;
}

function printsAt(tick: number): Print[] {
  const time = tick * TICK;
  const inCycle = ((time % CYCLE) + CYCLE) % CYCLE;
  const price = tickPrice(Math.floor(time / PRICE_TICK));
  const roll = hash(tick, 77);
  const count = roll < 0.5 ? 1 : roll < 0.85 ? 2 : 3;
  const prints: Print[] = [];
  for (let j = 0; j < count; j++) {
    const large = j === 0 && (inCycle === BUY_AT || inCycle === 2700);
    const buy = inCycle === BUY_AT ? true : inCycle === 2700 ? false : hash(tick * 4 + j, 5) > 0.42;
    const size = large ? (inCycle === BUY_AT ? 84.2 : 41.7) : 0.05 + hash(tick * 4 + j, 9) * hash(tick * 4 + j, 10) * 6;
    const drift = large ? 0 : (hash(tick * 4 + j, 13) - 0.5) * 0.36;
    prints.push({ key: tick * 4 + j, price: Math.round((price + drift) * 100) / 100, size: size, buy: buy, large: large, at: clockAt(time) });
  }
  return prints;
}

// The newest prints first.
function tapeAt(tick: number): Print[] {
  const rows: Print[] = [];
  for (let t = tick; rows.length < TAPE_ROWS; t--) {
    const prints = printsAt(t);
    for (let j = prints.length - 1; j >= 0 && rows.length < TAPE_ROWS; j--) rows.push(prints[j]);
  }
  return rows;
}

// ---- Candles ---------------------------------------------------------------------------------

interface Candle {
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number;
}

const CANDLES = 64;

function seedCandles(): Candle[] {
  const candles: Candle[] = [];
  let price = 3450;
  for (let i = 0; i < CANDLES; i++) {
    const drift = (noise(i / 7, 3) - 0.5) * 5 + (i > 52 ? 1.5 : 0.5) + (i > 30 && i < 38 ? -1.8 : 0);
    const open = price;
    const close = open + drift + (hash(i, 21) - 0.5) * 2.6;
    candles.push({
      open: open,
      close: close,
      high: Math.max(open, close) + hash(i, 22) * 1.6,
      low: Math.min(open, close) - hash(i, 23) * 1.6,
      volume: 0.2 + hash(i, 24) * 0.8 + (i > 46 ? 0.5 : 0),
    });
    price = close;
  }
  // Slide the whole walk so the last close is the last price.
  const shift = LAST - candles[CANDLES - 1].close;
  for (const candle of candles) {
    candle.open += shift;
    candle.close += shift;
    candle.high += shift;
    candle.low += shift;
  }
  return candles;
}

// ---- Drawing ---------------------------------------------------------------------------------

const CHART_W = 624;
const CHART_H = 392;
const DEPTH_W = 624;
const DEPTH_H = 228;
const PNL_W = 200;
const PNL_H = 38;
const FONT = '500 9.5px "Geist Mono"';

function context(canvas: HTMLCanvasElement, width: number, height: number): CanvasRenderingContext2D | null {
  const ratio = Math.max(1, window.devicePixelRatio);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  if (ctx !== null) ctx.scale(ratio, ratio);
  return ctx;
}

interface ChartWall {
  price: number;
  colour: string;
  label: string;
  left: number;
}

interface ChartScale {
  low: number;
  high: number;
  profile: number[];
  peak: number;
}

const PAD_TOP = 40;
const PAD_BOTTOM = 74;
const PAD_RIGHT = 124;
const PLOT_W = CHART_W - PAD_RIGHT;
const PLOT_H = CHART_H - PAD_TOP - PAD_BOTTOM;
const BAR_W = PLOT_W / CANDLES;
const BINS = 44;

function chartScale(candles: Candle[]): ChartScale {
  let low = 3474;
  let high = 3489;
  for (const candle of candles) {
    if (candle.low < low) low = candle.low;
    if (candle.high > high) high = candle.high;
  }
  low -= 3;
  high += 4;
  // The volume profile: each candle's volume spread over the price bins it covers.
  const profile: number[] = [];
  let peak = 0;
  for (let b = 0; b < BINS; b++) {
    const price = low + ((high - low) * (b + 0.5)) / BINS;
    let sum = 0;
    for (const candle of candles) if (price >= candle.low && price <= candle.high) sum += candle.volume;
    profile.push(sum);
    if (sum > profile[peak]) peak = b;
  }
  return { low: low, high: high, profile: profile, peak: peak };
}

function drawChart(ctx: CanvasRenderingContext2D, candles: Candle[], scale: ChartScale, price: number, wall: number): number {
  const y = (value: number) => PAD_TOP + (1 - (value - scale.low) / (scale.high - scale.low)) * PLOT_H;
  ctx.clearRect(0, 0, CHART_W, CHART_H);
  ctx.font = FONT;
  ctx.textBaseline = "middle";

  // Grid and the time axis.
  for (let g = 0; g < 6; g++) {
    ctx.fillStyle = "rgba(255,255,255,.05)";
    ctx.fillRect(0, Math.round(y(scale.low + ((scale.high - scale.low) * (g + 0.5)) / 6)), PLOT_W, 0.5);
  }
  ctx.textAlign = "left";
  for (let i = 4; i < CANDLES; i += 10) {
    ctx.fillStyle = "rgba(255,255,255,.04)";
    ctx.fillRect(Math.round(i * BAR_W), PAD_TOP, 0.5, CHART_H - PAD_TOP - 18);
    ctx.fillStyle = DIM;
    ctx.fillText(pad2(9 + Math.floor((i * 5) / 60)) + ":" + pad2((i * 5) % 60), i * BAR_W + 4, CHART_H - 9);
  }

  // The volume profile, with its point of control in amber.
  const profilePeak = scale.profile[scale.peak];
  const binH = PLOT_H / BINS - 1.5;
  for (let b = 0; b < BINS; b++) {
    const at = y(scale.low + ((scale.high - scale.low) * (b + 0.5)) / BINS);
    const width = (scale.profile[b] / profilePeak) * 86;
    ctx.fillStyle = b === scale.peak ? AMBER : "rgba(190,184,170,.32)";
    ctx.fillRect(CHART_W - 60 - width, at - binH / 2, width, binH);
  }
  ctx.fillStyle = AMBER;
  const pocX = CHART_W - 60 - 86 - 26;
  const pocY = y(scale.low + ((scale.high - scale.low) * (scale.peak + 0.5)) / BINS);
  // The label is an orange chip the height of the text at the bar's left end, black text on it,
  // the same treatment as the last-price tag.
  ctx.textAlign = "left";
  const pocText = "POC";
  const pocChipX = CHART_W - 60 - 86;
  const pocChipW = ctx.measureText(pocText).width + 8;
  ctx.fillStyle = AMBER;
  ctx.fillRect(pocChipX, pocY - 11, pocChipW, 15);
  ctx.fillStyle = "#000";
  ctx.fillText(pocText, pocChipX + 4, pocY + 2);

  // The price axis, leaving room for the last price's tag.
  const lastY = y(price);
  ctx.textAlign = "right";
  ctx.fillStyle = DIM;
  for (let g = 0; g < 6; g++) {
    const value = scale.low + ((scale.high - scale.low) * (g + 0.5)) / 6;
    if (Math.abs(y(value) - lastY) >= 16) ctx.fillText(money(value, 2), CHART_W - 8, y(value));
  }

  // Two moving averages over the closes.
  const average = (span: number, colour: string) => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let sum = 0;
    for (let i = 0; i < CANDLES; i++) {
      sum += candles[i].close;
      if (i >= span) sum -= candles[i - span].close;
      const mean = sum / Math.min(i + 1, span);
      if (i === 0) ctx.moveTo(BAR_W / 2, y(mean));
      else ctx.lineTo(i * BAR_W + BAR_W / 2, y(mean));
    }
    ctx.stroke();
  };
  average(21, "rgba(242,240,234,.55)");
  average(55, "rgba(255,159,26,.6)");

  // Candles and their volume.
  for (let i = 0; i < CANDLES; i++) {
    const candle = candles[i];
    const colour = candle.close >= candle.open ? BID : ASK;
    const centre = i * BAR_W + BAR_W / 2;
    const top = y(Math.max(candle.open, candle.close));
    const bottom = y(Math.min(candle.open, candle.close));
    ctx.fillStyle = "rgb(" + colour + ")";
    ctx.fillRect(centre - 0.5, y(candle.high), 1, y(candle.low) - y(candle.high));
    ctx.beginPath();
    ctx.rect(centre - BAR_W * 0.31, top, BAR_W * 0.62, Math.max(1.5, bottom - top));
    ctx.fill();
    const volume = candle.volume * 34;
    ctx.fillStyle = "rgba(" + colour + ",.52)";
    ctx.fillRect(centre - BAR_W * 0.31, CHART_H - 22 - volume, BAR_W * 0.62, volume);
  }

  // The liquidity walls, each with a bar for the size resting there.
  ctx.textAlign = "left";
  const walls: ChartWall[] = [
    { price: ASK_WALL, colour: ASK, label: "ASK WALL " + String(Math.round(ASK_WALL_SIZE * wall)), left: wall },
    { price: BID_WALL, colour: BID, label: "BID WALL " + String(Math.round(BID_WALL_SIZE)), left: 1 },
  ];
  for (const item of walls) {
    const at = Math.round(y(item.price));
    ctx.fillStyle = "rgb(" + item.colour + ")";
    ctx.fillRect(0, at - 0.5, PLOT_W, 1);
    ctx.fillRect(PLOT_W - 4 - 60 * item.left, at - 3, 4 + 60 * item.left, 6);
  }
  // Labels after every line and bar, each on its own patch of background, well clear of the
  // price line so the candles behind them cannot touch the glyphs.
  for (const item of walls) {
    const at = Math.round(y(item.price));
    ctx.fillStyle = "rgb(" + item.colour + ")";
    if (item.price > LAST) {
      ctx.textAlign = "left";
      ctx.fillText(item.label, 10, at - 8);
    } else {
      // Right-aligned against the price axis, where no candle reaches, on a panel chip.
      ctx.textAlign = "right";
      const right = CHART_W - 64;
      const width = ctx.measureText(item.label).width;
      ctx.fillStyle = "#0a0a0a";
      ctx.fillRect(right - width - 6, at - 5, width + 12, 14);
      ctx.fillStyle = "rgb(" + item.colour + ")";
      ctx.fillText(item.label, right, at + 6);
    }
  }
  ctx.textAlign = "left";

  // The last price: a dashed line across the chart and a square on the live candle.
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = "rgba(255,159,26,.9)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, Math.round(lastY) + 0.5);
  ctx.lineTo(CHART_W, Math.round(lastY) + 0.5);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = AMBER;
  ctx.fillRect((CANDLES - 0.5) * BAR_W - 3, lastY - 3, 6, 6);
  return lastY;
}

interface DepthWall {
  step: number;
  size: number;
  label: string;
}

interface DepthSide {
  dir: number;
  colour: string;
  walls: DepthWall[];
}

const DEPTH_STEPS = 150;
const DEPTH_MID = DEPTH_W / 2;
const DEPTH_BASE = DEPTH_H - 22;
const DEPTH_TOP = 46;
const DEPTH_HALF = DEPTH_MID - 6;

// What one step of the depth chart adds to the cumulative size at a time. A step takes a new size
// every 1.8 s, each on its own phase, and moves to it linearly over 200 ms.
function depthStep(side: number, i: number, time: number): number {
  const period = 1800;
  const shifted = time + hash(i, side + 40) * period + period * 4;
  const epoch = Math.floor(shifted / period);
  const t = clamp01((shifted - epoch * period) / 200);
  const from = 0.25 + hash(i * 2 + side, epoch - 1) * 0.9;
  const to = 0.25 + hash(i * 2 + side, epoch) * 0.9;
  return mix(from, to, t);
}

function drawDepth(ctx: CanvasRenderingContext2D, time: number, wall: number): void {
  ctx.clearRect(0, 0, DEPTH_W, DEPTH_H);
  ctx.font = FONT;
  ctx.textBaseline = "middle";

  // Bids to the left of the mid price, asks to the right, each with two walls.
  const sides: DepthSide[] = [
    {
      dir: -1,
      colour: BID,
      walls: [
        { step: 32, size: 46, label: "388 ETH · 3,478.5" },
        { step: 96, size: 30, label: "251 ETH" },
      ],
    },
    {
      dir: 1,
      colour: ASK,
      walls: [
        { step: 42, size: 52 * wall, label: String(Math.round(ASK_WALL_SIZE * wall)) + " ETH · 3,487.0" },
        { step: 110, size: 24, label: "204 ETH" },
      ],
    },
  ];
  // The scale holds still: the totals at rest, with the walls whole.
  const full = DEPTH_STEPS * 0.7 + 76 + 12;
  for (const side of sides) {
    const dir = side.dir;
    const points: number[] = [];
    let total = 0;
    for (let i = 0; i <= DEPTH_STEPS; i++) {
      total += depthStep(dir, i, time);
      for (const item of side.walls) if (i === item.step) total += item.size;
      points.push(total);
    }
    const x = (i: number) => DEPTH_MID + dir * (4 + (i / DEPTH_STEPS) * DEPTH_HALF);
    const y = (value: number) => DEPTH_BASE - (value / full) * (DEPTH_BASE - DEPTH_TOP);

    ctx.fillStyle = "rgba(" + side.colour + ",.26)";
    ctx.beginPath();
    ctx.moveTo(x(0), DEPTH_BASE);
    for (let i = 0; i <= DEPTH_STEPS; i++) {
      ctx.lineTo(x(i), y(i === 0 ? 0 : points[i - 1]));
      ctx.lineTo(x(i), y(points[i]));
    }
    ctx.lineTo(x(DEPTH_STEPS), DEPTH_BASE);
    ctx.fill();

    ctx.fillStyle = AMBER;
    for (const item of side.walls) {
      const top = y(points[item.step]);
      ctx.fillRect(x(item.step) - 0.5, top, 1, DEPTH_BASE - top);
      ctx.fillRect(x(item.step) - 3, top - 3, 6, 6);
    }

    ctx.strokeStyle = "rgb(" + side.colour + ")";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= DEPTH_STEPS; i++) {
      const before = y(i === 0 ? 0 : points[i - 1]);
      if (i === 0) ctx.moveTo(x(i), before);
      else ctx.lineTo(x(i), before);
      ctx.lineTo(x(i), y(points[i]));
    }
    ctx.stroke();

    ctx.fillStyle = "#fff";
    ctx.textAlign = dir < 0 ? "right" : "left";
    for (const item of side.walls) ctx.fillText(item.label, x(item.step) - dir * 8, y(points[item.step]) - 12);
  }

  ctx.fillStyle = "rgba(255,255,255,.35)";
  ctx.fillRect(DEPTH_MID - 0.5, DEPTH_TOP - 6, 1, DEPTH_BASE - DEPTH_TOP + 6);
  ctx.textAlign = "center";
  const axis = ["3,465", "3,471", "3,476", "3,482", "3,488", "3,494", "3,499"];
  for (let i = 0; i < axis.length; i++) {
    ctx.fillStyle = i === 3 ? "#fff" : DIM;
    ctx.fillText(axis[i], DEPTH_MID + (((i - 3) * DEPTH_HALF) / 3) * 0.94, DEPTH_H - 9);
  }
}

// The open PnL as a line: one point per price tick, the newest at the right edge.
function drawPnl(ctx: CanvasRenderingContext2D, time: number): void {
  ctx.clearRect(0, 0, PNL_W, PNL_H);
  const newest = Math.floor(time / PRICE_TICK);
  ctx.strokeStyle = "#5fae7c";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let j = 0; j <= 100; j++) {
    const index = newest - (100 - j);
    const trend = noise(index / 14, 31) * 0.5 + (j / 100) * 0.6;
    const live = (tickPrice(index) - LAST) * 0.22;
    const at = PNL_H - 6 - clamp01(trend * 0.8 + live) * 28;
    if (j === 0) ctx.moveTo(0, at);
    else ctx.lineTo(j * 2, at);
  }
  ctx.stroke();
}

// ---- The page ----------------------------------------------------------------------------------

function PanelTitle(props: { index: string; name: string; children?: ReactNode }) {
  return (
    <div className="panel-title label">
      <b>
        <em>{props.index}</em>
        {props.name}
      </b>
      {props.children}
    </div>
  );
}

function Chips(props: { name: string; value: string; options: string[] }) {
  return (
    <Tabs className="chips" defaultValue={props.value}>
      <TabsList className="chips-list" aria-label={props.name}>
        {props.options.map((option) => (
          <TabsTab key={option} value={option} className="chip">
            {option}
          </TabsTab>
        ))}
      </TabsList>
    </Tabs>
  );
}

function BookRow(props: { level: Level; ask: boolean; deepest: number }) {
  const level = props.level;
  const share = level.wall ? 96 * (level.size / (props.ask ? ASK_WALL_SIZE : BID_WALL_SIZE)) : Math.max(3, (level.total / props.deepest) * 82);
  let name = props.ask ? "book-row book-ask" : "book-row book-bid";
  if (level.wall) name += " book-wall";
  if (level.changed) name += " book-flash";
  return (
    <div className={name}>
      <Meter className="book-meter" value={share} aria-label={"Depth at " + money(level.price, 2)}>
        <MeterTrack className="book-track">
          <MeterIndicator className="book-bar" style={{ width: share.toFixed(2) + "%" }} />
        </MeterTrack>
      </Meter>
      <span>{money(level.price, 2)}</span>
      <span>{level.size.toFixed(2)}</span>
      <span>{level.total.toFixed(1)}</span>
    </div>
  );
}

function App() {
  const [tick, setTick] = useState(0);
  const [priceTick, setPriceTick] = useState(0);
  const [inverted, setInverted] = useState(false);
  const chart = useRef<HTMLCanvasElement>(null);
  const depth = useRef<HTMLCanvasElement>(null);
  const pnl = useRef<HTMLCanvasElement>(null);
  const tag = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let frame = 0;
    let origin = -1;
    let shownTick = 0;
    let shownPrice = 0;
    let shownInverted = false;
    let live = true;
    const candles = seedCandles();
    const scale = chartScale(candles);
    const liveOpen = candles[CANDLES - 2].close;
    let chartCtx: CanvasRenderingContext2D | null = null;
    let depthCtx: CanvasRenderingContext2D | null = null;
    let pnlCtx: CanvasRenderingContext2D | null = null;

    const draw = (now: number) => {
      if (!live) return;
      if (origin < 0) origin = now;
      // A scripted frame (or a timer that fires before the first animation frame) can arrive
      // earlier than the frame that set the origin: the feed must not run backwards, so the
      // clock holds at zero until the frame clock passes the origin again.
      const time = now > origin ? now - origin : 0;

      const nextTick = Math.floor(time / TICK);
      if (nextTick !== shownTick) {
        shownTick = nextTick;
        setTick(nextTick);
      }
      const nextPrice = Math.floor(time / PRICE_TICK);
      if (nextPrice !== shownPrice) {
        shownPrice = nextPrice;
        setPriceTick(nextPrice);
      }
      const nextInverted = nextPrice > 0 && time - nextPrice * PRICE_TICK < INVERT;
      if (nextInverted !== shownInverted) {
        shownInverted = nextInverted;
        setInverted(nextInverted);
      }

      // The live candle: its close is the price, its wick the range of this cycle so far.
      const price = priceAt(time);
      const inCycle = time % CYCLE;
      let high = Math.max(liveOpen, price);
      let low = Math.min(liveOpen, price);
      const first = Math.floor((time - inCycle) / PRICE_TICK);
      for (let index = first; index * PRICE_TICK <= time; index++) {
        const at = tickPrice(index);
        if (at > high) high = at;
        if (at < low) low = at;
      }
      const last = candles[CANDLES - 1];
      last.open = liveOpen;
      last.close = price;
      last.high = high + 0.5;
      last.low = low - 0.7;

      const wall = wallAt(time);
      if (chartCtx !== null) {
        const lastY = drawChart(chartCtx, candles, scale, price, wall);
        const tagEl = tag.current;
        if (tagEl !== null) {
          tagEl.style.transform = "translateY(" + (lastY - 9).toFixed(2) + "px)";
          const text = money(price, 2);
          if (tagEl.textContent !== text) tagEl.textContent = text;
        }
      }
      if (depthCtx !== null) drawDepth(depthCtx, time, wall);
      if (pnlCtx !== null) drawPnl(pnlCtx, time);

      frame = requestAnimationFrame(draw);
    };

    // Canvas text needs the face: draw only once it has loaded.
    document.fonts.load(FONT).then(() => {
      if (!live) return;
      if (chart.current !== null) chartCtx = context(chart.current, CHART_W, CHART_H);
      if (depth.current !== null) depthCtx = context(depth.current, DEPTH_W, DEPTH_H);
      if (pnl.current !== null) pnlCtx = context(pnl.current, PNL_W, PNL_H);
      frame = requestAnimationFrame(draw);
    }).catch((error: unknown) => {
      console.error(error);
    });
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, []);

  const asks = bookSide(true, tick);
  const bids = bookSide(false, tick);
  const deepest = Math.max(asks[BOOK_ROWS - 1].total, bids[BOOK_ROWS - 1].total);
  const tape = tapeAt(tick);
  const price = tickPrice(priceTick);
  const before = money(tickPrice(priceTick - 1), 2);
  const text = money(price, 2);
  const change = (price / OPEN - 1) * 100;
  const profit = (price - ENTRY) * POSITION;
  const spread = asks[0].price - bids[0].price;
  const shownAsks = asks.slice().reverse();

  return (
    <main className="window">
      <header className="titlebar">
        <div className="app-name">Strike</div>
        <div className="command" role="search" aria-label="Command">
          ETH USD DEPTH<i>GO</i>
          <u />
        </div>
        <div className="symbols">
          <b className="symbol-on">ETH +{change.toFixed(2)}</b>
          <b>
            BTC <i className="up">+0.91</i>
          </b>
          <b>
            SOL <i className="down">−1.37</i>
          </b>
          <b>
            ARB <i className="up">+5.02</i>
          </b>
        </div>
        <div className="live">
          <i />
          Live <span id="clock">{clockAt(tick * TICK)}</span>
        </div>
      </header>

      <section className="quote">
        <div className="last" id="last" aria-label={"Last price " + text}>
          {text.split("").map((digit, i) => (
            <span key={i} className={inverted && digit !== before.charAt(i) ? "digit digit-on" : "digit"}>
              {digit}
            </span>
          ))}
        </div>
        <div className="change">
          ▲ {change.toFixed(2)}%<span>Since open</span>
        </div>
        <div className="stats">
          <div>
            <span className="label">24h high</span>3,497.80
          </div>
          <div>
            <span className="label">24h low</span>3,361.05
          </div>
          <div>
            <span className="label">Volume</span>418.6K
          </div>
          <div>
            <span className="label">Funding</span>
            <i className="up">0.0104%</i>
          </div>
        </div>
      </section>

      <section className="panel" style={{ left: "16px", top: "140px", width: "624px", height: "392px" }}>
        <PanelTitle index="1" name="Price">
          <span className="ma-fast">MA 21</span>
          <span className="ma-slow">MA 55</span>
        </PanelTitle>
        <Chips name="Timeframe" value="5m" options={["1m", "5m", "15m", "1h", "1D"]} />
        <canvas ref={chart} style={{ width: "624px", height: "392px" }} />
        <div className="price-tag" ref={tag} />
      </section>

      <section className="panel" style={{ left: "16px", top: "542px", width: "624px", height: "228px" }}>
        <PanelTitle index="2" name="Depth">
          <span>±0.5%</span>
        </PanelTitle>
        <Chips name="Depth view" value="Cumulative" options={["Cumulative", "Heat"]} />
        <canvas ref={depth} style={{ width: "624px", height: "228px" }} />
      </section>

      <section className="panel card" style={{ left: "16px" }}>
        <PanelTitle index="5" name="Position" />
        <div className="card-value">
          12.40 <span>ETH</span>
        </div>
        <div className="card-line">Entry 3,391.20 · 3× long</div>
        <div className="card-line card-dim">Liq. 2,304.10</div>
      </section>
      <section className="panel card" style={{ left: "228px" }}>
        <PanelTitle index="6" name="Open PnL" />
        <div className="card-value up" id="pnl">
          +{money(profit, 2)}
        </div>
        <canvas ref={pnl} className="pnl" style={{ width: "200px", height: "38px" }} />
      </section>
      <section className="panel card" style={{ left: "440px" }}>
        <PanelTitle index="7" name="Ticket" />
        <div className="field">
          <span>Size</span>2.00 ETH
        </div>
        <div className="field">
          <span>Limit</span>3,482.00
        </div>
        <div className="actions">
          <Button className="action action-buy">
            <em>F8</em>BUY
          </Button>
          <Button className="action action-sell">
            <em>F9</em>SELL
          </Button>
        </div>
      </section>

      <section className="panel" style={{ left: "650px", top: "58px", width: "254px", height: "534px" }}>
        <PanelTitle index="3" name="Order book" />
        <Chips name="Grouping" value="0.5" options={["0.5", "1", "5"]} />
        <div className="book-head label">
          <span>Price</span>
          <span>Size</span>
          <span>Total</span>
        </div>
        <div className="book-rows" style={{ top: "46px" }}>
          {shownAsks.map((level) => (
            <BookRow key={level.price} level={level} ask={true} deepest={deepest} />
          ))}
        </div>
        <div className="book-mid">
          <b>{text}</b>
          <span>
            Spread {spread.toFixed(2)}
            <br />
            {((spread / price) * 100).toFixed(3)}%
          </span>
        </div>
        <div className="book-rows" style={{ top: "305px" }}>
          {bids.map((level) => (
            <BookRow key={level.price} level={level} ask={false} deepest={deepest} />
          ))}
        </div>
      </section>

      <section className="panel" style={{ left: "650px", top: "602px", width: "254px", height: "290px" }}>
        <PanelTitle index="4" name="Trade tape" />
        <div className="tape" id="tape">
          {tape.map((print) => (
            <div key={print.key} className={print.large ? "tape-row tape-large" : "tape-row"}>
              <span className={print.buy ? "up" : "down"}>{money(print.price, 2)}</span>
              <span>{print.size.toFixed(print.large ? 1 : 3)}</span>
              <span>{print.at}</span>
            </div>
          ))}
        </div>
      </section>

      <footer className="keys">
        <span>
          <b>F1</b>HELP
        </span>
        <span>
          <b>F2</b>BOOK
        </span>
        <span>
          <b>F3</b>TAPE
        </span>
        <span>
          <b>F4</b>DEPTH
        </span>
        <span>
          <b>F5</b>CHART
        </span>
        <span>
          <b>F8</b>BUY
        </span>
        <span>
          <b>F9</b>SELL
        </span>
        <span>
          <b>ESC</b>CANCEL
        </span>
        <span>SESSION 04</span>
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
