// Tessel, a code editor with an agent's edit streaming into the open file: removed lines fold
// away, added lines arrive in pieces behind a caret, and when the file is done the agent opens
// the test file and carries on there. The agent panel follows with its plan, a token counter and
// a log of the lines written. React renders the window, the parts with behaviour come from the
// UI SDK, and the stream itself is drawn from one frame callback.

import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Separator } from "@ui-sdk/react/separator";
import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { Timeline, TimelineConnector, TimelineDescription, TimelineItem, TimelineMarker, TimelineTitle } from "@ui-sdk/react/timeline";
import { Tree, TreeGroup, TreeItem, TreeItemLabel } from "@ui-sdk/react/tree";

// A file the agent edits: the lines above its hunk, the lines the hunk removes and adds, the
// lines below, and how many of the added lines are already written when it opens.
interface Doc {
  name: string;
  title: string;
  before: string[];
  removed: string[];
  added: string[];
  after: string[];
  written: number;
}

const SEND: Doc = {
  name: "send.ts",
  title: "Backoff rewrite",
  before: [
    'import { sleep } from "./timing";',
    'import { HttpError, RetryError } from "./http";',
    'import type { Request, Result } from "./types";',
    "",
    "const MAX_ATTEMPTS = 5;",
    "",
    "// Sends a request, retrying transient failures.",
    "export async function send(req: Request) {",
    "  let attempt = 0;",
    "  let lastError: unknown;",
    "",
    "  while (attempt < MAX_ATTEMPTS) {",
    "    try {",
  ],
  removed: [
    "      return await transport.post(req);",
    "    } catch (err) {",
    "      lastError = err;",
    "      attempt += 1;",
    "      await sleep(1000);",
  ],
  added: [
    "      return await transport.post(req, signal);",
    "    } catch (err) {",
    "      if (!isRetryable(err)) throw err;",
    "      lastError = err;",
    "      attempt += 1;",
    "      let base = Math.min(8000, 125 << attempt);",
    "      const jitter = base * Math.random();",
    "      const delay = Math.round(base + jitter);",
    "      onRetry({ attempt, delay });",
    "      await sleep(delay, signal);",
    "    }",
    "  }",
  ],
  after: [
    "",
    '  throw new RetryError("gave up", lastError);',
    "}",
    "",
    "function isRetryable(err: unknown): boolean {",
    "  if (err instanceof HttpError) {",
    "    return err.status === 429 || err.retry;",
    "  }",
    "  return err instanceof TypeError;",
    "}",
    "",
    "function onRetry(event: RetryEvent): void {",
    '  metrics.count("send.retry", 1);',
    '  metrics.timing("send.delay", event.delay);',
    '  log.debug("retrying", event);',
    "}",
    "",
  ],
  written: 6,
};

const TESTS: Doc = {
  name: "send.test.ts",
  title: "Backoff tests",
  before: [
    'import { expect, test, vi } from "vitest";',
    'import { HttpError } from "./http";',
    'import { send } from "./send";',
    "",
    'test("returns the first success", async () => {',
    "  const result = await send(request);",
    "  expect(result.status).toBe(200);",
    "});",
    "",
  ],
  removed: [],
  added: [
    'test("backs off between attempts", async () => {',
    "  vi.useFakeTimers();",
    "  transport.fail(new HttpError(503), 3);",
    "  const pending = send(request);",
    "  await vi.advanceTimersByTimeAsync(250);",
    "  expect(transport.calls).toBe(1);",
    "  await vi.runAllTimersAsync();",
    "  expect(transport.calls).toBe(4);",
    "  expect((await pending).status).toBe(200);",
    "});",
    "",
    'test("stops on a client error", async () => {',
    "  transport.fail(new HttpError(404), 1);",
    "  await expect(send(request)).rejects.toThrow();",
    "  expect(transport.calls).toBe(1);",
    "});",
  ],
  after: [
    "",
    'test("gives up after five tries", async () => {',
    "  transport.fail(new HttpError(503), 9);",
    "  await expect(send(request)).rejects.toThrow();",
    "  expect(transport.calls).toBe(5);",
    "});",
    "",
    'test("passes the signal through", async () => {',
    "  const controller = new AbortController();",
    "  const pending = send(request, controller);",
    "  controller.abort();",
    "  await expect(pending).rejects.toThrow();",
    "});",
    "",
    'test("reports each retry", async () => {',
    "  const seen = vi.spyOn(metrics, \"count\");",
    "  transport.fail(new HttpError(503), 2);",
    "  await send(request);",
    "  expect(seen).toHaveBeenCalledTimes(2);",
    "});",
  ],
  written: 0,
};

const DOCS: Doc[] = [SEND, TESTS];

// The delay before the stream goes on, the pause between the two files, and how long the
// suite takes once the tests are written.
const HOLD = 500;
const SWITCH = 320;
const SUITE = 24;
const SUITE_STEP = 90;
const ROW = 20;
const GHOSTS = 4;
const GHOST_OPACITY: number[] = [0.8, 0.55, 0.34, 0.18];

const KEYWORDS: string[] = [
  "import", "from", "type", "const", "let", "export", "async", "function", "return", "while", "try",
  "catch", "throw", "new", "if", "await", "instanceof", "unknown", "boolean", "void",
];

interface Token {
  text: string;
  kind: string;
}

interface Emit {
  at: number;
  doc: number;
  line: number;
  text: string;
  kind: string;
  end: boolean;
}

function isLetter(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function wordKind(word: string, next: string): string {
  if (KEYWORDS.indexOf(word) >= 0) return "k";
  const first = word[0];
  const second = word.length > 1 ? word[1] : "";
  if (first >= "A" && first <= "Z" && second >= "a" && second <= "z") return "f";
  if (word.toUpperCase() === word) return "n";
  if (next === "(") return "f";
  return "v";
}

// The editor's own tokenizer: comments, strings, numbers, words and punctuation, each a span.
function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "/" && i + 1 < src.length && src[i + 1] === "/") {
      out.push({ text: src.slice(i), kind: "c" });
      break;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j++;
      out.push({ text: src.slice(i, j + 1), kind: "s" });
      i = j + 1;
    } else if (isDigit(ch)) {
      let j = i;
      while (j < src.length && (isDigit(src[j]) || src[j] === "." || src[j] === "_")) j++;
      out.push({ text: src.slice(i, j), kind: "n" });
      i = j;
    } else if (isLetter(ch)) {
      let j = i;
      while (j < src.length && (isLetter(src[j]) || isDigit(src[j]))) j++;
      const word = src.slice(i, j);
      out.push({ text: word, kind: wordKind(word, j < src.length ? src[j] : "") });
      i = j;
    } else if (ch === " ") {
      let j = i;
      while (j < src.length && src[j] === " ") j++;
      out.push({ text: src.slice(i, j), kind: "" });
      i = j;
    } else {
      let j = i;
      while (j < src.length && src[j] !== " " && src[j] !== '"' && !isLetter(src[j]) && !isDigit(src[j])) j++;
      out.push({ text: src.slice(i, j), kind: "p" });
      i = j;
    }
  }
  return out;
}

// A small seeded generator, so every run streams the same way.
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A line as the pieces the agent sends: spaces ride with the piece after them, and a long
// word arrives in parts.
function pieces(src: string): Token[] {
  const out: Token[] = [];
  let lead = "";
  for (const token of tokenize(src)) {
    if (token.kind === "") {
      lead += token.text;
      continue;
    }
    let rest = token.text;
    while (rest.length > 4) {
      out.push({ text: lead + rest.slice(0, 3), kind: token.kind });
      lead = "";
      rest = rest.slice(3);
    }
    out.push({ text: lead + rest, kind: token.kind });
    lead = "";
  }
  return out;
}

// When each piece lands: bursts of one to three, 16 to 48 ms apart, and a breath between lines.
// The second file starts a moment after the first is done; `open` marks where it is opened.
function schedule(): Emit[] {
  const random = seeded(20);
  const out: Emit[] = [];
  let at = 0;
  for (let doc = 0; doc < DOCS.length; doc++) {
    if (doc > 0) {
      at += SWITCH;
      out.push({ at: at, doc: doc, line: -1, text: "", kind: "open", end: false });
      at += 160;
    }
    const added = DOCS[doc].added;
    for (let line = DOCS[doc].written; line < added.length; line++) {
      const parts = pieces(added[line]);
      let i = 0;
      while (i < parts.length) {
        const burst = 1 + Math.floor(random() * 3);
        for (let b = 0; b < burst && i < parts.length; b++) {
          out.push({ at: at, doc: doc, line: line, text: parts[i].text, kind: parts[i].kind, end: false });
          i++;
        }
        at += 16 + Math.floor(random() * 32);
      }
      at += 110 + Math.floor(random() * 60);
      out.push({ at: at, doc: doc, line: line, text: "", kind: "", end: true });
      at += 50;
    }
  }
  return out;
}

function el(tag: string, className: string, text: string): HTMLElement {
  const node = document.createElement(tag);
  if (className !== "") node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

function row(className: string, number: string, mark: string): HTMLElement {
  const line = el("div", className, "");
  line.appendChild(el("span", "g", number));
  if (mark !== "") line.appendChild(el("span", "m", mark));
  return line;
}

function fill(parent: HTMLElement, src: string): void {
  for (const token of tokenize(src)) {
    if (token.kind === "") parent.appendChild(document.createTextNode(token.text));
    else parent.appendChild(el("span", token.kind, token.text));
  }
}

// The placeholder for a line that hasn't arrived: one bar for each of its words.
function bones(line: HTMLElement, src: string): void {
  let indent = 0;
  while (indent < src.length && src[indent] === " ") indent++;
  line.appendChild(document.createTextNode(src.slice(0, indent)));
  if (indent === src.length) return;
  for (const word of src.slice(indent).split(" ")) {
    const bone = el("i", "bone", "");
    bone.style.width = String(Math.min(64, 6 + word.length * 5)) + "px";
    line.appendChild(bone);
  }
}

interface Editor {
  removed: HTMLElement[];
  rows: HTMLElement[];
  band: HTMLElement;
  adds: HTMLElement;
  tail: HTMLElement;
  caret: HTMLElement;
  state: HTMLElement;
}

function ghost(doc: Doc, index: number, opacity: number): HTMLElement {
  const line = row("ln add ghost", String(doc.before.length + index + 1), "+");
  bones(line, doc.added[index]);
  line.style.opacity = String(opacity);
  return line;
}

// Builds a file as it stands when it opens: the hunk's first lines written, the next one live
// and empty, and placeholders under it.
function buildEditor(code: HTMLElement, doc: Doc): Editor {
  while (code.firstChild !== null) code.removeChild(code.firstChild);
  for (let i = 0; i < doc.before.length; i++) {
    const line = row("ln", String(i + 1), "");
    fill(line, doc.before[i]);
    code.appendChild(line);
  }

  const hunk = el("div", "hunk", "");
  hunk.appendChild(el("b", "", doc.title));
  hunk.appendChild(el("span", "plus", "+" + String(doc.added.length)));
  if (doc.removed.length > 0) hunk.appendChild(el("span", "minus", "−" + String(doc.removed.length)));
  const state = el("span", "", "streaming");
  hunk.appendChild(state);
  code.appendChild(hunk);

  const removed: HTMLElement[] = [];
  for (const src of doc.removed) {
    const line = row("ln del", "", "−");
    line.appendChild(el("span", "tx", src));
    code.appendChild(line);
    removed.push(line);
  }

  const adds = el("div", "adds", "");
  const band = el("div", "band", "");
  band.style.transform = "translateY(" + String(doc.written * ROW) + "px)";
  adds.appendChild(band);
  const rows: HTMLElement[] = [];
  const caret = el("i", "caret", "");
  for (let i = 0; i < doc.added.length; i++) {
    let line: HTMLElement;
    if (i < doc.written) {
      line = row("ln add", String(doc.before.length + i + 1), "+");
      fill(line, doc.added[i]);
    } else if (i === doc.written) {
      line = row("ln add live", String(doc.before.length + i + 1), "+");
      line.appendChild(caret);
    } else {
      line = ghost(doc, i, GHOST_OPACITY[Math.min(i - doc.written - 1, GHOSTS - 1)]);
    }
    adds.appendChild(line);
    rows.push(line);
  }
  code.appendChild(adds);

  const tail = el("div", "tail", "");
  for (let i = 0; i < doc.after.length; i++) {
    const line = row("ln", String(doc.before.length + doc.added.length + i + 1), "");
    fill(line, doc.after[i]);
    tail.appendChild(line);
  }
  code.appendChild(tail);
  return { removed: removed, rows: rows, band: band, adds: adds, tail: tail, caret: caret, state: state };
}

function indentOf(src: string): number {
  let indent = 0;
  while (indent < src.length && src[indent] === " ") indent++;
  return indent;
}

// The minimap: one thin bar per line, in the colour of what the line is.
function drawMinimap(canvas: HTMLCanvasElement, doc: Doc, folded: number, live: number, shown: number): void {
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.clearRect(0, 0, 42, 560);
  let y = 4;
  ctx.fillStyle = "rgba(214, 212, 207, 0.22)";
  for (const src of doc.before) {
    if (src.length > 0) ctx.fillRect(3 + indentOf(src) * 0.6, y, (src.length - indentOf(src)) * 0.6, 1.6);
    y += 4.2;
  }
  y += 4.2;
  ctx.fillStyle = "rgba(199, 123, 110, 0.6)";
  for (let i = folded; i < doc.removed.length; i++) {
    const src = doc.removed[i];
    ctx.fillRect(3 + indentOf(src) * 0.6, y, (src.length - indentOf(src)) * 0.6, 1.6);
    y += 3.2;
  }
  for (let i = 0; i < shown; i++) {
    const src = doc.added[i];
    const x = 3 + indentOf(src) * 0.6;
    const width = (src.length - indentOf(src)) * 0.6;
    if (i < live) {
      ctx.fillStyle = "rgba(111, 207, 142, 0.7)";
      ctx.fillRect(x, y, width, 1.6);
    } else if (i === live) {
      ctx.fillStyle = "rgba(111, 207, 142, 0.18)";
      ctx.fillRect(0, y - 3, 42, 8);
      ctx.fillStyle = "#6fcf8e";
      ctx.fillRect(x, y, Math.max(width, 3), 2.4);
    } else {
      ctx.fillStyle = "rgba(120, 120, 112, 0.6)";
      ctx.fillRect(x, y, width, 1.6);
    }
    y += 4.2;
  }
  ctx.fillStyle = "rgba(214, 212, 207, 0.22)";
  for (const src of doc.after) {
    if (src.length > 0) ctx.fillRect(3 + indentOf(src) * 0.6, y, (src.length - indentOf(src)) * 0.6, 1.6);
    y += 4.2;
  }
}

function barHeight(index: number): number {
  const random = seeded(900 + index);
  return (0.25 + 0.75 * Math.pow(random(), 0.7)) * 40;
}

// The token stream: a bar for every 60 ms, sliding left, with the newest two in green.
function drawTokens(canvas: HTMLCanvasElement, elapsed: number): void {
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.clearRect(0, 0, 268, 46);
  const position = elapsed / 60;
  const first = Math.floor(position);
  const shift = (position - first) * 5.06;
  for (let i = 0; i < 54; i++) {
    const height = barHeight(first + i);
    const age = i / 53;
    ctx.fillStyle = i >= 52 ? "#6fcf8e" : "rgba(163, 161, 154, " + String(0.25 + age * 0.6) + ")";
    ctx.fillRect(i * 5.06 - shift, 46 - height, 3, height);
  }
}

const STEPS: string[] = ["Read send.ts", "Found fixed delay", "Rewriting backoff", "Update tests", "Run suite"];
const TOTAL = SEND.added.length + TESTS.added.length;

function App() {
  // Which file is open, how many of each hunk's lines are written, and how many tests of the
  // suite have passed (-1 until it starts).
  const [open, setOpen] = useState(0);
  const [sent, setSent] = useState(SEND.written);
  const [tested, setTested] = useState(TESTS.written);
  const [passed, setPassed] = useState(-1);

  useEffect(() => {
    const code = document.getElementById("code")!;
    const minimap = document.getElementById("minimap") as HTMLCanvasElement;
    const bars = document.getElementById("bars") as HTMLCanvasElement;
    const count = document.getElementById("count")!;
    const place = document.getElementById("place")!;
    const phase = document.getElementById("phase")!;
    const emits = schedule();
    const finish = emits[emits.length - 1].at;

    let doc = SEND;
    let editor = buildEditor(code, doc);
    let start = -1;
    let next = 0;
    let folded = 0;
    let live = doc.written;
    let column = 0;
    let suite = -1;
    let fresh: HTMLElement[] = [];
    let settle: HTMLElement[] = [];
    let appear: HTMLElement[] = [];
    let slide = false;
    let handle = 0;

    function show(index: number): void {
      doc = DOCS[index];
      editor = buildEditor(code, doc);
      folded = 0;
      live = doc.written;
      column = 0;
      fresh = [];
      settle = [];
      appear = [];
      slide = false;
      drawMinimap(minimap, doc, 0, live, editor.rows.length);
    }

    function reset(): void {
      show(0);
      start = -1;
      next = 0;
      suite = -1;
      setOpen(0);
      setSent(SEND.written);
      setTested(TESTS.written);
      setPassed(-1);
      phase.textContent = STEPS[2];
      place.textContent = "Ln " + String(SEND.before.length + SEND.written + 1) + ", Col 1";
    }

    function wrote(index: number, lines: number): void {
      if (index === 0) setSent(lines);
      else setTested(lines);
    }

    function endLine(index: number, line: number): void {
      editor.rows[line].className = "ln add";
      if (line + 1 >= doc.added.length) {
        editor.caret.remove();
        editor.band.style.opacity = "0";
        editor.state.textContent = "ready";
        place.textContent = "Ln " + String(doc.before.length + doc.added.length) + ", Col " + String(doc.added[line].length + 1);
        live = doc.added.length;
        wrote(index, doc.added.length);
        phase.textContent = STEPS[index + 3];
        return;
      }
      live = line + 1;
      column = 0;
      const now = editor.rows[live];
      while (now.childNodes.length > 2) now.removeChild(now.lastChild!);
      now.className = "ln add live";
      now.style.opacity = "1";
      now.appendChild(editor.caret);
      editor.band.style.transform = "translateY(" + String(live * ROW) + "px)";
      for (let i = live + 1; i < editor.rows.length; i++) {
        editor.rows[i].style.opacity = String(GHOST_OPACITY[Math.min(i - live - 1, GHOSTS - 1)]);
      }
      // One more placeholder comes into view under the last, and the file below makes room.
      if (editor.rows.length < doc.added.length && editor.rows.length <= live + GHOSTS) {
        const more = ghost(doc, editor.rows.length, 0);
        editor.adds.appendChild(more);
        editor.rows.push(more);
        appear.push(more);
        editor.tail.className = "tail snap";
        editor.tail.style.transform = "translateY(" + String(-ROW) + "px)";
        slide = true;
      }
      wrote(index, live);
    }

    function frame(time: number): void {
      handle = window.requestAnimationFrame(frame);
      if (start < 0) start = time;
      const elapsed = time - start - HOLD;

      // What the last frame left to start once its styles were in place.
      for (const span of settle) span.className = "tok " + span.className.replace("tok fresh ", "");
      settle = fresh;
      fresh = [];
      for (const line of appear) line.style.opacity = String(GHOST_OPACITY[GHOSTS - 1]);
      appear = [];
      if (slide) {
        editor.tail.className = "tail";
        editor.tail.style.transform = "translateY(0px)";
        slide = false;
      }

      const clock = elapsed < 0 ? 0 : elapsed;
      count.textContent = String(180 + Math.floor(clock * 0.096));
      drawTokens(bars, clock);
      if (elapsed < 0) return;

      let changed = false;
      while (folded < doc.removed.length && elapsed >= folded * 180) {
        editor.removed[folded].className = "ln del gone";
        folded++;
        changed = true;
      }
      while (next < emits.length && emits[next].at <= elapsed) {
        const emit = emits[next];
        next++;
        if (emit.kind === "open") {
          show(emit.doc);
          setOpen(emit.doc);
        } else if (emit.end) {
          endLine(emit.doc, emit.line);
          changed = true;
        } else {
          const span = el("span", "tok fresh " + emit.kind, emit.text);
          editor.rows[emit.line].insertBefore(span, editor.caret);
          fresh.push(span);
          column += emit.text.length;
        }
      }
      if (live < doc.added.length) {
        place.textContent = "Ln " + String(doc.before.length + live + 1) + ", Col " + String(column + 1);
      }
      if (changed) drawMinimap(minimap, doc, folded, live, editor.rows.length);

      // The suite runs once the tests are written: a test passes every 90 ms.
      if (elapsed >= finish) {
        const now = Math.min(SUITE, Math.floor((elapsed - finish) / SUITE_STEP));
        if (now !== suite) {
          suite = now;
          setPassed(now);
        }
      }
    }

    // R replays the stream, unless the key is being typed into a field.
    function onKey(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key === "r" || event.key === "R") reset();
    }

    drawMinimap(minimap, doc, 0, live, editor.rows.length);
    drawTokens(bars, 0);
    handle = window.requestAnimationFrame(frame);
    window.addEventListener("keydown", onKey);
    return () => {
      window.cancelAnimationFrame(handle);
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  // The log keeps its newest line in view.
  useEffect(() => {
    const viewport = document.getElementById("edits");
    if (viewport !== null) viewport.scrollTop = viewport.scrollHeight;
  }, [sent, tested]);

  const file = DOCS[open].name;
  const testing = sent >= SEND.added.length;
  const running = passed >= 0;
  const current = running ? 4 : testing ? 3 : 2;
  const edits: { key: string; number: number; text: string }[] = [];
  for (let i = 0; i < sent; i++) edits.push({ key: "s" + String(i), number: SEND.before.length + i + 1, text: SEND.added[i].trim() });
  for (let i = 0; i < tested; i++) edits.push({ key: "t" + String(i), number: TESTS.before.length + i + 1, text: TESTS.added[i].trim() });

  function note(index: number): string {
    if (index === 0) return "42 lines · 1 loop";
    if (index === 1) return "sleep(1000) on line 18";
    if (index === 2) {
      if (testing) return "12 lines · send.ts";
      return "line " + String(SEND.before.length + sent + 1) + " · " + String(sent + 1) + " of 12";
    }
    if (index === 3) {
      if (running) return "16 lines · send.test.ts";
      if (!testing) return "send.test.ts";
      return "line " + String(TESTS.before.length + Math.min(tested + 1, TESTS.added.length)) + " · " + String(Math.min(tested + 1, TESTS.added.length)) + " of 16";
    }
    if (!running) return "";
    return passed >= SUITE ? "24 passed" : String(passed) + " of 24 passed";
  }

  return (
    <div className="app">
      <div className="bar"></div>
      <div className="title">relay-client<span>{file}</span></div>
      <Button className="cmd"><span>Search or ask</span><span className="kbd">⌘K</span></Button>
      <div className="branch"><i className="dot"></i>retry-backoff</div>

      <nav className="tree">
        <div className="label">Source</div>
        <Tree aria-label="Source" value={file} defaultExpanded={["transport", "queue", "tests"]}>
          <TreeItem value="transport">
            <TreeItemLabel>transport</TreeItemLabel>
            <TreeGroup>
              <TreeItem value="send.ts"><TreeItemLabel><i className="leaf"></i>send.ts<span className="note plus">+{SEND.added.length}</span></TreeItemLabel></TreeItem>
              <TreeItem value="timing.ts"><TreeItemLabel><i className="leaf"></i>timing.ts</TreeItemLabel></TreeItem>
              <TreeItem value="types.ts"><TreeItemLabel><i className="leaf"></i>types.ts</TreeItemLabel></TreeItem>
              <TreeItem value="http.ts"><TreeItemLabel><i className="leaf"></i>http.ts</TreeItemLabel></TreeItem>
            </TreeGroup>
          </TreeItem>
          <TreeItem value="queue">
            <TreeItemLabel>queue</TreeItemLabel>
            <TreeGroup>
              <TreeItem value="batch.ts"><TreeItemLabel><i className="leaf"></i>batch.ts</TreeItemLabel></TreeItem>
              <TreeItem value="drain.ts"><TreeItemLabel><i className="leaf"></i>drain.ts</TreeItemLabel></TreeItem>
            </TreeGroup>
          </TreeItem>
          <TreeItem value="tests">
            <TreeItemLabel>tests</TreeItemLabel>
            <TreeGroup>
              <TreeItem value="send.test.ts"><TreeItemLabel><i className="leaf"></i>send.test.ts<span className={testing ? "note plus" : "note"}>{testing ? "+" + String(tested) : "next"}</span></TreeItemLabel></TreeItem>
              <TreeItem value="queue.test.ts"><TreeItemLabel><i className="leaf"></i>queue.test.ts</TreeItemLabel></TreeItem>
            </TreeGroup>
          </TreeItem>
          <TreeItem value="package.json"><TreeItemLabel>package.json</TreeItemLabel></TreeItem>
          <TreeItem value="tsconfig.json"><TreeItemLabel>tsconfig.json</TreeItemLabel></TreeItem>
        </Tree>
      </nav>

      <Tabs value={file}>
        <TabsList aria-label="Open files">
          <TabsTab value="send.ts"><i className="dot"></i>send.ts</TabsTab>
          <TabsTab value="types.ts">types.ts</TabsTab>
          <TabsTab value="send.test.ts">{testing && <i className="dot"></i>}send.test.ts</TabsTab>
        </TabsList>
      </Tabs>

      <div id="code" className="code"></div>
      <div className="mini">
        <canvas id="minimap" width="84" height="1120"></canvas>
        <div className="mwin"></div>
      </div>

      <aside className="agent">
        <div className="label"><span>Agent</span><b><i className="dot"></i>Streaming</b></div>
        <div className="ask">Make retries exponential with jitter, and stop on errors that can’t succeed.</div>

        <Timeline aria-label="Plan">
          {STEPS.map((title, index) => {
            const status = index < current ? "complete" : index === current ? "current" : "upcoming";
            const text = note(index);
            return (
              <TimelineItem key={title} status={status}>
                <TimelineMarker />
                {index < STEPS.length - 1 && <TimelineConnector />}
                <TimelineTitle>{title}</TimelineTitle>
                {text !== "" && <TimelineDescription>{text}</TimelineDescription>}
              </TimelineItem>
            );
          })}
        </Timeline>

        <Separator />
        <div className="card">
          <div className="label"><span>Token stream</span><span>live</span></div>
          <div className="big"><b id="count">180</b><span>tokens · 96 / s</span></div>
          <canvas id="bars" width="536" height="92"></canvas>
        </div>

        <Separator />
        <div className="card">
          <div className="label"><span>Changes</span><span>2 files</span></div>
          <div className="file" style={{ marginTop: "6px" }}>send.ts<span><span className="plus">+{SEND.added.length}</span><span className="minus">−{SEND.removed.length}</span></span></div>
          <div className={testing ? "file" : "file idle"}>send.test.ts<span className={testing ? "plus" : ""}>{testing ? "+" + String(tested) : "queued"}</span></div>
        </div>

        <Separator />
        <div className="card">
          <div className="label"><span>Context</span><span>18% used</span></div>
          <Progress value={18} aria-label="Context used">
            <ProgressTrack>
              <ProgressIndicator />
            </ProgressTrack>
          </Progress>
          <div className="chips"><span className="kbd">send.ts</span><span className="kbd">http.ts</span><span className="kbd">timing.ts</span></div>
        </div>

        <Separator />
        <div className="edits">
          <div className="label"><span>Edits</span><span id="written">{sent + tested} of {TOTAL}</span></div>
          <ScrollArea>
            <ScrollAreaViewport id="edits" role="log" aria-label="Edits">
              <ScrollAreaContent>
                {edits.map((edit, index) => (
                  <div key={edit.key} className={index === edits.length - 1 ? "edit new" : "edit"}>
                    <i>{edit.number}</i><b>+</b><span>{edit.text}</span>
                  </div>
                ))}
              </ScrollAreaContent>
            </ScrollAreaViewport>
          </ScrollArea>
        </div>

        <div className="btns">
          <Button id="accept" className="btn pri">Accept<span className="kbd">⌘↵</span></Button>
          <Button id="reject" className="btn sec">Reject<span className="kbd">⌘⌫</span></Button>
        </div>
        <div className="steer">
          <Input id="steer" placeholder="Steer the agent" aria-label="Steer the agent" />
          <span className="kbd">Tab</span>
        </div>
      </aside>

      <footer className="status">
        <span><b id="phase">Rewriting backoff</b></span>
        <span id="place">Ln 20, Col 1</span>
        <span>TypeScript 7</span>
        <span className="end">UTF-8</span>
        <span>Spaces 2</span>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
