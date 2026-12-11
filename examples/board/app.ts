// Board, a live collaborative board: every card is the server's, and each change is broadcast back
// to every client over a WebSocket. Start the server beside the page with `node server.mjs`; without
// one the page says it is offline and keeps trying. Everything is the standard web platform:
// WebSocket, DOM events, a form and a list redrawn from the server's state.

const status = document.getElementById("status") as HTMLElement;
const cardsOut = document.getElementById("cards") as HTMLElement;
const columnsOut = document.getElementById("columns") as HTMLElement;
const text = document.getElementById("text") as HTMLInputElement;
const composer = document.getElementById("composer") as HTMLFormElement;
const lists: HTMLElement[] = [
  document.getElementById("todo") as HTMLElement,
  document.getElementById("doing") as HTMLElement,
  document.getElementById("done") as HTMLElement,
];

interface Card {
  id: number;
  text: string;
  column: number;
}

// A page this server serves carries this run's token in its markup; the app's own window has
// no token and connects to the fixed loopback port instead.
const servedToken = document.querySelector('meta[name="board-token"]')?.getAttribute("content") ?? null;
const ADDRESS = location.protocol === "http:" || location.protocol === "https:"
  ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/"
    + (servedToken === null ? "" : "?token=" + encodeURIComponent(servedToken))
  : "ws://127.0.0.1:8787";

let socket: WebSocket | null = null;
let cards: Card[] = [];
let peers = 0;
let retry: ReturnType<typeof setTimeout> | null = null;

function draw(): void {
  for (let i = 0; i < lists.length; i++) {
    const list = lists[i];
    while (list.firstChild !== null) list.removeChild(list.firstChild);
  }
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const item = document.createElement("li");
    item.className = "card";
    const label = document.createElement("span");
    label.textContent = card.text;
    item.appendChild(label);
    const move = document.createElement("button");
    move.type = "button";
    move.textContent = card.column < 2 ? "Move" : "Restart";
    move.addEventListener("click", () => send({ type: "move", id: card.id }));
    item.appendChild(move);
    const column = Math.min(lists.length - 1, Math.max(0, card.column));
    lists[column].appendChild(item);
  }
  cardsOut.textContent = cards.length + (cards.length === 1 ? " card" : " cards");
  columnsOut.textContent = lists[0].children.length + " / " + lists[1].children.length + " / " + lists[2].children.length;
}

/** Sends a message to the board; false when there is no connection, so the caller keeps what the
 *  user gave it instead of dropping a draft the server never saw. */
function send(message: { type: string; text?: string; id?: number }): boolean {
  if (socket === null || socket.readyState !== 1) {
    status.textContent = "Offline";
    return false;
  }
  socket.send(JSON.stringify(message));
  return true;
}

function connect(): void {
  if (retry !== null) {
    clearTimeout(retry);
    retry = null;
  }
  const ws = new WebSocket(ADDRESS);
  socket = ws;
  status.textContent = "Connecting…";
  ws.addEventListener("open", () => {
    status.textContent = "Live";
  });
  ws.addEventListener("message", (event: MessageEvent) => {
    const data = JSON.parse(String(event.data)) as { type: string; cards: Card[]; peers: number };
    if (data.type !== "state") return;
    cards = data.cards;
    peers = data.peers;
    status.textContent = "Live · " + peers + (peers === 1 ? " client" : " clients");
    draw();
  });
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = null;
    status.textContent = "Offline";
    retry = setTimeout(connect, 2000);
  });
}

composer.addEventListener("submit", (event: Event) => {
  event.preventDefault();
  const value = text.value.trim();
  if (value === "") return;
  // A card the board never received is still the user's draft: leave it in the field so it can be
  // sent when the connection is back.
  if (send({ type: "add", text: value })) text.value = "";
});

draw();
connect();
