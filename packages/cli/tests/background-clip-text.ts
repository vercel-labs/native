// background-clip: text, and its -webkit- spelling: the box's background is painted inside the
// element's own glyphs, so `color: transparent` leaves a gradient, an image or a solid colour
// showing through the text and nothing at all beside it.
//
// The page paints the same words several ways: once with a gradient clipped to the text, once with
// a solid colour clipped to it, once with only the -webkit- spelling, and once as plain black text
// that is the reference stencil. The reference says where the glyphs are, so each clipped box is
// held to it pixel for pixel: nothing may be inked where the reference has no glyph, and nearly
// every glyph pixel must still be inked. The parsed and serialized value is read back through
// getComputedStyle and the inline style, and the multi-layer list and the `background` shorthand
// have their own boxes, and the camelCase webkitBackgroundClip is assigned and read back. Layers
// clipped to the text and to a box paint in their true bottom-to-top order, inline spans after a
// line's first run or on a later line clip to their own glyphs, and the body's text-clipped colour
// fills the canvas it propagates to while its own glyphs stay unpainted. A scrolled box's
// text-clipped colour follows its scrolled glyphs, both in a full paint and in the frame a wheel
// scroll presents, and so does a scroller nested in a text-clipped ancestor. A rounded scroller
// with a transparent border cuts its text-clipped colour at its padding box's inner curve, as its
// ordinary text is cut. A justified block's text-clipped box puts its glyphs where the justified
// text puts them. A block whose text sits in a descendant <p> clips to that text too, a transformed
// descendant's glyphs are stencilled at their layout position, an isolated descendant's glyphs are
// stencilled as a plain one's are, a nested overflow:hidden box clips its descendant glyphs out of
// the outer mask, and a vertical-rl box's glyphs are stencilled where the quarter turn paints them.
// The element's whole foreground text is stencilled, so the underline and strikeout of a clipped
// box and its text-emphasis marks are filled too; a descendant that paints in a space of its own
// (a filter, a clip path) and an absolutely positioned child still contribute their glyphs, and a
// table row's text-clipped gradient reaches the glyphs of the cell it covers.
//   node tests/background-clip-text.ts

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { decodePng } from "./png.ts";
import type { Image } from "./png.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const W = 320;
const H = 3520;

/** Each text box: 260 wide and 60 tall, at a column the reference shares. */
const BOX = { x: 20, w: 260, h: 60 };
const TOP = { gradient: 20, reference: 100, solid: 180, alias: 260, wrap: 340, textOver: 460, boxOver: 540,
  inlineRef: 620, inline: 700, lineRef: 780, line: 870, body: 960,
  scroller: 1010, rounded: 1090, roundedRef: 1180, justifyRef: 1280, justify: 1370,
  child: 1450, childRef: 1530, vert: 1610, vertRef: 1830, shift: 2050, shiftRef: 2130, isolated: 2210,
  nestedClip: 2290, nestedClipRef: 2390,
  deco: 2500, decoRef: 2580, emphasis: 2660, emphasisRef: 2740,
  filter: 2820, filterRef: 2900, clipPath: 2980, clipPathRef: 3060, abs: 3140, absRef: 3220,
  table: 3300, outer: 3400 };
/** The rounded scrollers' border box, border width and outer corner radius. */
const ROUND = { w: 280, h: 80, border: 10, radius: 30 };
/** The boxes whose inline spans clip to their own text: the second line's box is narrower. */
const INLINE = { w: 260, h: 60 };
const LINE = { w: 140, h: 80 };

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="native-window" content="width=${W}, height=${H}">
<style>
  html, body { margin: 0; }
  /* The body's background becomes the canvas's, and it is clipped to the body's own text (the
     last line of the page). A propagated background paints the whole canvas whatever clip it
     names — CSS Backgrounds 3, 2.11.2 — so the page takes its colour and the body's glyphs stay
     as transparent as the colour says. The tint is light enough that the rest of the page's
     measurements still read the page behind them as blank. */
  body { font: 400 32px/40px sans-serif; padding-top: ${TOP.body}px; color: transparent;
    background-color: rgb(240, 244, 255); background-clip: text; }
  .box { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: ${BOX.h}px; }
  /* The Tailwind pattern: a gradient, bg-clip-text and text-transparent, with the -webkit- alias
     beside the standard property, as the utility emits both. */
  #gradient { top: ${TOP.gradient}px; color: transparent;
    background-image: linear-gradient(to right, rgb(220, 20, 20), rgb(20, 20, 220));
    background-clip: text; -webkit-background-clip: text; }
  /* The same words in an opaque colour: this is where the glyphs are. */
  #reference { top: ${TOP.reference}px; color: rgb(0, 0, 0); }
  /* A solid colour clipped to the text, with the colour transparent. */
  #solid { top: ${TOP.solid}px; color: transparent;
    background-color: rgb(0, 140, 0); background-clip: text; }
  /* Only the prefixed spelling. */
  #alias { top: ${TOP.alias}px; color: transparent;
    background-image: linear-gradient(to right, rgb(220, 20, 20), rgb(20, 20, 220));
    -webkit-background-clip: text; }
  /* Text long enough to wrap, clipped to a solid colour. */
  #wrap { top: ${TOP.wrap}px; width: 120px; height: 70px; color: transparent;
    background-color: rgb(0, 0, 0); background-clip: text; }
  /* No text at all: a text-clipped background has nothing to paint inside. */
  #empty { position: absolute; left: 180px; top: 340px; width: 120px; height: 40px;
    background-color: rgb(200, 0, 0); background-clip: text; }
  /* An ordinary background still fills its own box. */
  #plain { position: absolute; left: 180px; top: 400px; width: 120px; height: 40px;
    background-color: rgb(200, 200, 200); background-clip: padding-box; }
  /* A text-clipped layer above a box-clipped one: the glyphs show the upper layer's blue over
     the lower layer's green, which fills the rest of the box. */
  #textOver { top: ${TOP.textOver}px; color: transparent;
    background-image: linear-gradient(rgb(0, 0, 220), rgb(0, 0, 220)), linear-gradient(rgb(0, 200, 0), rgb(0, 200, 0));
    background-clip: text, padding-box; }
  /* The other way round: the green layer covers the blue glyphs below it, so the box is all green. */
  #boxOver { top: ${TOP.boxOver}px; color: transparent;
    background-image: linear-gradient(rgb(0, 200, 0), rgb(0, 200, 0)), linear-gradient(rgb(0, 0, 220), rgb(0, 0, 220));
    background-clip: padding-box, text; }
  /* Inline spans that are not the first run of their line, or start on a later line: a span's
     text-clipped background lands exactly on the glyphs the reference draws in black. */
  .inl { position: absolute; left: ${BOX.x}px; width: ${INLINE.w}px; height: ${INLINE.h}px; color: rgb(0, 0, 0); }
  .ln { position: absolute; left: ${BOX.x}px; width: ${LINE.w}px; height: ${LINE.h}px; color: rgb(0, 0, 0);
    font: 400 20px/24px sans-serif; }
  #inlineRef { top: ${TOP.inlineRef}px; }
  #inline { top: ${TOP.inline}px; }
  #lineRef { top: ${TOP.lineRef}px; }
  #line { top: ${TOP.line}px; }
  /* A scroll container with a text-clipped colour: its one line of text sits on the second line
     box, half shown until the box is scrolled. No bar is drawn, and the scroll composites. */
  #scroller { top: ${TOP.scroller}px; overflow: auto; scrollbar-width: none; color: transparent;
    background-color: rgb(0, 140, 0); background-clip: text; }
  /* A rounded scroller with a wide transparent border, its glyphs packed into the corners of its
     padding box: the text-clipped colour must be cut at the padding box's inner curve, exactly
     where the reference's ordinary text in the same colour is. */
  .round { position: absolute; left: ${BOX.x}px; width: ${ROUND.w - 2 * ROUND.border}px;
    height: ${ROUND.h - 2 * ROUND.border}px; border: ${ROUND.border}px solid transparent;
    border-radius: ${ROUND.radius}px; overflow: auto; scrollbar-width: none; white-space: nowrap;
    font: 700 40px/30px sans-serif; }
  #rounded { top: ${TOP.rounded}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #roundedRef { top: ${TOP.roundedRef}px; color: rgb(0, 140, 0); }
  /* A justified block, wrapped over several lines: the stencil must place its glyphs where the
     justified text puts them, spread over each line's full width. */
  #justifyRef, #justify { position: absolute; left: ${BOX.x}px; width: 160px; height: 80px;
    font: 400 20px/24px sans-serif; text-align: justify; }
  #justifyRef { top: ${TOP.justifyRef}px; color: rgb(0, 0, 0); }
  #justify { top: ${TOP.justify}px; color: transparent;
    background-color: rgb(0, 0, 0); background-clip: text; }
  .clip { color: transparent; background-color: rgb(0, 0, 0); background-clip: text; }
  #computed, #multi, #shorthand, #webkit { display: none; }
  #multi { background-clip: padding-box, text; }
  #shorthand { background: linear-gradient(to right, rgb(1, 2, 3), rgb(4, 5, 6)) text; }
  /* A text-clipped box whose text sits in a descendant block: the stencil covers the glyphs of
     the element's whole subtree, so the child's text shows the colour and nothing beside it. */
  #child, #childRef { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: ${BOX.h}px;
    font: 400 32px/40px sans-serif; }
  #child { top: ${TOP.child}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #childRef { top: ${TOP.childRef}px; color: rgb(0, 140, 0); }
  #child p, #childRef p { margin: 0; }
  /* A vertical box paints its text through a quarter turn; the stencil follows it, so the
     vertical-rl text shows the colour where the reference's ordinary text is drawn. */
  #vert, #vertRef { position: absolute; left: ${BOX.x}px; width: 60px; height: 200px;
    writing-mode: vertical-rl; font: 400 32px/40px sans-serif; white-space: nowrap; }
  #vert { top: ${TOP.vert}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #vertRef { top: ${TOP.vertRef}px; color: rgb(0, 140, 0); }
  /* A transformed descendant block: the mask is drawn in the box's own space, so the child's
     glyphs are stencilled where its layout placed them, not where its transform moves its ink. */
  #shift, #shiftRef { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: ${BOX.h}px;
    font: 400 32px/40px sans-serif; }
  #shift { top: ${TOP.shift}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #shiftRef { top: ${TOP.shiftRef}px; color: rgb(0, 140, 0); }
  #shift p { margin: 0; transform: translateX(50px); }
  #shiftRef p { margin: 0; }
  /* An isolated descendant block: isolation groups its blending but leaves its glyphs where they
     are, so they are stencilled as the plain descendant's are. */
  #isolated { position: absolute; left: ${BOX.x}px; top: ${TOP.isolated}px; width: ${BOX.w}px;
    height: ${BOX.h}px; font: 400 32px/40px sans-serif; color: transparent;
    background-color: rgb(0, 140, 0); background-clip: text; }
  #isolated p { margin: 0; isolation: isolate; }
  /* A nested overflow:hidden box inside an outer text-clipped box: the outer box reaches down to
     80px, while the inner box clips at 40px, so the second line must leave no ink below 40px. */
  #nestedClip, #nestedClipRef { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: 80px;
    font: 400 32px/40px sans-serif; }
  #nestedClip { top: ${TOP.nestedClip}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #nestedClipRef { top: ${TOP.nestedClipRef}px; color: rgb(0, 140, 0); }
  #nestedClip .inner, #nestedClipRef .inner { height: 40px; overflow: hidden; }
  #nestedClip p, #nestedClipRef p { margin: 0; }
  /* A text-clipped box whose text is underlined and struck through: the background fills the
     decoration lines, as Chrome paints part of the element's foreground text, and the reference
     draws the same words and decorations in the colour. */
  #deco, #decoRef { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: ${BOX.h}px;
    font: 400 32px/40px sans-serif; text-decoration: underline line-through;
    text-decoration-thickness: 6px; }
  #deco { top: ${TOP.deco}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #decoRef { top: ${TOP.decoRef}px; color: rgb(0, 140, 0); }
  /* The text-emphasis marks are foreground text too, so the colour fills them. */
  #emphasis, #emphasisRef { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: 70px;
    font: 400 32px/60px sans-serif; text-emphasis: dot; }
  #emphasis { top: ${TOP.emphasis}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #emphasisRef { top: ${TOP.emphasisRef}px; color: rgb(0, 140, 0); }
  /* Descendants that paint in a space of their own — a filter, a clip path — still contribute
     their glyphs to the mask, so their transparent text shows the colour. */
  .own { position: absolute; left: ${BOX.x}px; width: ${BOX.w}px; height: ${BOX.h}px;
    font: 400 32px/40px sans-serif; }
  .own p { margin: 0; }
  #filter { top: ${TOP.filter}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #filter p { filter: opacity(1); }
  #filterRef { top: ${TOP.filterRef}px; color: rgb(0, 140, 0); }
  #clipPath { top: ${TOP.clipPath}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #clipPath p { clip-path: inset(0); }
  #clipPathRef { top: ${TOP.clipPathRef}px; color: rgb(0, 140, 0); }
  /* An absolutely positioned child's glyphs are stencilled where its layout places them, inside
     the box that clips its background. */
  #abs { top: ${TOP.abs}px; color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #abs p { position: absolute; left: 0; top: 0; }
  #absRef { top: ${TOP.absRef}px; color: rgb(0, 140, 0); }
  #absRef p { position: absolute; left: 0; top: 0; }
  /* A row's own text-clipped gradient: the row paints through its cells' segments, so the
     gradient must still reach the glyphs of the cell it covers. */
  #rowclip { position: absolute; left: ${BOX.x}px; top: ${TOP.table}px; margin: 0;
    border-collapse: collapse; border-spacing: 0; }
  #rowclip tr { font: 400 32px/40px sans-serif; color: transparent;
    background-image: linear-gradient(to right, rgb(220, 20, 20), rgb(20, 20, 220)); background-clip: text; }
  #rowclip td { margin: 0; padding: 0; border: 0; }
  /* A scroller inside a text-clipped ancestor: scrolling it composites the content, but the
     ancestor's mask holds its glyphs, so its scroll must paint the ancestor again. */
  #outer { position: absolute; left: ${BOX.x}px; top: ${TOP.outer}px; width: ${BOX.w}px; height: ${BOX.h}px;
    color: transparent; background-color: rgb(0, 140, 0); background-clip: text; }
  #outer #innerScroll { height: ${BOX.h}px; overflow: auto; scrollbar-width: none; }
</style></head><body>
<div class="box" id="gradient">Hamburgefonstiv</div>
<div class="box" id="reference">Hamburgefonstiv</div>
<div class="box" id="solid">Hamburgefonstiv</div>
<div class="box" id="alias">Hamburgefonstiv</div>
<div class="box" id="wrap">one two three four five six</div>
<div id="empty"></div>
<div id="plain"></div>
<div class="box" id="textOver">Hamburgefonstiv</div>
<div class="box" id="boxOver">Hamburgefonstiv</div>
<div class="inl" id="inlineRef">Ham<span>burgefons</span>tiv</div>
<div class="inl" id="inline">Ham<span class="clip">burgefons</span>tiv</div>
<div class="ln" id="lineRef">one two <span>three four five</span> six</div>
<div class="ln" id="line">one two <span class="clip">three four five</span> six</div>
<div class="box" id="scroller"><br>Hamburgefonstiv<br><br></div>
<div class="round" id="rounded">MMMMMMMMMM<br>MMMMMMMMMM<br>M</div>
<div class="round" id="roundedRef">MMMMMMMMMM<br>MMMMMMMMMM<br>M</div>
<div id="justifyRef">one two three four five six seven</div>
<div id="justify">one two three four five six seven</div>
<div id="child"><p>Hamburgefonstiv</p></div>
<div id="childRef"><p>Hamburgefonstiv</p></div>
<div id="vert">Hello</div>
<div id="vertRef">Hello</div>
<div id="shift"><p>Hamburgefonstiv</p></div>
<div id="shiftRef"><p>Hamburgefonstiv</p></div>
<div id="isolated"><p>Hamburgefonstiv</p></div>
<div id="nestedClip"><div class="inner"><p>MMMM<br>MMMM</p></div></div>
<div id="nestedClipRef"><div class="inner"><p>MMMM<br>MMMM</p></div></div>
<div id="deco">Hamburgefonstiv</div>
<div id="decoRef">Hamburgefonstiv</div>
<div id="emphasis">Hamburgefonstiv</div>
<div id="emphasisRef">Hamburgefonstiv</div>
<div class="own" id="filter"><p>Hamburgefonstiv</p></div>
<div class="own" id="filterRef"><p>Hamburgefonstiv</p></div>
<div class="own" id="clipPath"><p>Hamburgefonstiv</p></div>
<div class="own" id="clipPathRef"><p>Hamburgefonstiv</p></div>
<div class="own" id="abs"><p>Hamburgefonstiv</p></div>
<div class="own" id="absRef"><p>Hamburgefonstiv</p></div>
<table id="rowclip"><tr><td>MMMM</td></tr></table>
<div id="outer"><div id="innerScroll"><br>Hamburgefonstiv<br><br></div></div>
<div id="computed"></div><div id="multi"></div><div id="shorthand"></div><div id="webkit"></div>
Hamburgefonstiv
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const computed = document.getElementById("computed")!;
console.log("initial=" + getComputedStyle(computed).backgroundClip);
computed.style.backgroundClip = "text";
console.log("set=" + getComputedStyle(computed).backgroundClip);
computed.style.setProperty("-webkit-background-clip", "text");
console.log("aliasRead=" + computed.style.getPropertyValue("-webkit-background-clip"));
console.log("aliasComputed=" + getComputedStyle(computed).backgroundClip);
/* The camelCase property a script assigns: the lower-case webkit spelling. */
const webkit = document.getElementById("webkit")!;
(webkit.style as any).webkitBackgroundClip = "text";
console.log("webkitRead=" + (webkit.style as any).webkitBackgroundClip);
console.log("webkitStandard=" + webkit.style.getPropertyValue("background-clip"));
console.log("webkitComputed=" + getComputedStyle(webkit).backgroundClip);
console.log("webkitComputedAlias=" + (getComputedStyle(webkit) as any).webkitBackgroundClip);
const multi = document.getElementById("multi")!;
console.log("multi=" + getComputedStyle(multi).backgroundClip);
const shorthand = document.getElementById("shorthand")!;
console.log("shorthand=" + getComputedStyle(shorthand).backgroundClip);
console.log("gradient=" + getComputedStyle(document.getElementById("gradient")!).backgroundClip);
console.log("solid=" + getComputedStyle(document.getElementById("solid")!).backgroundClip);
`;

function build(dir: string, page: string, script: string, exe: string): void {
  writeFileSync(join(dir, "index.html"), page);
  writeFileSync(join(dir, "app.ts"), script);
  const b = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
  if (b.status !== 0) throw new Error(`build failed\n${b.stderr}`);
}

function buildAndRun(): { img: Image; out: string; exe: string } {
  const dir = mkdtempSync(join(tmpdir(), "native-background-clip-text-"));
  const exe = join(dir, "app");
  build(dir, PAGE, SCRIPT, exe);
  const png = join(dir, "out.png");
  const r = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_SNAPSHOT: png } });
  if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);
  return { img: decodePng(png), out: `${r.stdout}${r.stderr}`, exe };
}

const { img, out, exe } = buildAndRun();
const values = new Map<string, string>();
for (const line of out.split("\n")) {
  const m = /^(\w+)=(.*)$/.exec(line.trim());
  if (m !== null) values.set(m[1], m[2]);
}
const got = (key: string): string => values.get(key) ?? "<missing>";

// The snapshot is the window at the display scale, which is read from the picture.
check("the snapshot covers the window", img.w % W === 0 && img.h % H === 0, `${img.w}x${img.h}`);
const scale = img.w / W;

/** One device pixel as [r, g, b]. */
function at(dx: number, dy: number): number[] {
  const o = (dy * img.w + dx) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}

/** Whether a pixel is darker than the white page by more than an antialiased edge would be. */
function ink(dx: number, dy: number): boolean {
  const p = at(dx, dy);
  return 255 - p[0] > 24 || 255 - p[1] > 24 || 255 - p[2] > 24;
}

/**
 * The reference box's glyph stencil, and how the box `top` compares against it: pixels the box inks
 * where the reference has no glyph are leaks (the background escaped the text), and reference
 * glyphs the box leaves blank are misses.
 */
function compare(top: number, refTop: number, box: { w: number; h: number } = BOX):
  { refInk: number; ink: number; leaks: number; misses: number } {
  const x0 = Math.round(BOX.x * scale);
  const x1 = Math.round((BOX.x + box.w) * scale);
  const y0 = Math.round(top * scale);
  const y1 = Math.round((top + box.h) * scale);
  const ry0 = Math.round(refTop * scale);
  let refInk = 0, inked = 0, leaks = 0, misses = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const ref = ink(x, ry0 + (y - y0));
      if (ref) refInk++;
      const now = ink(x, y);
      if (now) inked++;
      if (now && !ref) leaks++;
      if (ref && !now) misses++;
    }
  }
  return { refInk, ink: inked, leaks, misses };
}

/** Whether any pixel of the box has a channel above `hi` and another below `lo`. */
function hasColour(top: number, hi: number, lo: number, channel: number, other: number): boolean {
  const x0 = Math.round(BOX.x * scale);
  const x1 = Math.round((BOX.x + BOX.w) * scale);
  const y0 = Math.round(top * scale);
  const y1 = Math.round((top + BOX.h) * scale);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = at(x, y);
      if (p[channel] > hi && p[other] < lo) return true;
    }
  }
  return false;
}

// --- the parsed and serialized value ----------------------------------------
check("an unset background-clip reads back as border-box", got("initial") === "border-box", got("initial"));
check("background-clip: text is computed as written", got("set") === "text", got("set"));
check("the -webkit- spelling reads back inline", got("aliasRead") === "text", got("aliasRead"));
check("the -webkit- spelling computes the same box", got("aliasComputed") === "text", got("aliasComputed"));
check("a multi-layer list keeps text in its own layer", got("multi") === "padding-box, text", got("multi"));
check("the background shorthand takes a text clip", got("shorthand") === "text", got("shorthand"));
check("a text clip declared in a rule computes as text", got("gradient") === "text", got("gradient"));
check("a text clip beside background-color computes as text", got("solid") === "text", got("solid"));

// --- painting ---------------------------------------------------------------
const gradient = compare(TOP.gradient, TOP.reference);
check("the reference paints glyphs", gradient.refInk > 200, `${gradient.refInk} ink pixels`);
check("the gradient is inked inside the glyphs", gradient.ink > gradient.refInk * 0.6,
  `${gradient.ink} of ${gradient.refInk} glyph pixels`);
check("the gradient is inked nowhere else", gradient.leaks <= Math.max(2, gradient.refInk * 0.01),
  `${gradient.leaks} pixels outside the glyphs`);
check("the gradient keeps its left end red", hasColour(TOP.gradient, 150, 80, 0, 2));
check("the gradient keeps its right end blue", hasColour(TOP.gradient, 150, 80, 2, 0));

const solid = compare(TOP.solid, TOP.reference);
check("a solid background is inked inside the glyphs", solid.ink > solid.refInk * 0.6,
  `${solid.ink} of ${solid.refInk} glyph pixels`);
check("a solid background is inked nowhere else", solid.leaks <= Math.max(2, solid.refInk * 0.01),
  `${solid.leaks} pixels outside the glyphs`);
check("a solid background keeps its colour", hasColour(TOP.solid, 80, 80, 1, 0) && hasColour(TOP.solid, 80, 80, 1, 2));

const alias = compare(TOP.alias, TOP.reference);
check("the -webkit- alias inks the glyphs", alias.ink > alias.refInk * 0.6,
  `${alias.ink} of ${alias.refInk} glyph pixels`);
check("the -webkit- alias inks nowhere else", alias.leaks <= Math.max(2, alias.refInk * 0.01),
  `${alias.leaks} pixels outside the glyphs`);

// A box with no text has no glyph to stencil, so its colour never reaches the page.
let emptyLeaks = 0;
for (let y = Math.round(340 * scale); y < Math.round(380 * scale); y++) {
  for (let x = Math.round(180 * scale); x < Math.round(300 * scale); x++) {
    if (ink(x, y)) emptyLeaks++;
  }
}
check("a text-clipped background with no text paints nothing", emptyLeaks === 0, `${emptyLeaks} inked pixels`);

// An ordinary background still fills its own box.
const plain = at(Math.round(240 * scale), Math.round(420 * scale));
check("an ordinary background still fills its box",
  Math.abs(plain[0] - 200) <= 8 && Math.abs(plain[1] - 200) <= 8 && Math.abs(plain[2] - 200) <= 8,
  plain.join(","));

// Wrapped text inks more than one line, with an empty band of page between the lines.
const wrapX0 = Math.round(BOX.x * scale);
const wrapX1 = Math.round((BOX.x + 120) * scale);
const bands: number[] = [];
let inBand = false;
for (let y = Math.round(TOP.wrap * scale); y < Math.round((TOP.wrap + 70) * scale); y++) {
  let rowInk = 0;
  for (let x = wrapX0; x < wrapX1; x++) if (ink(x, y)) rowInk++;
  if (rowInk > 0 && !inBand) { bands.push(y); inBand = true; }
  else if (rowInk === 0) inBand = false;
}
check("wrapped text is stencilled line by line", bands.length >= 2, `${bands.length} lines`);

// --- layer order -----------------------------------------------------------
/**
 * Inside the box at `top`, the reference's solid glyph pixels and the pixels well clear of any
 * glyph, counted with how many of each are blue and green.
 */
function layerSplit(top: number): { glyph: number; glyphBlue: number; glyphGreen: number; clear: number; clearGreen: number; blue: number } {
  const blue = (p: number[]): boolean => p[2] > 150 && p[1] < 100 && p[0] < 100;
  const green = (p: number[]): boolean => p[1] > 150 && p[2] < 100 && p[0] < 100;
  const x0 = Math.round(BOX.x * scale), x1 = Math.round((BOX.x + BOX.w) * scale);
  const y0 = Math.round(top * scale), y1 = Math.round((top + BOX.h) * scale);
  const ry0 = Math.round(TOP.reference * scale);
  let glyph = 0, glyphBlue = 0, glyphGreen = 0, clear = 0, clearGreen = 0, blues = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const ref = at(x, ry0 + (y - y0));
      const p = at(x, y);
      if (blue(p)) blues++;
      if (ref[0] < 60 && ref[1] < 60 && ref[2] < 60) {
        glyph++;
        if (blue(p)) glyphBlue++;
        if (green(p)) glyphGreen++;
      } else if (!ink(x, ry0 + (y - y0))) {
        clear++;
        if (green(p)) clearGreen++;
      }
    }
  }
  return { glyph, glyphBlue, glyphGreen, clear, clearGreen, blue: blues };
}

const textOver = layerSplit(TOP.textOver);
check("a text-clipped upper layer shows through the glyphs", textOver.glyph > 100 && textOver.glyphBlue > textOver.glyph * 0.9,
  `${textOver.glyphBlue} of ${textOver.glyph} glyph pixels blue`);
check("a box-clipped lower layer fills the rest of the box", textOver.clearGreen > textOver.clear * 0.98,
  `${textOver.clearGreen} of ${textOver.clear} pixels green`);
const boxOver = layerSplit(TOP.boxOver);
check("a box-clipped upper layer covers the text-clipped one below it", boxOver.blue === 0,
  `${boxOver.blue} blue pixels`);
check("a box-clipped upper layer fills the whole box", boxOver.glyphGreen > boxOver.glyph * 0.98 && boxOver.clearGreen > boxOver.clear * 0.98,
  `${boxOver.glyphGreen} of ${boxOver.glyph} glyph and ${boxOver.clearGreen} of ${boxOver.clear} clear pixels green`);

// --- inline spans -----------------------------------------------------------
// The span after the line's first run, and the span that carries on onto a later line, clip to
// the glyphs the reference draws: drawn in black, they match it.
const inline = compare(TOP.inline, TOP.inlineRef, INLINE);
check("an inline span's reference paints glyphs", inline.refInk > 200, `${inline.refInk} ink pixels`);
check("a span after the line's first run inks its own glyphs", inline.misses <= Math.max(4, inline.refInk * 0.03),
  `${inline.misses} of ${inline.refInk} glyph pixels left blank`);
check("a span after the line's first run inks nowhere else", inline.leaks <= Math.max(4, inline.refInk * 0.03),
  `${inline.leaks} pixels outside the glyphs`);
const line = compare(TOP.line, TOP.lineRef, LINE);
check("a wrapped span's reference paints glyphs", line.refInk > 200, `${line.refInk} ink pixels`);
check("a span on a later line inks its own glyphs", line.misses <= Math.max(4, line.refInk * 0.03),
  `${line.misses} of ${line.refInk} glyph pixels left blank`);
check("a span on a later line inks nowhere else", line.leaks <= Math.max(4, line.refInk * 0.03),
  `${line.leaks} pixels outside the glyphs`);

// --- the body's background, propagated to the canvas ---------------------------
// CSS Backgrounds 3, 2.11.2: the element's background becomes the canvas's, and a propagated
// background paints the whole canvas whatever `background-clip` it names. Chrome fills the page
// with the colour (WPT clip-text-on-root is entirely green) and the element's own text stays as
// transparent as its colour says, so nothing is inked in the body's line.
{
  const corner = at(img.w - 2, 2);
  check("a propagated text-clipped colour fills the canvas",
    Math.abs(corner[0] - 240) <= 2 && Math.abs(corner[1] - 244) <= 2 && Math.abs(corner[2] - 255) <= 2,
    corner.join(","));
  let bodyInk = 0;
  for (let y = Math.round(TOP.body * scale); y < Math.round((TOP.body + 40) * scale); y++) {
    for (let x = 0; x < img.w; x++) if (ink(x, y)) bodyInk++;
  }
  check("a propagated text clip leaves the body's own glyphs unpainted", bodyInk === 0, `${bodyInk} inked pixels`);
}

// --- the camelCase webkit spelling ------------------------------------------
check("style.webkitBackgroundClip reads back what was assigned", got("webkitRead") === "text", got("webkitRead"));
check("style.webkitBackgroundClip sets background-clip", got("webkitStandard") === "text", got("webkitStandard"));
check("style.webkitBackgroundClip computes as text", got("webkitComputed") === "text", got("webkitComputed"));
check("getComputedStyle answers webkitBackgroundClip", got("webkitComputedAlias") === "text", got("webkitComputedAlias"));

// --- a scrolled box's text-clipped background ----------------------------------
// The scroller's text is on its second line box, 40px down; a wheel scroll of 20px moves it up to
// 20px. Its glyphs are the reference's, shifted by that much and cut to the box, and the colour
// must land on them both before and after the scroll, in a full paint and in the frame the scroll
// presents (the display list as it left it, with no full paint first).
const SCROLL = 20;
/** How the scroller's glyphs in `image` compare to the reference's line, `offset` px below its top. */
function scrolledCompare(image: Image, offset: number): { refInk: number; leaks: number; misses: number; green: number } {
  const k = image.w / W;
  const x0 = Math.round(BOX.x * k), x1 = Math.round((BOX.x + BOX.w) * k);
  const y0 = Math.round(TOP.scroller * k), y1 = Math.round((TOP.scroller + BOX.h) * k);
  const r0 = Math.round(TOP.reference * k), r1 = Math.round((TOP.reference + 40) * k);
  const shift = Math.round(offset * k);
  const inked = (x: number, y: number): boolean => {
    const o = (y * image.w + x) * 4;
    return 255 - image.rgba[o] > 24 || 255 - image.rgba[o + 1] > 24 || 255 - image.rgba[o + 2] > 24;
  };
  let refInk = 0, leaks = 0, misses = 0, green = 0;
  for (let y = y0; y < y1; y++) {
    const ry = r0 + (y - y0) - shift;
    for (let x = x0; x < x1; x++) {
      const ref = ry >= r0 && ry < r1 && inked(x, ry);
      const now = inked(x, y);
      if (ref) refInk++;
      if (now && !ref) leaks++;
      if (ref && !now) misses++;
      const o = (y * image.w + x) * 4;
      if (image.rgba[o + 1] > 100 && image.rgba[o] < 80 && image.rgba[o + 2] < 80) green++;
    }
  }
  return { refInk, leaks, misses, green };
}
function scrolledChecks(when: string, image: Image, offset: number): void {
  const c = scrolledCompare(image, offset);
  check(`${when}: the scroller's reference rows hold glyphs`, c.refInk > 100, `${c.refInk} ink pixels`);
  check(`${when}: the text-clipped colour inks the scrolled glyphs`, c.misses <= Math.max(4, c.refInk * 0.03) && c.green > c.refInk * 0.5,
    `${c.misses} of ${c.refInk} glyph pixels missed, ${c.green} green`);
  check(`${when}: the text-clipped colour inks nowhere else`, c.leaks <= Math.max(4, c.refInk * 0.03),
    `${c.leaks} pixels outside the glyphs`);
}
scrolledChecks("before the scroll", img, 40);
{
  const dir = mkdtempSync(join(tmpdir(), "native-background-clip-text-scroll-"));
  const steps = `frame 0 | wheel #scroller ${SCROLL} | scrolltop #scroller | frame 16`;
  const fullPng = join(dir, "full.png");
  const full = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps, NATIVE_SNAPSHOT: fullPng } });
  check("the scroller scrolls by the wheel's amount", full.status === 0 && full.stdout.split("\n").includes(String(SCROLL)),
    `exit ${full.status}: ${full.stdout.slice(-200)}`);
  if (full.status === 0) scrolledChecks("after the scroll, painted in full", decodePng(fullPng), 40 - SCROLL);
  const nowPng = join(dir, "now.png");
  const now = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: `${steps} | snapshotnow ${nowPng}` } });
  check("the scrolled frame snapshots", now.status === 0, `exit ${now.status}: ${now.stderr.slice(0, 200)}`);
  if (now.status === 0) scrolledChecks("after the scroll, as the frame presented it", decodePng(nowPng), 40 - SCROLL);
}

// --- a rounded, bordered scroller's text-clipped background --------------------
// The glyphs fill the padding box up to its corners, so a clip cut to the padding box's rectangle
// would let them ink the corners the border's inner curve takes away. The text-clipped box must
// ink nothing there, and must match the reference's ordinary text, which normal text painting
// clips to that rounded edge, pixel for pixel.
{
  const inner = ROUND.radius - ROUND.border;
  const pad = { x: BOX.x + ROUND.border, w: ROUND.w - 2 * ROUND.border, h: ROUND.h - 2 * ROUND.border };
  /** Whether a CSS point inside the padding box is clearly outside its rounded corners. */
  const outsideCurve = (x: number, y: number): boolean => {
    const cx = x < pad.x + inner ? pad.x + inner : x > pad.x + pad.w - inner ? pad.x + pad.w - inner : x;
    const cy = y < inner ? inner : y > pad.h - inner ? pad.h - inner : y;
    if (cx === x || cy === y) return false;
    return Math.hypot(x - cx, y - cy) > inner + 1.5;
  };
  const x0 = Math.round(BOX.x * scale), x1 = Math.round((BOX.x + ROUND.w) * scale);
  const h = Math.round(ROUND.h * scale);
  const y0 = Math.round(TOP.rounded * scale), r0 = Math.round(TOP.roundedRef * scale);
  let corner = 0, refCorner = 0, refInk = 0, leaks = 0, misses = 0, green = 0, cornerArea = 0;
  for (let dy = 0; dy < h; dy++) {
    for (let x = x0; x < x1; x++) {
      const cssX = (x + 0.5) / scale, cssY = (dy + 0.5) / scale - ROUND.border;
      const inPad = cssX > pad.x && cssX < pad.x + pad.w && cssY > 0 && cssY < pad.h;
      const now = ink(x, y0 + dy), ref = ink(x, r0 + dy);
      if (ref) refInk++;
      if (now && !ref) leaks++;
      if (ref && !now) misses++;
      const p = at(x, y0 + dy);
      if (p[1] > 100 && p[0] < 80 && p[2] < 80) green++;
      if (inPad && outsideCurve(cssX, cssY)) {
        cornerArea++;
        if (now) corner++;
        if (ref) refCorner++;
      }
    }
  }
  check("the rounded scroller's reference holds glyphs", refInk > 1000 && cornerArea > 0, `${refInk} ink pixels, ${cornerArea} corner pixels`);
  check("the rounded scroller's reference text is cut at the padding box's curve", refCorner <= 2, `${refCorner} inked corner pixels`);
  check("a text-clipped colour is cut at a bordered scroller's rounded padding box", corner <= 2,
    `${corner} of ${cornerArea} corner pixels inked`);
  check("a text-clipped colour in a rounded scroller inks its glyphs", misses <= Math.max(4, refInk * 0.03) && green > refInk * 0.5,
    `${misses} of ${refInk} glyph pixels missed, ${green} green`);
  check("a text-clipped colour in a rounded scroller inks nowhere else", leaks <= Math.max(4, refInk * 0.03),
    `${leaks} pixels outside the reference's glyphs`);
}

// --- a descendant block's text ------------------------------------------------
// A background clipped to the text covers the glyphs of the element's whole subtree, so the text
// inside a descendant block is stencilled where the reference's ordinary text is, and the colour
// reaches nowhere else.
const child = compare(TOP.child, TOP.childRef);
check("a descendant block's reference paints glyphs", child.refInk > 200, `${child.refInk} ink pixels`);
check("a descendant block's text shows the text-clipped colour", child.ink > child.refInk * 0.6,
  `${child.ink} of ${child.refInk} glyph pixels`);
check("a descendant block's text inks nowhere else", child.leaks <= Math.max(2, child.refInk * 0.01),
  `${child.leaks} pixels outside the glyphs`);

// --- a vertical box's text ----------------------------------------------------
// A vertical box paints its text through a quarter turn, and the stencil is drawn through the
// same one: the glyphs it clips to are the ones the page draws, not a blank box.
const vert = compare(TOP.vert, TOP.vertRef, { w: 60, h: 200 });
check("a vertical reference paints glyphs", vert.refInk > 100, `${vert.refInk} ink pixels`);
check("vertical text shows the text-clipped colour",
  vert.ink > vert.refInk * 0.6 && vert.misses <= Math.max(4, vert.refInk * 0.03),
  `${vert.ink} of ${vert.refInk} glyph pixels, ${vert.misses} missed`);
check("vertical text inks nowhere else", vert.leaks <= Math.max(4, vert.refInk * 0.03),
  `${vert.leaks} pixels outside the glyphs`);

// --- a transformed descendant block's text -------------------------------------
// A transform moves a descendant's paint but not its layout, and the mask belongs to the box's
// own space, so the child's glyphs are stencilled where the layout placed them: the colour shows
// on those glyphs and nowhere else, the place the transform moves the ink included.
const shift = compare(TOP.shift, TOP.shiftRef);
check("a transformed descendant's reference paints glyphs", shift.refInk > 200, `${shift.refInk} ink pixels`);
check("a transformed descendant's text shows the text-clipped colour", shift.ink > shift.refInk * 0.6,
  `${shift.ink} of ${shift.refInk} glyph pixels`);
check("a transformed descendant's text inks nowhere else", shift.leaks <= Math.max(2, shift.refInk * 0.01),
  `${shift.leaks} pixels outside the glyphs`);

// --- an isolated descendant block's text --------------------------------------
// isolation: isolate neither moves nor cuts a descendant's glyphs, so its text shows the colour
// exactly as the plain descendant's does.
const isolated = compare(TOP.isolated, TOP.shiftRef);
check("an isolated descendant's text shows the text-clipped colour", isolated.ink > isolated.refInk * 0.6,
  `${isolated.ink} of ${isolated.refInk} glyph pixels`);
check("an isolated descendant's text inks nowhere else", isolated.leaks <= Math.max(2, isolated.refInk * 0.01),
  `${isolated.leaks} pixels outside the glyphs`);

// --- a nested overflow:hidden descendant's text --------------------------------
// The outer text-clipped box covers both lines, while its nested overflow:hidden child clips at
// 40px: the visible first line shows the text-clipped colour and nothing is inked below the inner
// clip edge.
{
  const nested = compare(TOP.nestedClip, TOP.nestedClipRef, { w: BOX.w, h: 80 });
  check("a nested overflow:hidden reference paints glyphs", nested.refInk > 100, `${nested.refInk} ink pixels`);
  check("a nested overflow:hidden descendant's visible glyphs show the text-clipped colour",
    nested.ink > nested.refInk * 0.6,
    `${nested.ink} of ${nested.refInk} glyph pixels`);
  check("a nested overflow:hidden descendant inks nowhere else",
    nested.leaks <= Math.max(2, nested.refInk * 0.01),
    `${nested.leaks} pixels outside the glyphs`);
  let clippedInk = 0;
  let refClippedInk = 0;
  const x0 = Math.round(BOX.x * scale);
  const x1 = Math.round((BOX.x + BOX.w) * scale);
  for (let y = Math.round((TOP.nestedClip + 42) * scale); y < Math.round((TOP.nestedClip + 80) * scale); y++) {
    for (let x = x0; x < x1; x++) if (ink(x, y)) clippedInk++;
  }
  for (let y = Math.round((TOP.nestedClipRef + 42) * scale); y < Math.round((TOP.nestedClipRef + 80) * scale); y++) {
    for (let x = x0; x < x1; x++) if (ink(x, y)) refClippedInk++;
  }
  check("a nested overflow:hidden descendant clips glyphs below its bottom edge",
    clippedInk === 0 && refClippedInk === 0,
    `${clippedInk} inked pixels (ref ${refClippedInk})`);
}

// --- a justified block's stencil ----------------------------------------------
// A justified line spreads its spare room over its words, so the glyph stencil must carry the
// line's own justification spacing: the text-clipped box then inks the justified glyphs and
// nothing else, as the reference does.
{
  const justified = compare(TOP.justify, TOP.justifyRef, { w: 160, h: 80 });
  check("the justified reference paints glyphs", justified.refInk > 200, `${justified.refInk} ink pixels`);
  check("a justified text-clipped background inks its glyphs", justified.ink > justified.refInk * 0.6,
    `${justified.ink} of ${justified.refInk} glyph pixels`);
  check("a justified text-clipped background inks nowhere else", justified.leaks <= Math.max(2, justified.refInk * 0.01),
    `${justified.leaks} pixels outside the glyphs`);
}

// --- decorations and emphasis --------------------------------------------------
// Chrome fills a text-clipped background inside the element's whole foreground text, decorations
// included: the underline and strikeout of a clipped box carry the colour, and so do the
// emphasis marks above it.
{
  const deco = compare(TOP.deco, TOP.decoRef);
  check("the decorated reference inks its glyphs and lines", deco.refInk > 200, `${deco.refInk} ink pixels`);
  check("a text-clipped colour fills the text's decorations",
    deco.ink > deco.refInk * 0.9 && deco.misses <= Math.max(4, deco.refInk * 0.03),
    `${deco.ink} of ${deco.refInk} reference pixels inked, ${deco.misses} missed`);
  check("a text-clipped colour inks no more than the decorated reference", deco.leaks <= Math.max(4, deco.refInk * 0.03),
    `${deco.leaks} pixels outside the reference`);
  const emphasis = compare(TOP.emphasis, TOP.emphasisRef, { w: BOX.w, h: 70 });
  check("the emphasis reference inks its glyphs and marks", emphasis.refInk > 200, `${emphasis.refInk} ink pixels`);
  check("a text-clipped colour fills the emphasis marks",
    emphasis.ink > emphasis.refInk * 0.9 && emphasis.misses <= Math.max(4, emphasis.refInk * 0.03),
    `${emphasis.ink} of ${emphasis.refInk} reference pixels inked, ${emphasis.misses} missed`);
  check("a text-clipped colour inks no more than the emphasis reference", emphasis.leaks <= Math.max(4, emphasis.refInk * 0.03),
    `${emphasis.leaks} pixels outside the reference`);
}

// --- descendants that paint in a space of their own -----------------------------
// A filtered or clip-path descendant still shows its transparent text through the ancestor's
// mask: Chrome fills those glyphs, and the reference draws the same words in the colour.
for (const [name, top, refTop] of [["filtered", TOP.filter, TOP.filterRef], ["clip-path", TOP.clipPath, TOP.clipPathRef]] as const) {
  const own = compare(top, refTop);
  check(`a ${name} descendant's reference paints glyphs`, own.refInk > 200, `${own.refInk} ink pixels`);
  check(`a ${name} descendant's text shows the text-clipped colour`,
    own.ink > own.refInk * 0.6 && own.misses <= Math.max(4, own.refInk * 0.03),
    `${own.ink} of ${own.refInk} glyph pixels, ${own.misses} missed`);
  check(`a ${name} descendant's text inks nowhere else`, own.leaks <= Math.max(4, own.refInk * 0.03),
    `${own.leaks} pixels outside the glyphs`);
}

// --- an absolutely positioned child --------------------------------------------
// Its layout states its offset from the box that is its containing block, so its glyphs are
// stencilled where it is laid out; only a fixed box is left out of the mask.
{
  const abs = compare(TOP.abs, TOP.absRef);
  check("an absolutely positioned reference paints glyphs", abs.refInk > 200, `${abs.refInk} ink pixels`);
  check("an absolutely positioned child's text shows the text-clipped colour",
    abs.ink > abs.refInk * 0.6 && abs.misses <= Math.max(4, abs.refInk * 0.03),
    `${abs.ink} of ${abs.refInk} glyph pixels, ${abs.misses} missed`);
  check("an absolutely positioned child's text inks nowhere else", abs.leaks <= Math.max(4, abs.refInk * 0.03),
    `${abs.leaks} pixels outside the glyphs`);
}

// --- a table row's text-clipped gradient ---------------------------------------
// A row paints its background through the segments of the cells it covers (paint.ts's segment
// path); a layer clipped to the text must still reach the glyphs inside those segments.
{
  const x0 = Math.round(BOX.x * scale), x1 = Math.round((BOX.x + 120) * scale);
  const y0 = Math.round(TOP.table * scale), y1 = Math.round((TOP.table + 40) * scale);
  let inked = 0, red = 0, blue = 0, beside = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const p = at(x, y);
      if (!ink(x, y)) continue;
      inked++;
      if (p[0] > 150 && p[2] < 80) red++;
      if (p[2] > 150 && p[0] < 80) blue++;
    }
    for (let x = Math.round((BOX.x + 150) * scale); x < Math.round((BOX.x + 260) * scale); x++) {
      if (ink(x, y)) beside++;
    }
  }
  check("a table row's text-clipped gradient inks its cell's glyphs", inked > 100, `${inked} inked pixels`);
  check("a table row's text-clipped gradient keeps both ends", red > 10 && blue > 10, `${red} red, ${blue} blue pixels`);
  check("a table row's text-clipped gradient inks nothing beside the text", beside === 0, `${beside} inked pixels`);
}

// --- a scroller inside a text-clipped ancestor ---------------------------------
// The inner scroller's glyphs are part of the ancestor's mask, so its scroll cannot be composited
// on its own: the ancestor paints again and the colour lands on the glyphs' new place, in a full
// paint and in the frame the scroll presents.
{
  const outerCompare = (image: Image, offset: number): { refInk: number; leaks: number; misses: number; green: number } => {
    const k = image.w / W;
    const x0 = Math.round(BOX.x * k), x1 = Math.round((BOX.x + BOX.w) * k);
    const y0 = Math.round(TOP.outer * k), y1 = Math.round((TOP.outer + BOX.h) * k);
    const r0 = Math.round(TOP.reference * k), r1 = Math.round((TOP.reference + 40) * k);
    const shift = Math.round(offset * k);
    const inkedIn = (x: number, y: number): boolean => {
      const o = (y * image.w + x) * 4;
      return 255 - image.rgba[o] > 24 || 255 - image.rgba[o + 1] > 24 || 255 - image.rgba[o + 2] > 24;
    };
    let refInk = 0, leaks = 0, misses = 0, green = 0;
    for (let y = y0; y < y1; y++) {
      const ry = r0 + (y - y0) - shift;
      for (let x = x0; x < x1; x++) {
        const ref = ry >= r0 && ry < r1 && inkedIn(x, ry);
        const now = inkedIn(x, y);
        if (ref) refInk++;
        if (now && !ref) leaks++;
        if (ref && !now) misses++;
        const o = (y * image.w + x) * 4;
        if (image.rgba[o + 1] > 100 && image.rgba[o] < 80 && image.rgba[o + 2] < 80) green++;
      }
    }
    return { refInk, leaks, misses, green };
  };
  const outerChecks = (when: string, image: Image, offset: number): void => {
    const c = outerCompare(image, offset);
    check(`${when}: the inner scroller's reference rows hold glyphs`, c.refInk > 100, `${c.refInk} ink pixels`);
    check(`${when}: the text-clipped colour follows the inner scroller's glyphs`,
      c.misses <= Math.max(4, c.refInk * 0.03) && c.green > c.refInk * 0.5,
      `${c.misses} of ${c.refInk} glyph pixels missed, ${c.green} green`);
    check(`${when}: the text-clipped colour inks nowhere else`, c.leaks <= Math.max(4, c.refInk * 0.03),
      `${c.leaks} pixels outside the glyphs`);
  };
  outerChecks("before the inner scroll", img, 40);
  const dir = mkdtempSync(join(tmpdir(), "native-background-clip-text-inner-"));
  const steps = `frame 0 | wheel #innerScroll ${SCROLL} | scrolltop #innerScroll | frame 16`;
  const fullPng = join(dir, "full.png");
  const full = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: steps, NATIVE_SNAPSHOT: fullPng } });
  check("the inner scroller scrolls by the wheel's amount",
    full.status === 0 && full.stdout.split("\n").includes(String(SCROLL)),
    `exit ${full.status}: ${full.stdout.slice(-200)}`);
  if (full.status === 0) outerChecks("after the inner scroll, painted in full", decodePng(fullPng), 40 - SCROLL);
  const nowPng = join(dir, "now.png");
  const now = spawnSync(exe, [], { encoding: "utf8", env: { ...process.env, NATIVE_STEPS: `${steps} | snapshotnow ${nowPng}` } });
  check("the inner scroller's frame snapshots", now.status === 0, `exit ${now.status}: ${now.stderr.slice(0, 200)}`);
  if (now.status === 0) outerChecks("after the inner scroll, as the frame presented it", decodePng(nowPng), 40 - SCROLL);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall passed");
