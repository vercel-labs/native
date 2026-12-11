# Board

A live collaborative board: three columns of cards that live on a server. The page opens a WebSocket
to `ws://127.0.0.1:8787`; the server holds the cards and broadcasts the whole state to every client
after each change, and the page redraws from it, so a card added in one client appears in another and
"Move" advances a card's column.

Start the server beside the page:

```
node server.mjs
```

It is a small RFC 6455 server over `node:http` with no dependencies. Everything in the page is the
standard web platform: `WebSocket`, DOM events, a form and a list redrawn from the server's state.
