// Rollout, a deploy log streamed from a server. The page opens an EventSource to the server, which
// sends the deploy's phases and lines as server-sent events, then drops the stream once; the source
// reconnects by itself and the server resumes after the last event id it saw. Start the server
// beside the page with `node server.mjs`; without one the page says it is reconnecting.

const ENDPOINT = "http://127.0.0.1:8790/events";

const status = document.getElementById("status") as HTMLElement;
const progressOut = document.getElementById("progress") as HTMLElement;
const linesOut = document.getElementById("lines") as HTMLElement;
const warningsOut = document.getElementById("warnings") as HTMLElement;
const eventOut = document.getElementById("event") as HTMLElement;
const bar = document.getElementById("bar") as HTMLElement;
const log = document.getElementById("log") as HTMLElement;

interface Phase {
  index: number;
  total: number;
  name: string;
}

interface Line {
  level: string;
  text: string;
}

interface Done {
  ok: boolean;
  seconds: number;
}

let lines = 0;
let warnings = 0;
let interrupted = false;

function add(text: string, kind: string): void {
  const row = document.createElement("li");
  row.className = "row " + kind;
  row.textContent = text;
  log.appendChild(row);
  log.scrollTop = log.scrollHeight;
}

const source = new EventSource(ENDPOINT);

source.addEventListener("open", () => {
  status.textContent = "Live";
  status.className = "chip live";
});

source.addEventListener("error", () => {
  status.textContent = "Reconnecting…";
  status.className = "chip warn";
  // The server drops the stream once, mid-build; the row says so the way a browser's page would.
  if (lines > 0 && !interrupted) {
    interrupted = true;
    add("stream interrupted at event " + eventOut.textContent.slice(6) + " — reconnecting", "note");
  }
});

source.addEventListener("phase", (event: Event) => {
  if (!(event instanceof MessageEvent)) return;
  const phase = JSON.parse(String(event.data)) as Phase;
  eventOut.textContent = "event " + event.lastEventId;
  progressOut.textContent = phase.index + " / " + phase.total + " steps";
  bar.style.width = Math.round((phase.index * 100) / phase.total) + "%";
  add("> " + phase.name, "phase");
});

source.addEventListener("log", (event: Event) => {
  if (!(event instanceof MessageEvent)) return;
  const line = JSON.parse(String(event.data)) as Line;
  eventOut.textContent = "event " + event.lastEventId;
  lines++;
  if (line.level === "warn") warnings++;
  linesOut.textContent = lines === 1 ? "1 line" : lines + " lines";
  warningsOut.textContent = warnings === 1 ? "1 warning" : warnings + " warnings";
  add(line.text, line.level);
});

source.addEventListener("done", (event: Event) => {
  if (!(event instanceof MessageEvent)) return;
  const done = JSON.parse(String(event.data)) as Done;
  eventOut.textContent = "event " + event.lastEventId;
  status.textContent = done.ok ? "Deployed" : "Failed";
  status.className = done.ok ? "chip ok" : "chip fail";
  add("Deploy finished in " + done.seconds + "s", "done");
});
