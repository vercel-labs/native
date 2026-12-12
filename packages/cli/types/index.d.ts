// The editor's types for a Native SDK app: the browser's DOM library (from TypeScript's own
// `lib.dom.d.ts`) plus Node's module declarations, without the Node globals that would take a
// page's web APIs away from it.
//
// `"types": ["node"]` loads `@types/node/index.d.ts`, which includes `timers.d.ts` and the
// `web-globals/` declarations. `timers.d.ts` adds `setTimeout`/`setInterval` overloads typed
// `NodeJS.Timeout` to the global scope, so `const id: number = setTimeout(…)` stops compiling even
// though the runtime returns a number as a browser does; the web-globals files redeclare `fetch`,
// `Response` and friends the runtime already provides. This file names the individual module
// declarations instead, so `node:*` imports type-check and the page keeps the browser library's
// globals.
//
// The reference paths reach `@types/node`, a dependency of this package, wherever the package
// manager put it: hoisted beside the app (`node_modules/@types/node`) or installed beneath this
// package (`@native-sdk/cli/node_modules/@types/node`). Each file is named from both places; the
// one that isn't there is skipped with the rest of the library check (the preset sets
// `skipLibCheck`). Every `@types/*` package that ships Node references does the same.
//
// http, http2, https and worker_threads are left out: their declarations import `undici-types`,
// and undici-types' files begin with `/// <reference types="node" />`, which loads the whole of
// `@types/node/index.d.ts` back in (timers included) for any program that mentions them. A page's
// HTTP is `fetch()` and its WebSocket is the runtime's own, so the runtime's Node surface does not
// include those modules. `timers/promises` is here; `timers` itself is declared below, with the
// browser's number-returning timers.

/// <reference path="./web-apis.d.ts" />

/// <reference path="../../../@types/node/compatibility/index.d.ts" />
/// <reference path="../node_modules/@types/node/compatibility/index.d.ts" />
/// <reference path="../../../@types/node/globals.typedarray.d.ts" />
/// <reference path="../node_modules/@types/node/globals.typedarray.d.ts" />
/// <reference path="../../../@types/node/buffer.buffer.d.ts" />
/// <reference path="../node_modules/@types/node/buffer.buffer.d.ts" />
/// <reference path="../../../@types/node/globals.d.ts" />
/// <reference path="../node_modules/@types/node/globals.d.ts" />

/// <reference path="../../../@types/node/assert.d.ts" />
/// <reference path="../node_modules/@types/node/assert.d.ts" />
/// <reference path="../../../@types/node/assert/strict.d.ts" />
/// <reference path="../node_modules/@types/node/assert/strict.d.ts" />
/// <reference path="../../../@types/node/async_hooks.d.ts" />
/// <reference path="../node_modules/@types/node/async_hooks.d.ts" />
/// <reference path="../../../@types/node/buffer.d.ts" />
/// <reference path="../node_modules/@types/node/buffer.d.ts" />
/// <reference path="../../../@types/node/child_process.d.ts" />
/// <reference path="../node_modules/@types/node/child_process.d.ts" />
/// <reference path="../../../@types/node/cluster.d.ts" />
/// <reference path="../node_modules/@types/node/cluster.d.ts" />
/// <reference path="../../../@types/node/console.d.ts" />
/// <reference path="../node_modules/@types/node/console.d.ts" />
/// <reference path="../../../@types/node/constants.d.ts" />
/// <reference path="../node_modules/@types/node/constants.d.ts" />
/// <reference path="../../../@types/node/crypto.d.ts" />
/// <reference path="../node_modules/@types/node/crypto.d.ts" />
/// <reference path="../../../@types/node/dgram.d.ts" />
/// <reference path="../node_modules/@types/node/dgram.d.ts" />
/// <reference path="../../../@types/node/diagnostics_channel.d.ts" />
/// <reference path="../node_modules/@types/node/diagnostics_channel.d.ts" />
/// <reference path="../../../@types/node/dns.d.ts" />
/// <reference path="../node_modules/@types/node/dns.d.ts" />
/// <reference path="../../../@types/node/dns/promises.d.ts" />
/// <reference path="../node_modules/@types/node/dns/promises.d.ts" />
/// <reference path="../../../@types/node/domain.d.ts" />
/// <reference path="../node_modules/@types/node/domain.d.ts" />
/// <reference path="../../../@types/node/events.d.ts" />
/// <reference path="../node_modules/@types/node/events.d.ts" />
/// <reference path="../../../@types/node/fs.d.ts" />
/// <reference path="../node_modules/@types/node/fs.d.ts" />
/// <reference path="../../../@types/node/fs/promises.d.ts" />
/// <reference path="../node_modules/@types/node/fs/promises.d.ts" />
/// <reference path="../../../@types/node/inspector.d.ts" />
/// <reference path="../node_modules/@types/node/inspector.d.ts" />
/// <reference path="../../../@types/node/inspector.generated.d.ts" />
/// <reference path="../node_modules/@types/node/inspector.generated.d.ts" />
/// <reference path="../../../@types/node/module.d.ts" />
/// <reference path="../node_modules/@types/node/module.d.ts" />
/// <reference path="../../../@types/node/net.d.ts" />
/// <reference path="../node_modules/@types/node/net.d.ts" />
/// <reference path="../../../@types/node/os.d.ts" />
/// <reference path="../node_modules/@types/node/os.d.ts" />
/// <reference path="../../../@types/node/path.d.ts" />
/// <reference path="../node_modules/@types/node/path.d.ts" />
/// <reference path="../../../@types/node/perf_hooks.d.ts" />
/// <reference path="../node_modules/@types/node/perf_hooks.d.ts" />
/// <reference path="../../../@types/node/process.d.ts" />
/// <reference path="../node_modules/@types/node/process.d.ts" />
/// <reference path="../../../@types/node/punycode.d.ts" />
/// <reference path="../node_modules/@types/node/punycode.d.ts" />
/// <reference path="../../../@types/node/querystring.d.ts" />
/// <reference path="../node_modules/@types/node/querystring.d.ts" />
/// <reference path="../../../@types/node/readline.d.ts" />
/// <reference path="../node_modules/@types/node/readline.d.ts" />
/// <reference path="../../../@types/node/readline/promises.d.ts" />
/// <reference path="../node_modules/@types/node/readline/promises.d.ts" />
/// <reference path="../../../@types/node/repl.d.ts" />
/// <reference path="../node_modules/@types/node/repl.d.ts" />
/// <reference path="../../../@types/node/sea.d.ts" />
/// <reference path="../node_modules/@types/node/sea.d.ts" />
/// <reference path="../../../@types/node/sqlite.d.ts" />
/// <reference path="../node_modules/@types/node/sqlite.d.ts" />
/// <reference path="../../../@types/node/stream.d.ts" />
/// <reference path="../node_modules/@types/node/stream.d.ts" />
/// <reference path="../../../@types/node/stream/consumers.d.ts" />
/// <reference path="../node_modules/@types/node/stream/consumers.d.ts" />
/// <reference path="../../../@types/node/stream/promises.d.ts" />
/// <reference path="../node_modules/@types/node/stream/promises.d.ts" />
/// <reference path="../../../@types/node/stream/web.d.ts" />
/// <reference path="../node_modules/@types/node/stream/web.d.ts" />
/// <reference path="../../../@types/node/string_decoder.d.ts" />
/// <reference path="../node_modules/@types/node/string_decoder.d.ts" />
/// <reference path="../../../@types/node/test.d.ts" />
/// <reference path="../node_modules/@types/node/test.d.ts" />
/// <reference path="../../../@types/node/timers/promises.d.ts" />
/// <reference path="../node_modules/@types/node/timers/promises.d.ts" />
/// <reference path="../../../@types/node/tls.d.ts" />
/// <reference path="../node_modules/@types/node/tls.d.ts" />
/// <reference path="../../../@types/node/trace_events.d.ts" />
/// <reference path="../node_modules/@types/node/trace_events.d.ts" />
/// <reference path="../../../@types/node/tty.d.ts" />
/// <reference path="../node_modules/@types/node/tty.d.ts" />
/// <reference path="../../../@types/node/url.d.ts" />
/// <reference path="../node_modules/@types/node/url.d.ts" />
/// <reference path="../../../@types/node/util.d.ts" />
/// <reference path="../node_modules/@types/node/util.d.ts" />
/// <reference path="../../../@types/node/v8.d.ts" />
/// <reference path="../node_modules/@types/node/v8.d.ts" />
/// <reference path="../../../@types/node/vm.d.ts" />
/// <reference path="../node_modules/@types/node/vm.d.ts" />
/// <reference path="../../../@types/node/wasi.d.ts" />
/// <reference path="../node_modules/@types/node/wasi.d.ts" />
/// <reference path="../../../@types/node/zlib.d.ts" />
/// <reference path="../node_modules/@types/node/zlib.d.ts" />

// Native SDK's timers return numbers, as a browser's do: `runtime/window.ts` returns the frame
// loop's id, a number, from setTimeout/setInterval. Node's module declares the same functions and
// adds its Timeout-returning overloads to the global scope; naming the module here, without
// loading timers.d.ts, keeps the browser library's `setTimeout(): number` true. Everything else
// about the module is Node's own shape.
declare module "timers" {
  export interface TimerOptions {
    ref?: boolean | undefined;
    signal?: AbortSignal | undefined;
  }
  export function setTimeout(callback: (...args: any[]) => void, ms?: number, ...args: any[]): number;
  export function setInterval(callback: (...args: any[]) => void, ms?: number, ...args: any[]): number;
  export function setImmediate(callback: (...args: any[]) => void, ...args: any[]): number;
  export function clearTimeout(timeout?: number): void;
  export function clearInterval(interval?: number): void;
  export function clearImmediate(immediate?: number): void;
  export const promises: typeof import("timers/promises");
}

declare module "node:timers" {
  export * from "timers";
}
