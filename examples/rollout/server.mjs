// Rollout's server: it streams one deploy's log as server-sent events, and drops the stream once so
// a client that reconnects has to resume from its last event id. A small node:http server with no
// dependencies. Run it beside the page: `node server.mjs`.

import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8790);

const EVENTS = [];

function phase(index, name) {
  EVENTS.push({ event: "phase", data: { index, total: 4, name } });
}

function log(level, text) {
  EVENTS.push({ event: "log", data: { level, text } });
}

phase(1, "Install");
log("info", "resolved 214 packages in 1.8s");
log("info", "wrote node_modules in 620ms");
log("warn", "9 packages have newer versions");
log("info", "lockfile is unchanged");
log("ok", "install done in 1.9s");

phase(2, "Build");
log("info", "compiled 38 modules for linux-x64");
log("info", "scriptc: 61,204 statements, 99% static");
log("info", "bundled 12 resources");
log("ok", "build took 2.1s");
log("info", "wrote .native/build/rollout");

phase(3, "Test");
log("ok", "28 tests passed in 0.8s");
log("info", "captured 6 frames for comparison");
log("ok", "no accessibility violations");
log("info", "typecheck clean");
log("info", "lint clean");

phase(4, "Upload");
log("info", "uploaded 14.2 MB in 4 chunks");
log("info", "edge cache purged");
log("ok", "health check passed in 220ms");
log("info", "assigned rollout.example.com");
log("ok", "rollout complete");

EVENTS.push({ event: "done", data: { ok: true, seconds: 2.4 } });

// The stream is dropped once between runs of the server, so every client sees one reconnection.
let dropped = false;

const server = createServer((req, res) => {
  // A request target the URL parser refuses is the client's, not a reason to stop serving.
  let url;
  try {
    url = new URL(req.url, "http://127.0.0.1");
  } catch {
    res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
    res.end("Bad Request\n");
    return;
  }
  if (url.pathname !== "/events") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("Rollout is running. The page streams /events.\n");
    return;
  }
  // A reconnection resumes after the last event the client saw; a first connection starts at 1.
  const last = Number(req.headers["last-event-id"] ?? "0");
  let next = Number.isFinite(last) && last > 0 ? Math.floor(last) : 0;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "connection": "keep-alive",
    // The page is served from wherever it was built, not from this port.
    "access-control-allow-origin": "*",
  });
  res.write("retry: 400\n\n");
  const timer = setInterval(() => {
    if (next >= EVENTS.length) {
      clearInterval(timer);
      return;
    }
    const item = EVENTS[next];
    next++;
    res.write("id: " + next + "\nevent: " + item.event + "\ndata: " + JSON.stringify(item.data) + "\n\n");
    // One deliberate drop, once, just after event 10: the source reconnects and the server resumes
    // from the id it reports. The pause lets the client take in event 10 before the socket closes.
    if (next === 10 && !dropped) {
      dropped = true;
      clearInterval(timer);
      setTimeout(() => res.destroy(), 150);
    }
  }, 60);
  req.on("close", () => clearInterval(timer));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("Rollout server on http://127.0.0.1:" + server.address().port);
});
