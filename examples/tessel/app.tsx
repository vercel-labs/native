// Tessel, a code editor with an agent's edit streaming into the open file: removed lines fold
// away, added lines arrive token by token behind a caret, and the agent panel follows along with
// its plan, a token counter and a log of the lines written. React renders the window, the parts
// with behaviour come from the UI SDK, and the stream itself is drawn from one frame callback.

import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Separator } from "@ui-sdk/react/separator";
import { Tabs, TabsList, TabsTab } from "@ui-sdk/react/tabs";
import { Timeline, TimelineConnector, TimelineDescription, TimelineItem, TimelineMarker, TimelineTitle } from "@ui-sdk/react/timeline";
import { Tree, TreeGroup, TreeItem, TreeItemLabel } from "@ui-sdk/react/tree";

const BEFORE: string[] = [
  'import { sleep } from "./timing";',
  'import { HttpError, NetworkError, RetryError } from "./errors";',
  'import type { Request, Result } from "./types";',
  "",
  "const MAX_ATTEMPTS = 5;",
  "",
  "// Sends one request, retrying when the failure may be transient.",
  "export async function send(req: Request): Promise<Result> {",
  "  let attempt = 0;",
  "  let lastError: unknown;",
  "",
  "  while (attempt < MAX_ATTEMPTS) {",
  "    try {",
];

const REMOVED: string[] = [
  "      return await transport.post(req);",
  "    } catch (err) {",
  "      lastError = err;",
  "      attempt += 1;",
  "      await sleep(1000);",
];

const ADDED: string[] = [
  "      return await transport.post(req, { signal });",
  "    } catch (err) {",
  "      if (!isRetryable(err)) throw err;",
  "      lastError = err;",
  "      attempt += 1;",
  "      const base = Math.min(8000, 250 * 2 ** attempt);",
  "      const jitter = base * (0.5 + Math.random() * 0.5);",
  "      const delay = Math.round(base + jitter);",
  "      onRetry({ attempt, delay, cause: err });",
  "      await sleep(delay, { signal });",
  "    }",
  "  }",
];

const AFTER: string[] = [
  "",
  '  throw new RetryError("send failed", { cause: lastError });',
  "}",
  "",
  "function isRetryable(err: unknown): boolean {",
  "  if (err instanceof HttpError) {",
  "    return err.status === 429 || err.status >= 500;",
  "  }",
  "  return err instanceof NetworkError;",
  "}",
  "",
  "function onRetry(event: RetryEvent): void {",
  "  metrics.count(\"send.retry\", 1);",
  "  metrics.timing(\"send.delay\", event.delay);",
  "  log.debug(\"retrying\", event);",
  "}",
  "",
];

// The lines already written when the window opens, and the delay before the stream goes on.
const WRITTEN = 6;
const HOLD = 500;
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
function schedule(): Emit[] {
  const random = seeded(20);
  const out: Emit[] = [];
  let at = 0;
  for (let line = WRITTEN; line < ADDED.length; line++) {
    const parts = pieces(ADDED[line]);
    let i = 0;
    while (i < parts.length) {
      const burst = 1 + Math.floor(random() * 3);
      for (let b = 0; b < burst && i < parts.length; b++) {
        out.push({ at: at, line: line, text: parts[i].text, kind: parts[i].kind, end: false });
        i++;
      }
      at += 16 + Math.floor(random() * 32);
    }
    at += 110 + Math.floor(random() * 60);
    out.push({ at: at, line: line, text: "", kind: "", end: true });
    at += 50;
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

function ghost(index: number, opacity: number): HTMLElement {
  const line = row("ln add ghost", String(BEFORE.length + index + 1), "+");
  bones(line, ADDED[index]);
  line.style.opacity = String(opacity);
  return line;
}

// Builds the file as it stands when the window opens: the hunk's first lines written, the
// next one live and empty, and placeholders under it.
function buildEditor(code: HTMLElement): Editor {
  while (code.firstChild !== null) code.removeChild(code.firstChild);
  for (let i = 0; i < BEFORE.length; i++) {
    const line = row("ln", String(i + 1), "");
    fill(line, BEFORE[i]);
    code.appendChild(line);
  }

  const hunk = el("div", "hunk", "");
  hunk.appendChild(el("b", "", "Backoff rewrite"));
  hunk.appendChild(el("span", "plus", "+12"));
  hunk.appendChild(el("span", "minus", "−5"));
  const state = el("span", "", "streaming");
  hunk.appendChild(state);
  code.appendChild(hunk);

  const removed: HTMLElement[] = [];
  for (const src of REMOVED) {
    const line = row("ln del", "", "−");
    line.appendChild(el("span", "tx", src));
    code.appendChild(line);
    removed.push(line);
  }

  const adds = el("div", "adds", "");
  const band = el("div", "band", "");
  band.style.transform = "translateY(" + String(WRITTEN * ROW) + "px)";
  adds.appendChild(band);
  const rows: HTMLElement[] = [];
  const caret = el("i", "caret", "");
  for (let i = 0; i < ADDED.length && i <= WRITTEN + GHOSTS; i++) {
    let line: HTMLElement;
    if (i < WRITTEN) {
      line = row("ln add", String(BEFORE.length + i + 1), "+");
      fill(line, ADDED[i]);
    } else if (i === WRITTEN) {
      line = row("ln add live", String(BEFORE.length + i + 1), "+");
      line.appendChild(caret);
    } else {
      line = ghost(i, GHOST_OPACITY[i - WRITTEN - 1]);
    }
    adds.appendChild(line);
    rows.push(line);
  }
  code.appendChild(adds);

  const tail = el("div", "tail", "");
  for (let i = 0; i < AFTER.length; i++) {
    const line = row("ln", String(BEFORE.length + ADDED.length + i + 1), "");
    fill(line, AFTER[i]);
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
function drawMinimap(canvas: HTMLCanvasElement, folded: number, written: number, live: number, shown: number): void {
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.clearRect(0, 0, 42, 560);
  let y = 4;
  ctx.fillStyle = "rgba(214, 212, 207, 0.22)";
  for (const src of BEFORE) {
    if (src.length > 0) ctx.fillRect(3 + indentOf(src) * 0.6, y, (src.length - indentOf(src)) * 0.6, 1.6);
    y += 4.2;
  }
  y += 4.2;
  ctx.fillStyle = "rgba(199, 123, 110, 0.6)";
  for (let i = folded; i < REMOVED.length; i++) {
    const src = REMOVED[i];
    ctx.fillRect(3 + indentOf(src) * 0.6, y, (src.length - indentOf(src)) * 0.6, 1.6);
    y += 3.2;
  }
  for (let i = 0; i < shown; i++) {
    const src = ADDED[i];
    const x = 3 + indentOf(src) * 0.6;
    const width = (src.length - indentOf(src)) * 0.6;
    if (i < written) {
      ctx.fillStyle = "rgba(111, 207, 142, 0.7)";
      ctx.fillRect(x, y, width, 1.6);
    } else if (i === live) {
      ctx.fillStyle = "rgba(111, 207, 142, 0.18)";
      ctx.fillRect(0, y - 3, 42, 8);
      ctx.fillStyle = "#6fcf8e";
      ctx.fillRect(x, y, width, 2.4);
    } else {
      ctx.fillStyle = "rgba(120, 120, 112, 0.6)";
      ctx.fillRect(x, y, width, 1.6);
    }
    y += 4.2;
  }
  ctx.fillStyle = "rgba(214, 212, 207, 0.22)";
  for (const src of AFTER) {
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

const STEPS = [
  { title: "Read send.ts", note: "42 lines · 1 loop" },
  { title: "Found fixed delay", note: "sleep(1000) on line 18" },
  { title: "Rewriting backoff", note: "" },
  { title: "Update tests", note: "send.test.ts" },
  { title: "Run suite", note: "" },
];

function App() {
  // How many of the hunk's lines are written, and whether the agent has moved on to the tests.
  const [written, setWritten] = useState(WRITTEN);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    const code = document.getElementById("code")!;
    const minimap = document.getElementById("minimap") as HTMLCanvasElement;
    const bars = document.getElementById("bars") as HTMLCanvasElement;
    const count = document.getElementById("count")!;
    const place = document.getElementById("place")!;
    const emits = schedule();

    let editor = buildEditor(code);
    let start = -1;
    let next = 0;
    let folded = 0;
    let live = WRITTEN;
    let column = 0;
    let fresh: HTMLElement[] = [];
    let settle: HTMLElement[] = [];
    let appear: HTMLElement[] = [];
    let slide = false;
    let handle = 0;

    function reset(): void {
      editor = buildEditor(code);
      start = -1;
      next = 0;
      folded = 0;
      live = WRITTEN;
      column = 0;
      fresh = [];
      settle = [];
      appear = [];
      slide = false;
      setWritten(WRITTEN);
      setTesting(false);
      place.textContent = "Ln " + String(BEFORE.length + WRITTEN + 1) + ", Col 1";
    }

    function endLine(line: number): void {
      const done = editor.rows[line];
      done.className = "ln add";
      if (line + 1 >= ADDED.length) {
        editor.caret.remove();
        editor.band.style.opacity = "0";
        editor.state.textContent = "ready";
        place.textContent = "Ln " + String(BEFORE.length + ADDED.length) + ", Col " + String(ADDED[line].length + 1);
        live = ADDED.length;
        setWritten(ADDED.length);
        setTesting(true);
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
        editor.rows[i].style.opacity = String(GHOST_OPACITY[i - live - 1]);
      }
      // One more placeholder comes into view under the last, and the file below makes room.
      if (editor.rows.length < ADDED.length && editor.rows.length <= live + GHOSTS) {
        const more = ghost(editor.rows.length, 0);
        editor.adds.appendChild(more);
        editor.rows.push(more);
        appear.push(more);
        editor.tail.className = "tail snap";
        editor.tail.style.transform = "translateY(" + String(-ROW) + "px)";
        slide = true;
      }
      setWritten(live);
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
      while (folded < REMOVED.length && elapsed >= folded * 180) {
        editor.removed[folded].className = "ln del gone";
        folded++;
        changed = true;
      }
      while (next < emits.length && emits[next].at <= elapsed) {
        const emit = emits[next];
        next++;
        if (emit.end) {
          endLine(emit.line);
          changed = true;
          continue;
        }
        const span = el("span", "tok fresh " + emit.kind, emit.text);
        editor.rows[emit.line].insertBefore(span, editor.caret);
        fresh.push(span);
        column += emit.text.length;
      }
      if (live < ADDED.length) {
        place.textContent = "Ln " + String(BEFORE.length + live + 1) + ", Col " + String(column + 1);
      }
      if (changed) drawMinimap(minimap, folded, live, live, editor.rows.length);
    }

    // R replays the stream, unless the key is being typed into a field.
    function onKey(event: KeyboardEvent): void {
      const target = event.target as HTMLElement | null;
      if (target !== null && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.key === "r" || event.key === "R") reset();
    }

    drawMinimap(minimap, 0, WRITTEN, WRITTEN, editor.rows.length);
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
  }, [written]);

  const edits: number[] = [];
  for (let i = 0; i < written; i++) edits.push(i);
  const line = written < ADDED.length ? written + 1 : ADDED.length;

  return (
    <div className="app">
      <div className="bar"></div>
      <div className="title">relay-client<span>send.ts</span></div>
      <Button className="cmd"><span>Search or ask</span><span className="kbd">⌘K</span></Button>
      <div className="branch"><i className="dot"></i>retry-backoff</div>

      <nav className="tree">
        <div className="label">Source</div>
        <Tree aria-label="Source" defaultValue="send.ts" defaultExpanded={["transport", "queue", "tests"]}>
          <TreeItem value="transport">
            <TreeItemLabel>transport</TreeItemLabel>
            <TreeGroup>
              <TreeItem value="send.ts"><TreeItemLabel><i className="leaf"></i>send.ts<span className="note plus">+{written}</span></TreeItemLabel></TreeItem>
              <TreeItem value="timing.ts"><TreeItemLabel><i className="leaf"></i>timing.ts</TreeItemLabel></TreeItem>
              <TreeItem value="types.ts"><TreeItemLabel><i className="leaf"></i>types.ts</TreeItemLabel></TreeItem>
              <TreeItem value="errors.ts"><TreeItemLabel><i className="leaf"></i>errors.ts</TreeItemLabel></TreeItem>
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
              <TreeItem value="send.test.ts"><TreeItemLabel><i className="leaf"></i>send.test.ts<span className={testing ? "note plus" : "note"}>{testing ? "now" : "next"}</span></TreeItemLabel></TreeItem>
              <TreeItem value="queue.test.ts"><TreeItemLabel><i className="leaf"></i>queue.test.ts</TreeItemLabel></TreeItem>
            </TreeGroup>
          </TreeItem>
          <TreeItem value="package.json"><TreeItemLabel>package.json</TreeItemLabel></TreeItem>
          <TreeItem value="tsconfig.json"><TreeItemLabel>tsconfig.json</TreeItemLabel></TreeItem>
        </Tree>
      </nav>

      <Tabs defaultValue="send.ts">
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
          {STEPS.map((step, index) => {
            const current = testing ? 3 : 2;
            const status = index < current ? "complete" : index === current ? "current" : "upcoming";
            let note = step.note;
            if (index === 2) note = testing ? "12 lines · send.ts" : "line " + String(BEFORE.length + line) + " · " + String(line) + " of 12";
            return (
              <TimelineItem key={step.title} status={status}>
                <TimelineMarker />
                {index < STEPS.length - 1 && <TimelineConnector />}
                <TimelineTitle>{step.title}</TimelineTitle>
                {note !== "" && <TimelineDescription>{note}</TimelineDescription>}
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
          <div className="file" style={{ marginTop: "6px" }}>send.ts<span><span className="plus">+{written}</span><span className="minus">−5</span></span></div>
          <div className={testing ? "file" : "file idle"}>send.test.ts<span className={testing ? "plus" : ""}>{testing ? "writing" : "queued"}</span></div>
        </div>

        <Separator />
        <div className="card">
          <div className="label"><span>Context</span><span>18% used</span></div>
          <div role="progressbar" aria-label="Context used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={18} className="progress">
            <div className="progress-fill" style={{ width: "18%" }}></div>
          </div>
          <div className="chips"><span className="kbd">send.ts</span><span className="kbd">errors.ts</span><span className="kbd">timing.ts</span></div>
        </div>

        <Separator />
        <div className="edits">
          <div className="label"><span>Edits</span><span>{written} of 12</span></div>
          <ScrollArea>
            <ScrollAreaViewport id="edits" role="log" aria-label="Edits">
              <ScrollAreaContent>
                {edits.map((index) => (
                  <div key={index} className={index === written - 1 ? "edit new" : "edit"}>
                    <i>{BEFORE.length + index + 1}</i><b>+</b>{ADDED[index].trim()}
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
        <span><b>Streaming</b></span>
        <span id="place">Ln 20, Col 1</span>
        <span>TypeScript 7</span>
        <span className="end">UTF-8</span>
        <span>Spaces 2</span>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
