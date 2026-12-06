# Rollout

A deploy log streamed from a server: the page opens an `EventSource` to `http://127.0.0.1:8790/events`
and the server sends the deploy's phases and log lines as server-sent events, each with an id. The
server drops the stream once, mid-build; the source reconnects by itself and the server resumes after
the `Last-Event-ID` the client sends, so every line arrives exactly once and the progress, line and
warning counts are the server's.

Start the server beside the page:

```
node server.mjs
```

It is a small `node:http` server with no dependencies. Everything in the page is the standard web
platform: `EventSource`, `MessageEvent.lastEventId`, DOM nodes and CSS.
