// Mycel, a notes app whose home is a graph around the focused note. A query types itself into the
// search field; the notes it finds brighten, one note is picked, links draw from it across the
// graph, new notes arrive on the outer ring, and the column beside the graph follows along: the
// note being linked, its suggested links, the cluster table and a live link log. The graph is in
// graph.ts; this file is the page around it (React 19, Tailwind 4 and UI SDK controls) and the
// clock that drives both.

import { useEffect, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "@ui-sdk/react/button";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Separator } from "@ui-sdk/react/separator";
import { CHOSEN_AT, CLEAR, CLUSTERS, FORMING_AT, FORMING_SPAN, Graph, HOLD_UNTIL, KEY, LINKS_AT, LINK_SPAN, NOTES_AT, NOTE_GAP, PASS, QUERY } from "./graph";

// --- The clock ----------------------------------------------------------------------------------

// What the page beside the graph shows; each is a count the clock steps.
let report: (typed: number, chosen: boolean, landed: number, forming: number, arrived: number, share: number) => void = (
  typed: number,
  chosen: boolean,
  landed: number,
  forming: number,
  arrived: number,
  share: number,
) => {};

function count(times: number[], lead: number, time: number): number {
  let n = 0;
  for (const at of times) {
    if (time >= at + lead) n++;
  }
  return n;
}

// The time of the first frame the page saw: the pass is counted from it.
let origin = -1;

function start(): void {
  const graph = new Graph(document.getElementById("graph") as Element);
  let last = "";

  function frame(now: number): void {
    requestAnimationFrame(frame);
    let time = now - origin;
    if (time >= PASS) {
      origin += PASS * Math.floor(time / PASS);
      time = now - origin;
    }
    const clearing = time > HOLD_UNTIL ? Math.min(1, (time - HOLD_UNTIL) / CLEAR) : 0;
    graph.update(time, clearing);

    const over = time >= HOLD_UNTIL + CLEAR;
    const typed = over ? 0 : Math.min(QUERY.length, Math.floor(time / KEY));
    const chosen = !over && time >= CHOSEN_AT;
    const landed = over ? 0 : count(LINKS_AT, LINK_SPAN, time);
    const forming = over ? 0 : count(FORMING_AT, 0, time);
    let arrived = 0;
    if (!over) arrived = Math.max(0, Math.min(6, Math.floor((time - NOTES_AT) / NOTE_GAP) + 1));
    const share = over ? 0 : Math.round(Math.max(0, Math.min(1, (time - FORMING_AT[0]) / FORMING_SPAN)) * 55);
    const state = String(typed) + "," + String(chosen) + "," + String(landed) + "," + String(forming) + "," + String(arrived) + "," + String(share);
    if (state !== last) {
      last = state;
      report(typed, chosen, landed, forming, arrived, share);
    }
  }
  requestAnimationFrame(frame);
}

// --- The page -----------------------------------------------------------------------------------

const SUGGESTED = [
  { name: "Tree rings", cluster: "Memory" },
  { name: "Nurse logs", cluster: "Decay" },
  { name: "Hydraulic lift", cluster: "Water" },
];

const EARLIER = [
  { text: "Old growth → Legacy trees", age: "4 s" },
  { text: "Sap flow → Stomata", age: "9 s" },
  { text: "Humus → Stable pools", age: "14 s" },
  { text: "Hyphae → Brown rot", age: "21 s" },
];

const AGES = ["now", "1 s", "2 s"];
const COUNTS = [96, 88, 74, 81, 73];
const RECENT = [9, 14, 5, 6, 4];

// The same small generator the layout would get from a seed: sixteen bar heights per cluster.
function bars(seed: number): number[] {
  let s = seed >>> 0;
  const out: number[] = [];
  for (let i = 0; i < 16; i++) {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out.push(3 + Math.round((((t ^ (t >>> 14)) >>> 0) / 4294967296) * 7));
  }
  return out;
}

function thousands(value: number): string {
  const text = String(value);
  return text.length > 3 ? text.slice(0, text.length - 3) + "," + text.slice(text.length - 3) : text;
}

// A slider drawn by the page. `Slider` and `Progress` from @ui-sdk/react format their values with
// Intl, which the macOS runtime doesn't carry yet; this and the progress bar in Note keep the same
// parts, classes and roles until it does.
function Range(props: { label: string; min: number; max: number; value: number; onChange: (value: number) => void }) {
  const share = ((props.value - props.min) / (props.max - props.min)) * 100;
  function pick(event: ReactPointerEvent<HTMLDivElement>): void {
    const box = event.currentTarget.getBoundingClientRect();
    const at = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
    props.onChange(Math.round(props.min + at * (props.max - props.min)));
  }
  return (
    <div
      className="slider"
      data-slot="slider"
      role="slider"
      tabIndex={0}
      aria-label={props.label}
      aria-valuemin={props.min}
      aria-valuemax={props.max}
      aria-valuenow={props.value}
      onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        pick(event);
      }}
      onPointerMove={(event: ReactPointerEvent<HTMLDivElement>) => {
        if ((event.buttons & 1) === 1) pick(event);
      }}
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === "ArrowRight" || event.key === "ArrowUp") props.onChange(Math.min(props.max, props.value + 1));
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") props.onChange(Math.max(props.min, props.value - 1));
      }}
    >
      <div className="slider-control" data-slot="slider-control">
        <div className="slider-track" data-slot="slider-track">
          <div className="slider-fill" data-slot="slider-indicator" style={{ width: String(share) + "%" }} />
          <div className="slider-thumb" data-slot="slider-thumb" style={{ left: String(share) + "%" }} />
        </div>
      </div>
    </div>
  );
}

function Note(props: { chosen: boolean; landed: number; forming: number; share: number }) {
  if (!props.chosen) {
    return (
      <div className="panel">
        <div className="swap" key="focused">
          <div className="kicker">
            <span>Focused note</span>
            <span>Today</span>
          </div>
          <h2>How forests remember</h2>
          <p>
            A forest keeps its past in rings, seeds and soil, and in the <u>networks</u> that run between its roots.
          </p>
          <div className="props">
            <Separator className="rule" />
            <div>Clusters<b>5</b></div>
            <Separator className="rule" />
            <div>Links<b>41</b></div>
            <Separator className="rule" />
            <div>New links<b>0</b></div>
            <Separator className="rule" />
            <div>Hops<b>3</b></div>
            <Separator className="rule" />
          </div>
          <div className="suggested">
            <div className="kicker">
              <span>Suggested links</span>
              <span>0 of 6</span>
            </div>
            <div className="hint">Search to find links</div>
          </div>
          <div className="buttons">
            <Button className="button primary">Open note</Button>
            <Button className="button">Accept links</Button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="panel">
      <div className="swap" key="linking">
        <div className="kicker">
          <span className="live">
            <i />
            Linking now
          </span>
          <span>2 s ago</span>
        </div>
        <h2>Mother trees feed seedlings</h2>
        <p>
          Old trees route carbon through <u>fungal networks</u> to shaded saplings: a slow <u>memory</u> of where light used to fall.
        </p>
        <div className="props">
          <Separator className="rule" />
          <div>Cluster<b>Networks</b></div>
          <Separator className="rule" />
          <div>Links<b>{String(4 + props.landed)}</b></div>
          <Separator className="rule" />
          <div>New links<b className={props.landed > 0 ? "new" : ""}>{props.landed > 0 ? "+" + String(props.landed) : "0"}</b></div>
          <Separator className="rule" />
          <div>Hops<b>2</b></div>
          <Separator className="rule" />
        </div>
        <div className="suggested">
          <div className="kicker">
            <span>Suggested links</span>
            <span>{String(props.landed)} of 6</span>
          </div>
          {SUGGESTED.slice(0, props.landed).map((row) => (
            <div className="row" key={row.name}>
              <s>+</s>
              {row.name}
              <em>{row.cluster}</em>
            </div>
          ))}
          {props.forming > 0 ? (
            <div className="row pending" key="forming">
              <s>·</s>
              Alarm scents
              <div className="progress" data-slot="progress" role="progressbar" aria-label="Alarm scents" aria-valuemin={0} aria-valuemax={100} aria-valuenow={props.share}>
                <div className="progress-track" data-slot="progress-track">
                  <div className="progress-fill" data-slot="progress-indicator" style={{ width: String(props.share) + "%" }} />
                </div>
              </div>
              <em>Signals</em>
            </div>
          ) : null}
        </div>
        <div className="buttons">
          <Button className="button primary">Open note</Button>
          <Button className="button">Accept links</Button>
        </div>
      </div>
    </div>
  );
}

function ClusterTable() {
  return (
    <div className="side">
      <div className="kicker head">
        <span>Clusters</span>
        <span>Notes</span>
      </div>
      {CLUSTERS.map((cluster, i) => (
        <div key={cluster.name}>
          {i > 0 ? <Separator className="rule" /> : null}
          <div className="cluster">
            <b>{cluster.name}</b>
            <i>
              {bars(4 + i * 97).map((height, j) => (
                <u key={j} className={j >= 16 - Math.ceil(RECENT[i] / 4) ? "new" : ""} style={{ height: height }} />
              ))}
            </i>
            <span>{String(COUNTS[i])}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function LinkLog(props: { landed: number }) {
  const rows: { key: string; text: string; age: string; fresh: boolean }[] = [];
  for (let i = props.landed - 1; i >= 0; i--) {
    rows.push({ key: SUGGESTED[i].name, text: "Mother trees → " + SUGGESTED[i].name, age: AGES[props.landed - 1 - i], fresh: true });
  }
  for (const row of EARLIER) rows.push({ key: row.text, text: row.text, age: row.age, fresh: false });
  return (
    <div className="side">
      <div className="kicker head">
        <span>Link log</span>
        <span>Live</span>
      </div>
      <div className="log">
        {rows.map((row, i) => (
          <div key={row.key} className={row.fresh ? "entry fresh" : "entry"} style={{ transform: "translateY(" + String(i * 21) + "px)" }}>
            <s>+</s>
            {row.text}
            <em>{row.age}</em>
          </div>
        ))}
      </div>
    </div>
  );
}

function App() {
  const [typed, setTyped] = useState(0);
  const [chosen, setChosen] = useState(false);
  const [landed, setLanded] = useState(0);
  const [forming, setForming] = useState(0);
  const [arrived, setArrived] = useState(0);
  const [share, setShare] = useState(0);
  const [view, setView] = useState("graph");
  const [depth, setDepth] = useState(3);

  useEffect(() => {
    report = (nextTyped: number, nextChosen: boolean, nextLanded: number, nextForming: number, nextArrived: number, nextShare: number) => {
      setTyped(nextTyped);
      setChosen(nextChosen);
      setLanded(nextLanded);
      setForming(nextForming);
      setArrived(nextArrived);
      setShare(nextShare);
    };
  }, []);

  const added = landed + forming;
  return (
    <>
      <header className="top">
        <div className="app">
          Mycel<span>Field notes</span>
        </div>
        <div className="search" role="search">
          <svg width="13" height="13" viewBox="0 0 13 13" fill="none" stroke="#6b6c73" strokeWidth="1.3">
            <circle cx="5.5" cy="5.5" r="4" />
            <path d="M8.6 8.6 12 12" />
          </svg>
          <div className="query">
            <b id="query">{QUERY.slice(0, typed)}</b>
            <span className="caret" />
          </div>
          <span className="added" id="added" style={{ opacity: added > 0 ? 1 : 0 }}>
            +{String(added)} links
          </span>
          <span className="kbd">⌘K</span>
        </div>
        <SegmentedControl aria-label="View" className="views" value={view} onValueChange={(value: string | null) => { if (value !== null) setView(value); }}>
          <SegmentedControlIndicator className="views-on" />
          <SegmentedControlItem className="view" value="list">List</SegmentedControlItem>
          <SegmentedControlItem className="view" value="graph">Graph</SegmentedControlItem>
          <SegmentedControlItem className="view" value="timeline">Timeline</SegmentedControlItem>
        </SegmentedControl>
      </header>

      <svg id="graph" width="920" height="831" />

      <aside className="column">
        <Note chosen={chosen} landed={landed} forming={forming} share={share} />
        <ClusterTable />
        <LinkLog landed={landed} />
      </aside>

      <footer className="status">
        <span>
          <b id="notes">{String(406 + arrived)}</b>notes<span className="plus">+{String(32 + arrived)}</span>
        </span>
        <span>
          <b id="links">{thousands(1200 + added)}</b>links<span className="plus" style={{ opacity: added > 0 ? 1 : 0 }}>+{String(added)}</span>
        </span>
        <span>
          <b>5</b>clusters
        </span>
        <div className="depth">
          Depth
          <Range label="Depth" min={1} max={4} value={depth} onChange={(value: number) => setDepth(value)} />
          <b>{String(depth)} {depth === 1 ? "hop" : "hops"}</b>
        </div>
        <div className="legend">
          <span>
            <svg width="18" height="8">
              <path d="M0 4H18" stroke="#b9f04a" strokeWidth="1.2" strokeDasharray="3 2.5" />
            </svg>
            Forming
          </span>
          <span>
            <svg width="18" height="8">
              <path d="M0 4H18" stroke="#b9f04a" strokeWidth="1.2" />
            </svg>
            New link
          </span>
          <span>
            <svg width="18" height="8">
              <path d="M0 4H18" stroke="#55565c" strokeWidth="1" />
            </svg>
            Existing
          </span>
        </div>
      </footer>
    </>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(<App />);

// The graph is built once the page's <svg> is in the document.
function whenReady(now: number): void {
  if (origin < 0) origin = now;
  if (document.getElementById("graph") === null) {
    requestAnimationFrame(whenReady);
    return;
  }
  start();
}
requestAnimationFrame(whenReady);
