// Kite, a keyboard-first mail client on one screen: the inbox sorts itself by intent. Each row is
// selected, lifts out of the list as a card and flies along a curve into one of four bundle stacks;
// the stack takes it as its top sheet, the count ticks, and the list closes the gap. The whole
// sequence is a function of the frame clock, so it loops and a headless run can land on any frame.

import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Avatar, AvatarFallback } from "@ui-sdk/react/avatar";
import { Button } from "@ui-sdk/react/button";
import { Input } from "@ui-sdk/react/input";
import { Progress, ProgressIndicator, ProgressTrack } from "@ui-sdk/react/progress";
import { Separator } from "@ui-sdk/react/separator";

interface Mail {
  id: string;
  from: string;
  initials: string;
  time: string;
  subject: string;
  snippet: string;
  chip: string;
  bundle: number;
}

interface Bundle {
  name: string;
  short: string;
  count: number;
  sub: string;
  hotkey: string;
  x: number;
  y: number;
  from: string;
  time: string;
  line: string;
}

interface Sorted {
  key: string;
  from: string;
  subject: string;
  bundle: string;
  time: string;
}

interface Sheet {
  key: string;
  from: string;
  time: string;
  line: string;
}

const INBOX: Mail[] = [
  { id: "mara", from: "Mara Quinn", initials: "MQ", time: "09:41", subject: "Launch copy review", snippet: "Can you look before noon?", chip: "Reply", bundle: 0 },
  { id: "northwind", from: "Northwind Air", initials: "NA", time: "09:38", subject: "Your boarding pass", snippet: "LIS → SFO, seat 14A", chip: "Trip", bundle: 1 },
  { id: "tram", from: "Tram 28 Tours", initials: "TT", time: "09:20", subject: "Saturday tickets", snippet: "10:30 departure", chip: "Trip", bundle: 1 },
  { id: "idris", from: "Idris Bello", initials: "IB", time: "09:12", subject: "Notes from Friday", snippet: "and two open questions", chip: "Reply", bundle: 0 },
  { id: "grocer", from: "Corner Grocer", initials: "CG", time: "08:47", subject: "Order 88214", snippet: "€ 37.45", chip: "Receipt", bundle: 2 },
  { id: "field", from: "Field Notes", initials: "FN", time: "08:30", subject: "Issue 212", snippet: "A field guide to slow mornings", chip: "Read", bundle: 3 },
  { id: "slow", from: "Slow Web Weekly", initials: "SW", time: "08:11", subject: "Seven essays", snippet: "worth your Sunday", chip: "Read", bundle: 3 },
  { id: "harbor", from: "Harbor Bank", initials: "HB", time: "08:02", subject: "November statement", snippet: "Your statement is ready", chip: "Receipt", bundle: 2 },
  { id: "lena", from: "Lena Fischer", initials: "LF", time: "07:44", subject: "Dinner Thursday?", snippet: "Table for six at eight", chip: "Reply", bundle: 0 },
];

const BUNDLES: Bundle[] = [
  { name: "Reply today", short: "Reply", count: 7, sub: "3 before noon", hotkey: "1", x: 548, y: 92, from: "Sam Okafor", time: "09:05", line: "Contract redlines, two small changes" },
  { name: "Travel", short: "Travel", count: 4, sub: "Lisbon, Thursday", hotkey: "2", x: 728, y: 92, from: "Casa do Rio", time: "08:51", line: "Booking confirmed · 3 nights" },
  { name: "Receipts", short: "Receipts", count: 8, sub: "€ 412.80 total", hotkey: "3", x: 548, y: 326, from: "Volt Energy", time: "08:20", line: "Payment received · € 64.10" },
  { name: "Read later", short: "Read later", count: 10, sub: "48 min reading", hotkey: "4", x: 728, y: 326, from: "The Compiler", time: "07:10", line: "The case for smaller tools" },
];

const EARLIER: Sorted[] = [
  { key: "atlas", from: "Atlas Rail", subject: "Seat change", bundle: "Travel", time: "09:26" },
  { key: "paper", from: "Paper & Co", subject: "Invoice 4417", bundle: "Receipts", time: "09:24" },
];

// The order the inbox is sorted in, as indexes into INBOX.
const ORDER = [2, 4, 6, 1, 7, 5, 0, 3, 8];
const TODAY = 38;
const SORTED_BEFORE = TODAY - INBOX.length;

// The timeline, in milliseconds of the frame clock.
const LEAD = 900; // before the first row is selected
const STEP = 550; // from one selection to the next
const LIFT = 260; // a selected row waits this long, then leaves
const GAP = 200; // the emptied slot keeps its dashed rule this long
const FLY = 700; // the flight to the bundle
const TRAIL = 300; // the dashed path fades this long after the landing
const HOLD = 1900; // the sorted inbox rests before the loop starts again
const FADE = 260; // the list and the stacks fade across the loop's seam
const CYCLE = LEAD + (ORDER.length - 1) * STEP + LIFT + FLY + HOLD;

// A row's phase: waiting, selected, in flight with its slot still open, in flight with the list
// closed over it, landed.
const WAITING = 0;
const SELECTED = 1;
const LEAVING = 2;
const AIRBORNE = 3;
const LANDED = 4;

const LIST_X = 30;
const LIST_Y = 218;
const ROW_H = 59;
const ROW_W = 480;
const CARD_W = 360;
const CARD_H = 58;
const LAND_SCALE = 0.46;
const SEGMENTS = 36;

function selectAt(turn: number): number {
  return LEAD + turn * STEP;
}

function phaseAt(turn: number, time: number): number {
  const local = time - selectAt(turn);
  if (local < 0) return WAITING;
  if (local < LIFT) return SELECTED;
  if (local < LIFT + GAP) return LEAVING;
  if (local < LIFT + FLY) return AIRBORNE;
  return LANDED;
}

function phasesAt(time: number): number[] {
  const phases: number[] = [];
  for (let i = 0; i < INBOX.length; i++) phases.push(WAITING);
  for (let turn = 0; turn < ORDER.length; turn++) phases[ORDER[turn]] = phaseAt(turn, time);
  return phases;
}

function signature(phases: number[]): string {
  let text = "";
  for (const phase of phases) text += String(phase);
  return text;
}

// The list position of a row: the rows above it that still hold their slot.
function slotOf(index: number, phases: number[]): number {
  let slot = 0;
  for (let i = 0; i < index; i++) if (phases[i] < AIRBORNE) slot++;
  return slot;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function cubic(a: number, b: number, c: number, d: number, t: number): number {
  const u = 1 - t;
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
}

// One flight: the cubic from the row's place to the bundle's top sheet, two control points that
// give each bundle its own arc, and the tilt at mid-flight.
interface Flight {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  x3: number;
  y3: number;
  tilt: number;
}

function flightOf(turn: number): Flight {
  const index = ORDER[turn];
  const mail = INBOX[index];
  const bundle = BUNDLES[mail.bundle];
  const fromX = LIST_X;
  const fromY = LIST_Y + slotOf(index, phasesAt(selectAt(turn) + LIFT)) * ROW_H;
  const toX = bundle.x - 1;
  const toY = bundle.y + 32;
  if (mail.bundle === 0) {
    return { x0: fromX, y0: fromY, x1: fromX + 170, y1: fromY - 250, x2: toX - 190, y2: toY - 90, x3: toX, y3: toY, tilt: -4 };
  }
  if (mail.bundle === 1) {
    return { x0: fromX, y0: fromY, x1: fromX + 220, y1: fromY - 380, x2: toX - 210, y2: toY - 104, x3: toX, y3: toY, tilt: -5 };
  }
  if (mail.bundle === 2) {
    return { x0: fromX, y0: fromY, x1: fromX + 190, y1: fromY + 40, x2: toX - 160, y2: toY + 84, x3: toX, y3: toY, tilt: 4 };
  }
  return { x0: fromX, y0: fromY, x1: fromX + 330, y1: fromY + 110, x2: toX, y2: toY + 230, x3: toX, y3: toY, tilt: -3 };
}

function cardScale(progress: number): number {
  return 1 + (LAND_SCALE - 1) * progress;
}

// The card starts as wide as its row and narrows to a card over the first quarter of the flight.
function cardWidth(progress: number): number {
  const t = clamp01(progress / 0.25);
  return ROW_W + (CARD_W - ROW_W) * t;
}

function placeCard(el: HTMLElement, flight: Flight, progress: number): void {
  const x = cubic(flight.x0, flight.x1, flight.x2, flight.x3, progress);
  const y = cubic(flight.y0, flight.y1, flight.y2, flight.y3, progress);
  const angle = flight.tilt * Math.sin(progress * Math.PI);
  el.style.width = cardWidth(progress).toFixed(2) + "px";
  el.style.transform = "translate(" + x.toFixed(2) + "px," + y.toFixed(2) + "px) rotate(" + angle.toFixed(3) + "deg) scale(" + cardScale(progress).toFixed(4) + ")";
}

// The dashed path runs through the card's centre. It is drawn as a polyline that ends where the
// path has got to, so the dashes stay where they are while the line grows.
function trailPath(flight: Flight, upTo: number): string {
  let d = "";
  const last = Math.max(1, Math.round(SEGMENTS * upTo));
  for (let i = 0; i <= last; i++) {
    const t = i / SEGMENTS;
    const scale = cardScale(t);
    const x = cubic(flight.x0, flight.x1, flight.x2, flight.x3, t) + (cardWidth(t) * scale) / 2;
    const y = cubic(flight.y0, flight.y1, flight.y2, flight.y3, t) + (CARD_H * scale) / 2;
    d += (i === 0 ? "M" : " L") + x.toFixed(1) + " " + y.toFixed(1);
  }
  return d;
}

function MailLine(props: { mail: Mail; active: boolean }) {
  const mail = props.mail;
  return (
    <>
      <Avatar className="avatar">
        <AvatarFallback>{mail.initials}</AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1">
        <div className="mail-head">
          {mail.from}
          <span className={props.active ? "tag tag-on" : "tag"}>{mail.chip}</span>
          <span className="mail-time">{mail.time}</span>
        </div>
        <div className="mail-line">
          {mail.subject} <span className="mail-snippet">— {mail.snippet}</span>
        </div>
      </div>
    </>
  );
}

function Kbd(props: { keys: string }) {
  return <kbd className="kbd">{props.keys}</kbd>;
}

function BundleStack(props: { bundle: Bundle; sheets: Sheet[]; count: number; hot: boolean }) {
  const bundle = props.bundle;
  const shown = props.sheets.slice(0, 5);
  return (
    <div className={props.hot ? "bundle bundle-hot" : "bundle"} style={{ left: bundle.x + "px", top: bundle.y + "px" }}>
      {shown.map((sheet, depth) => (
        <div key={sheet.key} className={"sheet sheet-" + String(depth)} style={{ zIndex: 5 - depth }}>
          <div className="sheet-body">
            <div className="sheet-head">
              {sheet.from}
              <span>{sheet.time}</span>
            </div>
            <div className="sheet-line">{sheet.line}</div>
            <div className="sheet-more">+ {props.count - 1} MORE</div>
          </div>
        </div>
      ))}
      <div className="bundle-foot">
        <b>{bundle.name}</b>
        <span className="tabular-nums">{props.count}</span>
      </div>
      <div className="bundle-sub">
        <Kbd keys={bundle.hotkey} />
        {bundle.sub}
      </div>
    </div>
  );
}

function App() {
  const [phases, setPhases] = useState(phasesAt(0));
  const stage = useRef<HTMLDivElement>(null);
  const cards = useRef<(HTMLDivElement | null)[]>([]);
  const lifts = useRef<(HTMLDivElement | null)[]>([]);
  const echoes = useRef<(HTMLDivElement | null)[]>([]);
  const paths = useRef<SVGSVGElement>(null);

  useEffect(() => {
    let frame = 0;
    let origin = -1;
    let shown = signature(phasesAt(0));
    const flights: Flight[] = [];
    for (let turn = 0; turn < ORDER.length; turn++) flights.push(flightOf(turn));

    const draw = (now: number) => {
      if (origin < 0) origin = now;
      const time = (now - origin) % CYCLE;

      const next = phasesAt(time);
      const mark = signature(next);
      if (mark !== shown) {
        shown = mark;
        setPhases(next);
      }

      // The seam of the loop: the sorted state fades out and the unsorted one fades in.
      const root = stage.current;
      if (root !== null) {
        const seam = Math.min(clamp01(time / FADE), clamp01((CYCLE - time) / FADE));
        root.style.opacity = seam.toFixed(3);
      }

      for (let turn = 0; turn < ORDER.length; turn++) {
        const card = cards.current[turn];
        const lift = lifts.current[turn];
        const echo = echoes.current[turn];
        const trail = paths.current === null ? undefined : paths.current.children[turn];
        if (card === null || card === undefined || lift === null || lift === undefined) continue;
        if (echo === null || echo === undefined || trail === undefined) continue;
        const local = time - selectAt(turn) - LIFT;
        const flight = flights[turn];

        if (local < 0 || local >= FLY + 60) {
          if (card.style.display !== "none") card.style.display = "none";
        } else {
          card.style.display = "flex";
          placeCard(card, flight, easeInOutCubic(clamp01(local / FLY)));
          lift.style.opacity = clamp01(local / 120).toFixed(3);
          card.style.opacity = clamp01((FLY + 60 - local) / 60).toFixed(3);
        }

        const behind = local - 90;
        if (behind < 0 || behind >= FLY) {
          if (echo.style.display !== "none") echo.style.display = "none";
        } else {
          echo.style.display = "block";
          placeCard(echo, flight, easeInOutCubic(clamp01(behind / FLY)));
        }

        if (local < 0 || local >= FLY + TRAIL) {
          if (trail.getAttribute("display") !== "none") trail.setAttribute("display", "none");
        } else {
          trail.setAttribute("display", "inline");
          // The path draws ahead of the card and is whole a third of the way into the flight.
          trail.setAttribute("d", trailPath(flight, clamp01(local / (FLY * 0.34))));
          trail.setAttribute("opacity", (0.7 * clamp01((FLY + TRAIL - local) / TRAIL)).toFixed(3));
        }
      }

      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);

  let landed = 0;
  for (const phase of phases) if (phase === LANDED) landed++;
  const left = INBOX.length - landed;
  const sorted = SORTED_BEFORE + landed;

  // What each bundle holds: its first sheet, then every card that has landed on it, newest first.
  const sheets: Sheet[][] = [];
  const counts: number[] = [];
  const hot: boolean[] = [];
  for (const bundle of BUNDLES) {
    sheets.push([
      { key: "first", from: bundle.from, time: bundle.time, line: bundle.line },
      { key: "under-1", from: "", time: "", line: "" },
      { key: "under-2", from: "", time: "", line: "" },
      { key: "under-3", from: "", time: "", line: "" },
    ]);
    counts.push(bundle.count);
    hot.push(false);
  }
  const justSorted: Sorted[] = [];
  for (const index of ORDER) {
    const mail = INBOX[index];
    const phase = phases[index];
    if (phase === LEAVING || phase === AIRBORNE) hot[mail.bundle] = true;
    if (phase !== LANDED) continue;
    sheets[mail.bundle].unshift({ key: mail.id, from: mail.from, time: mail.time, line: mail.subject + " · " + mail.snippet });
    counts[mail.bundle]++;
    justSorted.unshift({ key: mail.id, from: mail.from, subject: mail.subject, bundle: BUNDLES[mail.bundle].short, time: "09:42" });
  }
  for (const earlier of EARLIER) justSorted.push(earlier);

  return (
    <main className="window">
      <header className="titlebar">
        <div className="app-title">
          Kite<span>Monday triage</span>
        </div>
        <div className="search">
          <Input className="search-input" placeholder="Search mail" aria-label="Search mail" />
          <Kbd keys="⌘K" />
        </div>
        <Avatar className="avatar avatar-me">
          <AvatarFallback>RA</AvatarFallback>
        </Avatar>
      </header>
      <Separator className="rule rule-top" />
      <div className="pane" />
      <Separator orientation="vertical" className="rule rule-split" />

      <section className="hero">
        <div className="hero-count">
          <div className="digit">
            <div className="digit-strip" style={{ transform: "translateY(" + String(-left * 92) + "px)" }}>
              {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
                <span key={n}>{n}</span>
              ))}
            </div>
          </div>
          <em>left</em>
        </div>
        <div className="hero-sub">
          <b id="sorted">{sorted} sorted</b> · {TODAY} today
        </div>
      </section>

      <div className="label section" style={{ left: "30px", top: "196px", width: "480px" }}>
        <span>Inbox · today</span>
      </div>
      <div className="label section" style={{ left: "548px", top: "78px", width: "344px" }}>
        <span>Bundles</span>
        <b>4 active</b>
      </div>
      <div className="label section" style={{ left: "548px", top: "572px", width: "344px" }}>
        <span>Draft ready</span>
        <b>Mara Quinn</b>
      </div>
      <div className="label section" style={{ left: "548px", top: "782px", width: "344px" }}>
        <span>Just sorted</span>
        <b>⌘Z undo</b>
      </div>

      <div className="stage" ref={stage}>
        <svg className="trails" ref={paths} viewBox="0 0 920 920" width="920" height="920">
          {ORDER.map((index) => (
            <path key={INBOX[index].id} d="M0 0" fill="none" stroke="#1f4fd8" strokeWidth="1" strokeDasharray="2 5" strokeLinecap="round" display="none" />
          ))}
        </svg>

        <div className="inbox" role="listbox" aria-label="Inbox">
          {INBOX.map((mail, index) => {
            const phase = phases[index];
            if (phase >= AIRBORNE) return null;
            const state = phase === SELECTED ? "row row-selected" : phase === LEAVING ? "row row-empty" : "row";
            return (
              <div
                key={mail.id}
                role="option"
                aria-selected={phase === SELECTED}
                className={state}
                style={{ transform: "translateY(" + String(slotOf(index, phases) * ROW_H) + "px)" }}
              >
                <MailLine mail={mail} active={phase === SELECTED} />
              </div>
            );
          })}
          {left === 0 ? <div className="label inbox-clear">All sorted</div> : null}
        </div>

        {BUNDLES.map((bundle, i) => (
          <BundleStack key={bundle.name} bundle={bundle} sheets={sheets[i]} count={counts[i]} hot={hot[i]} />
        ))}

        <div className="sorted-list">
          {justSorted.slice(0, 3).map((item, i) => (
            <div key={item.key} className="sorted-row" style={{ transform: "translateY(" + String(i * 32) + "px)" }}>
              <b>{item.from}</b>
              <span className="sorted-subject">{item.subject}</span>
              <span className="tag">{item.bundle}</span>
              <span className="sorted-time">{item.time}</span>
            </div>
          ))}
        </div>

        {ORDER.map((index, turn) => (
          <div
            key={"echo-" + INBOX[index].id}
            className="echo"
            ref={(el) => {
              echoes.current[turn] = el;
            }}
            style={{ display: "none" }}
          />
        ))}
        {ORDER.map((index, turn) => (
          <div
            key={"card-" + INBOX[index].id}
            className="card"
            ref={(el) => {
              cards.current[turn] = el;
            }}
            style={{ display: "none" }}
          >
            <div
              className="card-lift"
              ref={(el) => {
                lifts.current[turn] = el;
              }}
            />
            <MailLine mail={INBOX[index]} active={true} />
          </div>
        ))}
      </div>

      <section className="draft">
        <div className="label">Re: Launch copy</div>
        <p className="draft-text">Looks great. Two small edits on the second paragraph, then it is good to ship before noon.</p>
        <div className="draft-actions">
          <Button className="btn btn-primary">
            Send
            <Kbd keys="⌘↵" />
          </Button>
          <Button className="btn">
            Edit
            <Kbd keys="E" />
          </Button>
          <span className="draft-tone">Warm · brief</span>
        </div>
      </section>

      <footer className="bar">
        <b>Sorting by intent</b>
        <Progress className="progress" value={sorted} max={TODAY} aria-label="Sorting by intent">
          <ProgressTrack className="progress-track">
            <ProgressIndicator className="progress-fill" style={{ width: String((sorted / TODAY) * 100) + "%" }} />
          </ProgressTrack>
        </Progress>
        <span className="bar-count" id="progress">
          {sorted} / {TODAY}
        </span>
        <div className="bar-keys">
          <span>
            <Kbd keys="J" />
            <Kbd keys="K" />
            Move
          </span>
          <span>
            <Kbd keys="B" />
            Bundle
          </span>
          <span>
            <Kbd keys="E" />
            Done
          </span>
          <span>
            <Kbd keys="⌘Z" />
            Undo
          </span>
        </div>
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
