// Every network API the runtime can provide, for a program that could reach one in a way the
// build's name scan can't see: a computed property access on window/globalThis, an `in` feature
// test, or generated code. Linking them all keeps such a program behaving as it would in Chrome,
// where the APIs are always present; the scan is in compiler/build.ts.

import "./net-install.ts";
import "./fetch.ts";
import "./xhr.ts";
import "./eventsource.ts";
import "./websocket.ts";
import "./indexeddb.ts";
