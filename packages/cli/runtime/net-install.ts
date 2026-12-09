// The network's side of the cookie jar: a request the runtime's fetch makes carries the cookies
// its URL matches and stores what the server sets, hops of a redirect included, and the page never
// sees a Set-Cookie header.
//
// The runtime's fetch asks the bridge for its network requests; this module installs a fetch that
// does the cookie work and follows redirects one hop at a time, and replaces the WebSocket
// class's handshake with one that carries the jar's cookies. It is linked only into an app that
// uses fetch, XMLHttpRequest, EventSource or WebSocket (the build's compiler adds the import to
// the app files that name one), so an app that makes no request carries none of it. The storage it
// opens is the bundle identifier's directory.

import { Headers } from "./fetch.ts";
import { Document } from "./dom.ts";
import { navigator } from "./window.ts";
import { WebSocket } from "./websocket.ts";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { installNetworkBridge, takeCredentials } from "./network-bridge.ts";
import { URL } from "./url.ts";
import { cookieHeader, storeSetCookies } from "./cookies.ts";
import "./storage-install.ts";

/** The most redirects a request follows, as the Fetch standard's limit. */
const MAX_REDIRECTS = 20;

/** What a response the client returned looks like to the runtime's `Response`, with the
 *  Set-Cookie headers it carried left out: the jar has already stored them. */
class ClientResponse {
  private readonly source: any;
  private readonly seen: Headers;
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly redirected: boolean;

  constructor(source: any, headers: Headers, redirected: boolean) {
    this.source = source;
    this.seen = headers;
    this.status = source.status;
    this.statusText = source.statusText === undefined ? "" : source.statusText;
    this.url = source.url === undefined ? "" : source.url;
    this.redirected = redirected;
  }

  get headers(): Headers { return this.seen; }

  get body(): any { return this.source.body; }

  get bodyUsed(): boolean { return this.source.bodyUsed === true; }

  arrayBuffer(): Promise<ArrayBuffer> { return this.source.arrayBuffer(); }

  clone(): ClientResponse { return new ClientResponse(this.source.clone(), this.seen, this.redirected); }
}

/** The headers a client response carried, without Set-Cookie and Set-Cookie2: a page's Headers
 *  never shows them, as Chrome's never do. */
function visibleHeaders(native: any): Headers {
  const out = new Headers();
  const source = native === null || native === undefined ? null : native.headers;
  if (source === null || source === undefined) return out;
  if (typeof source.forEach === "function") {
    source.forEach((value: any, name: any) => {
      const key = String(name).toLowerCase();
      if (key !== "set-cookie" && key !== "set-cookie2") out.append(String(name), String(value));
    });
  }
  return out;
}

/** The Set-Cookie headers a client response carried. */
function setCookiesOf(native: any): string[] {
  const headers = native === null || native === undefined ? null : native.headers;
  if (headers === null || headers === undefined || typeof headers.getSetCookie !== "function") return [];
  const list: unknown = headers.getSetCookie();
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) out.push(String(list[i]));
  return out;
}

/** A request's headers as [name, value] pairs, from the array the runtime's fetch sends, another
 *  Headers, or a plain object. */
function headerPairs(init: any): string[][] {
  const pairs: string[][] = [];
  const source = init === undefined || init === null ? undefined : init.headers;
  if (source === undefined || source === null) return pairs;
  if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) pairs.push([String(source[i][0]), String(source[i][1])]);
  } else if (typeof source.forEach === "function") {
    source.forEach((value: any, name: any) => { pairs.push([String(name), String(value)]); });
  } else if (typeof source === "object") {
    const keys = Object.keys(source);
    for (let i = 0; i < keys.length; i++) pairs.push([keys[i], String(source[keys[i]])]);
  }
  return pairs;
}

/** The site (scheme and host, not port) a URL names: what a redirect's cross-site test compares,
 *  as SameSite's does. */
function siteOf(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)/i.exec(url.trim());
  if (m === null) return url;
  let host = m[2];
  const at = host.lastIndexOf("@");
  if (at >= 0) host = host.slice(at + 1);
  if (host.startsWith("[")) {
    const close = host.indexOf("]");
    if (close >= 0) host = host.slice(0, close + 1);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon >= 0) host = host.slice(0, colon);
  }
  return m[1].toLowerCase() + "//" + host.toLowerCase();
}

/** The URL a redirect response points at, resolved against the URL that got it; null when the
 *  response isn't a redirect the Fetch standard follows. */
function redirectTarget(native: any, url: string): string | null {
  const status = native.status;
  if (status !== 301 && status !== 302 && status !== 303 && status !== 307 && status !== 308) return null;
  const headers = native.headers;
  if (headers === null || headers === undefined) return null;
  const location = headers.get("location");
  if (location === null || location === undefined || String(location).trim() === "") return null;
  try {
    return new URL(String(location), url).href;
  } catch (e) {
    return null;
  }
}

/** A request's headers without the ones that describe a body, for a redirect that drops it. */
function withoutBodyHeaders(pairs: string[][]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < pairs.length; i++) {
    const name = String(pairs[i][0]).toLowerCase();
    if (name === "content-type" || name === "content-length" || name === "content-encoding"
      || name === "content-language" || name === "content-location") continue;
    out.push(pairs[i]);
  }
  return out;
}

/** A request's headers without the credentials a cross-origin redirect must not forward. */
function withoutAuthHeaders(pairs: string[][]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < pairs.length; i++) {
    const name = String(pairs[i][0]).toLowerCase();
    if (name === "authorization" || name === "proxy-authorization") continue;
    out.push(pairs[i]);
  }
  return out;
}

/** The host's own fetch, saved before this module replaces it. */
const nativeFetch: any = (globalThis as any).fetch;

/** A fetch over the network with the jar's cookies, its redirects followed here so every hop
 *  carries and stores what it should. `init` is the runtime fetch's own: method, headers, body,
 *  signal, redirect and credentials. */
async function cookieFetch(url: string, init: any): Promise<any> {
  const credentials = takeCredentials();
  const mode = init === undefined || init.redirect === undefined ? "follow" : String(init.redirect);
  let method = init === undefined || init.method === undefined ? "GET" : String(init.method);
  let body = init === undefined ? undefined : init.body;
  let pairs = headerPairs(init);
  const signal = init === undefined ? undefined : init.signal;

  let current = url;
  let site = siteOf(current);
  let crossSite = false;
  let followed = false;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // A script-supplied Cookie header is a forbidden request header and is left out, as a browser
    // leaves it out; the jar's own goes on.
    const outgoing: string[][] = [];
    for (let i = 0; i < pairs.length; i++) {
      const name = String(pairs[i][0]).toLowerCase();
      if (name === "cookie" || name === "cookie2") continue;
      outgoing.push(pairs[i]);
    }
    const cookie = cookieHeader(current, credentials, crossSite, method);
    if (cookie !== "") outgoing.push(["cookie", cookie]);

    const native = await nativeFetch(current, {
      method: method,
      headers: outgoing,
      redirect: "manual",
      signal: signal,
      body: body,
    });

    // A response's Set-Cookie headers are stored even on a redirect: the app's session must be
    // there for the request the redirect makes next.
    if (credentials !== "omit") storeSetCookies(current, setCookiesOf(native));

    const next = redirectTarget(native, current);
    if (next === null) return new ClientResponse(native, visibleHeaders(native), followed);

    if (mode === "error") throw new TypeError("Failed to fetch");
    if (mode === "manual") return new ClientResponse(native, visibleHeaders(native), false);
    if (hop === MAX_REDIRECTS) break;

    followed = true;
    const nextSite = siteOf(next);
    if (nextSite !== site) crossSite = true;
    // 301/302 turn a POST into a GET; 303 turns anything but HEAD into a GET. 307/308 keep the
    // method and body.
    const status = native.status;
    if (status === 303 ? method !== "GET" && method !== "HEAD" : (status === 301 || status === 302) && method === "POST") {
      method = "GET";
      body = undefined;
      pairs = withoutBodyHeaders(pairs);
    }
    if (nextSite !== site) pairs = withoutAuthHeaders(pairs);
    site = nextSite;
    current = next;
  }
  throw new TypeError("Failed to fetch");
}

/** A byte array as base64: the WebSocket handshake's key is 16 random bytes. */
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * The WebSocket handshake with the jar's cookies. The runtime's own connect() has no way to take
 * a header, and a hook inside it would compile into every app; instead the installer replaces the
 * method on the class's prototype, in the apps that loaded it only. It is the runtime's handshake
 * with two additions: the Cookie header, and the 101's Set-Cookie stored in the jar.
 */
function connectWithJar(this: any): void {
  const ep = this.endpoint;
  if (ep === null) return;
  this.key = base64(new Uint8Array(randomBytes(16)));
  const headers: { [name: string]: string } = {
    "Connection": "Upgrade",
    "Upgrade": "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": this.key,
  };
  if (this.protocols.length > 0) headers["Sec-WebSocket-Protocol"] = this.protocols.join(", ");
  const cookie = cookieHeader(ep.url, "same-origin", false, "GET");
  if (cookie !== "") headers["Cookie"] = cookie;
  const options = { host: ep.host, port: ep.port, path: ep.path, headers };
  let req: ClientRequest;
  try {
    req = ep.secure ? httpsRequest(options) : httpRequest(options);
  } catch (e) {
    this.fail("", 1006);
    return;
  }
  req.on("upgrade", (res: any, socket: any, head: any) => {
    const raw = res === null || res === undefined || res.headers === undefined ? undefined : res.headers["set-cookie"];
    const list: string[] = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) list.push(String(raw[i]));
    } else if (typeof raw === "string") {
      list.push(raw);
    }
    if (list.length > 0) storeSetCookies(ep.url, list);
    this.upgraded(res, socket, head);
  });
  req.on("response", (res: any) => {
    void res;
    this.fail("", 1006);
  });
  req.on("error", (e: any) => {
    void e;
    if (!this.done) this.fail("", 1006);
  });
  req.end();
}

Object.defineProperty(WebSocket.prototype, "connect", {
  configurable: true,
  writable: true,
  value: connectWithJar,
});

// A page with a jar has no HTTP document origin, as a file: page in Chrome: document.cookie is
// empty and ignores writes (the jar keeps what the network sets), and navigator.cookieEnabled
// reports that the app stores cookies. The runtime's own classes are untouched, so an app without
// a jar keeps their default behaviour and their code is the same as before.
Object.defineProperty(Document.prototype, "cookie", {
  configurable: true,
  get: function (): string { return ""; },
  set: function (value: string): void { void value; },
});
Object.defineProperty(navigator, "cookieEnabled", { configurable: true, value: true });

/** What the runtime asks the jar for: the fetch wrapper, and the operations the WebSocket
 *  handshake needs. Installed where the runtime's own modules read them. */
installNetworkBridge({
  fetch: cookieFetch,
  cookieHeader: cookieHeader,
  storeSetCookies: storeSetCookies,
});
