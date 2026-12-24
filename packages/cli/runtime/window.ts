// The window globals: the viewport size, animation frames, timers, media queries, and
// window-level events. Kept apart from the DOM so the event loop, layout and the style engine
// can share them; the DOM reaches the window object through document.defaultView.

import type { Element, EventListener, EventListenerOrEventListenerObject, ListenerOptions, OnErrorEventHandler, ScrollToOptions, Selection, WindowEventMap } from "./dom.ts";
import { BeforeUnloadEvent, Event, EventTarget, MediaQueryListEvent, MutationObserver, ResizeObserver, callEventListener, currentEvent, customElements, dispatch, document, dirty, getComputedStyle, hasTransientActivation, hasEverActivated, consumeUserActivation, setCurrentEvent, setDefaultView, setWindowEventHost, trusted } from "./dom.ts";
import { CSS } from "./cssom.ts";
import { rasterScale } from "./device.ts";
import { URL } from "./url.ts";
import * as domIface from "./dom.ts";
import * as highlightIface from "./highlights.ts";
import * as intersectIface from "./intersection.ts";
import { canvasFeatures, webglFeatures } from "./features.ts";
import type * as fetchTypes from "./fetch.ts";
import type * as xhrTypes from "./xhr.ts";
import type * as eventSourceTypes from "./eventsource.ts";
import type * as webSocketTypes from "./websocket.ts";
import type * as idbTypes from "./indexeddb.ts";
import { networkValue } from "./net-registry.ts";
import * as mediaElementIface from "./media-element.ts";
import { IntersectionObserver } from "./intersection.ts";
import { localStorage, sessionStorage } from "./storage.ts";
import { ServiceWorkerContainer } from "./updates.ts";
import { invalidatePaint, invalidateStyle, layoutEpoch, markFullPaint } from "./invalidation.ts";
import { viewport } from "./viewport.ts";
import { hostOpenExternal, hostQuit, hostPostMessage, hostWindowBlur, hostWindowClose, hostWindowFocus, hostWindowFrame, hostWindowId, hostWindowOpen, hostWindowResizable, hostWindowSetFrame, hostWindowSetResizable, hostWindowSetSizeLimits, hostWindowSizeLimit } from "./host.ts";
import { mediaMatches, refreshSystemSettings, serializeMediaQueryList } from "./media.ts";
import { setTargetText } from "./target-text.ts";
import { Clipboard } from "./clipboard.ts";
import { ErrorEvent } from "./events.ts";
import { setFollowLinkHook } from "./link-hook.ts";
import { setReportExceptionHook } from "./exception-hook.ts";
import { WindowControlsOverlay, WindowControlsOverlayGeometryChangeEvent, windowControlsOverlay } from "./window-controls.ts";

// The audio element's engine registers here as the window loads, before any page markup is built.
mediaElementIface.installMediaElement();

export class MediaQueryList {
  get [Symbol.toStringTag](): string { return "MediaQueryList"; }
  readonly media: string;
  matches: boolean;
  private listeners: EventListener[] = [];

  constructor(media: string) {
    // The list reads back normalized, as a browser serializes it: an invalid query is "not all".
    this.media = serializeMediaQueryList(media);
    this.matches = mediaMatches(media);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (type === "change" && listener !== null) {
      if (typeof listener === "function") this.listeners.push(listener);
      else this.listeners.push((event: Event) => listener.handleEvent(event));
    }
  }
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null): void {
    if (type !== "change" || listener === null) return;
    const i = this.listeners.indexOf(listener as EventListener);
    if (i >= 0) this.listeners.splice(i, 1);
  }
  /** The legacy aliases older libraries use. */
  addListener(listener: EventListener): void {
    this.addEventListener("change", listener);
  }
  removeListener(listener: EventListener): void {
    this.removeEventListener("change", listener);
  }

  /** Re-evaluates after the viewport changed, firing change when the result differs. */
  update(): void {
    const now = mediaMatches(this.media);
    if (now === this.matches) return;
    this.matches = now;
    if (this.listeners.length === 0) return;
    const event = trusted(new MediaQueryListEvent("change", { matches: now, media: this.media }));
    event.target = document.body;
    // Through .call, as the DOM's own dispatch does: a listener typed for the narrower
    // MediaQueryListEvent is called with the event as it is, not converted.
    for (const fn of this.listeners.slice()) fn.call(this, event);
  }
}

// ---------------------------------------------------------------------------
// Animation frames

type FrameCallback = (time: number) => void;

const frameIds: number[] = [];
const frameCallbacks: FrameCallback[] = [];
let nextFrameId = 1;
/** The ids of the batch running now, and the ones of them cancelled since it began: a callback
 *  cancelled before its turn in the frame does not run (HTML: "run the animation frame
 *  callbacks" skips a handle that is no longer in the map). */
let runningIds: number[] = [];
const cancelledRunning = new Set<number>();

export function requestAnimationFrame(callback: FrameCallback): number {
  const id = nextFrameId++;
  frameIds.push(id);
  frameCallbacks.push(callback);
  return id;
}

export function cancelAnimationFrame(id: number): void {
  const i = frameIds.indexOf(id);
  if (i >= 0) {
    frameIds.splice(i, 1);
    frameCallbacks.splice(i, 1);
    return;
  }
  // One of this frame's callbacks that has not run yet: an effect cleanup that runs inside an
  // earlier callback of the same frame cancels the loop it started, as in a browser.
  if (runningIds.indexOf(id) >= 0) cancelledRunning.add(id);
}

/** Runs the callbacks due this frame with the frame's timestamp, in ms. */
export function runFrameCallbacks(time: number): void {
  if (frameCallbacks.length === 0) return;
  const ids = frameIds.slice();
  const due = frameCallbacks.slice();
  frameIds.length = 0;
  frameCallbacks.length = 0;
  runningIds = ids;
  cancelledRunning.clear();
  try {
    // A callback that asks for another frame goes into the next batch, not this one.
    for (let i = 0; i < due.length; i++) {
      if (cancelledRunning.has(ids[i])) continue;
      // Its id is spent once it runs: cancelling it from inside itself, or after, does nothing.
      cancelledRunning.add(ids[i]);
      due[i](time);
    }
  } finally {
    runningIds = [];
    cancelledRunning.clear();
  }
  // What a callback changed is what invalidated the frame: a DOM write, a canvas draw and a
  // style change of their own ask for the paint they need. A callback that only read the page,
  // or only advanced an animation's state, leaves the frame as it stands.
}

// ---------------------------------------------------------------------------
// window

/** The handle a timer returns, as the host's setTimeout declares it. */
type TimerHandle = ReturnType<typeof setTimeout>;

/** The window's timers by the number a script gets back, so clearTimeout can find the handle. */
const TIMERS = new Map<number, TimerHandle>();

/** How many timers this window still holds: one that has not fired and was not cleared. */
export function pendingTimers(): number {
  return TIMERS.size;
}
/** The window's intervals, kept apart so clearing everything can tell them from timers. */
const INTERVALS = new Map<number, TimerHandle>();
let nextTimerId = 1;

/** The visual viewport: the app's window always shows the whole layout viewport at 1:1. */
export class VisualViewport {
  get [Symbol.toStringTag](): string { return "VisualViewport"; }
  get width(): number {
    return viewport.w;
  }
  get height(): number {
    return viewport.h;
  }
  get scale(): number {
    return 1;
  }
  get offsetLeft(): number {
    return 0;
  }
  get offsetTop(): number {
    return 0;
  }
  /** Nothing zooms or offsets the visual viewport here, so these never fire. */
  addEventListener(_type: string, _listener: EventListenerOrEventListenerObject | null): void {}
  removeEventListener(_type: string, _listener: EventListenerOrEventListenerObject | null): void {}
}

/**
 * The browser-facing identity of the app. A native window isn't a browser, so the user agent
 * names this runtime while keeping the Macintosh tokens libraries sniff for; the language comes
 * from the system, which the host doesn't report yet, so it is the default en-US.
 */
export class Navigator {
  get [Symbol.toStringTag](): string { return "Navigator"; }
  readonly userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) NativeSDK/0.1";
  readonly platform = "MacIntel";
  readonly language = "en-US";
  readonly languages: string[] = ["en-US"];
  readonly maxTouchPoints = 0;
  /** There are no cookies to keep: localStorage is the storage a page has here. */
  readonly cookieEnabled = false;
  readonly onLine = true;
  readonly webdriver = false;
  /** The system pasteboard. A native app needs no permission or user gesture to use it. */
  readonly clipboard: Clipboard = new Clipboard();
  /** The app's update check: an app whose web app manifest names `update_url` gets a
   *  registration here, with the browser's update()/updatefound shape. */
  readonly serviceWorker: ServiceWorkerContainer = new ServiceWorkerContainer();
  /** The Window Controls Overlay: the titlebar region a page that draws under the titlebar can
   *  lay out into, as env(titlebar-area-*) names it in CSS. */
  readonly windowControlsOverlay = windowControlsOverlay;
  /** Whether the page has a user gesture now, and whether it ever had one. */
  readonly userActivation: UserActivation = new UserActivation();
}

/** A page's user activation, as navigator.userActivation reports it: whether a gesture's window is
 *  open now, and whether the page has ever had one. */
export class UserActivation {
  get [Symbol.toStringTag](): string { return "UserActivation"; }
  get isActive(): boolean { return hasTransientActivation(); }
  get hasBeenActive(): boolean { return hasEverActivated(); }
}

export const navigator: Navigator = new Navigator();

/**
 * The page's address. An app is built from files rather than served, so it has a file: URL with no
 * host: an opaque origin, no query and no fragment. Navigation members exist so code that reads or
 * calls them doesn't throw, but the app can't go anywhere.
 */
export class Location {
  get [Symbol.toStringTag](): string { return "Location"; }
  private hrefValue: string;
  /** The address the app was opened at, which `reset()` goes back to for the next page. */
  private initialHref: string;
  constructor(href: string = "file:///index.html") {
    this.hrefValue = href;
    this.initialHref = href;
  }
  /** Forgets the fragment a page set: a runner's next page starts at the app's own address. */
  reset(): void {
    this.hrefValue = this.initialHref;
  }
  /** Starts the page at this address, before its scripts run: a window opened at a route. */
  startAt(href: string): void {
    this.hrefValue = href;
    this.initialHref = href;
  }
  get href(): string { return this.hrefValue; }
  set href(value: string) {
    const raw = String(value === null || value === undefined ? "" : value);
    // A relative address — "#frag" above all — resolves against the current one, as in a browser.
    const next = raw.startsWith("#") ? this.hrefValue.split("#")[0] + raw : raw;
    if (next === this.hrefValue) return;
    // A fragment-only change is a hash change: the text fragment takes effect and the page hears
    // hashchange, as it would in a browser. Anything else only changes the address we can't visit.
    const base = this.hrefValue.split("#")[0];
    if (next.split("#")[0] === base && next.indexOf("#") >= 0) {
      const oldURL = this.hrefValue;
      this.hrefValue = next;
      applyFragment(next.slice(next.indexOf("#") + 1), oldURL, next);
      return;
    }
    this.hrefValue = next;
  }
  get origin(): string { return "null"; }
  get protocol(): string { return "file:"; }
  get host(): string { return ""; }
  get hostname(): string { return ""; }
  get port(): string { return ""; }
  get pathname(): string {
    const i = this.href.indexOf("file://");
    const path = i < 0 ? this.href : this.href.slice(i + 7).split(/[?#]/)[0];
    // A file URL with no path is the root, as a browser's `file:///` reports.
    return path === "" ? "/" : path;
  }
  get search(): string { const i = this.href.indexOf("?"); return i < 0 ? "" : this.href.slice(i).split("#")[0]; }
  get hash(): string { const i = this.href.indexOf("#"); return i < 0 ? "" : this.href.slice(i); }
  set hash(value: string) {
    const frag = String(value === null || value === undefined ? "" : value).replace(/^#/, "");
    const oldURL = this.href;
    const base = oldURL.split("#")[0];
    const next = frag === "" ? base : base + "#" + frag;
    if (next === oldURL) return;
    this.hrefValue = next;
    applyFragment(frag, oldURL, next);
  }
  toString(): string { return this.href; }
  assign(url: string): void { this.href = url; }
  replace(url: string): void { this.href = url; }
  reload(): void {}
  /** Moves the address for a same-document navigation (history.pushState and its relatives): no
   *  load happens, and neither hashchange nor the text fragment's effect fires. */
  navigate(href: string): void { this.hrefValue = href; }
}

/**
 * The window's session history: the entries pushState and replaceState record, and the traversal
 * back(), forward() and go() walk. An app is one document, so every entry is that document at a
 * different address: a traversal moves the address and fires popstate, as a browser's
 * same-document navigation does.
 */
export class History {
  get [Symbol.toStringTag](): string { return "History"; }
  private entries: { url: string; state: any }[];
  private index: number;
  private readonly location: Location;
  /** Traversals queued but not yet run, and the direction they go. */
  private pending = 0;
  private pendingDirection = 0;
  /** Bumped when the window is reused, so a traversal queued by the previous page does not run. */
  private traversalEpoch = 0;
  /**
   * The first entry is recorded when the window is built, before a window opened at a route has
   * that route as its address. Until the first history call, the entry follows the address.
   */
  private openingSealed = false;
  scrollRestoration = "auto";
  constructor(location: Location) {
    this.location = location;
    this.entries = [{ url: location.href, state: null }];
    this.index = 0;
  }
  get length(): number { return this.entries.length; }
  get state(): any { return this.entries[this.index].state; }
  /** Freezes the opening entry at the address the window actually started at. */
  private sealOpening(): void {
    if (this.openingSealed) return;
    this.openingSealed = true;
    this.entries[0].url = this.location.href;
  }
  /** The URL an entry names. The opening entry tracks the address until it is sealed. */
  private urlOf(index: number): string {
    if (index === 0 && !this.openingSealed) return this.location.href;
    return this.entries[index].url;
  }
  pushState(data: any, unused: string, url?: string | null): void {
    this.sealOpening();
    const address = this.address(url);
    // A push from an earlier entry drops the entries ahead of it, as a browser's does.
    if (this.index + 1 < this.entries.length) this.entries = this.entries.slice(0, this.index + 1);
    this.entries.push({ url: address, state: data });
    this.index = this.entries.length - 1;
    this.location.navigate(address);
  }
  replaceState(data: any, unused: string, url?: string | null): void {
    this.sealOpening();
    this.entries[this.index] = { url: this.address(url), state: data };
    this.location.navigate(this.entries[this.index].url);
  }
  go(delta?: number): void {
    const step = delta === undefined ? 0 : Math.trunc(delta);
    if (step === 0) return;
    // A traversal is a task, as in a browser: go(), back() and forward()
    // return with the old address and state, and the entry is entered (the
    // address and state follow it, popstate fires) when the task runs.
    // Traversals queued before then run in order, each by its own delta; a
    // call in the opposite direction to one already queued is dropped, as a
    // browser drops it (back() then forward() in one task moves back once).
    const direction = step < 0 ? -1 : 1;
    if (this.pending > 0 && this.pendingDirection !== direction) return;
    this.pending++;
    this.pendingDirection = direction;
    const epoch = this.traversalEpoch;
    setTimeout(() => {
      // A reused window cancelled this traversal. Do not touch the new page's queue.
      if (epoch !== this.traversalEpoch) return;
      this.pending--;
      if (this.pending === 0) this.pendingDirection = 0;
      // The delta is applied when the task runs. A target outside the list is a
      // no-op: Chrome does not clamp to the nearest end, and it does not fire popstate.
      const target = this.index + step;
      if (target < 0 || target >= this.entries.length) return;
      if (this.index === 0) this.sealOpening();
      this.index = target;
      const entry = this.entries[target];
      const oldURL = this.location.href;
      const newURL = this.urlOf(target);
      this.location.navigate(newURL);
      dispatchWindow(trusted(new domIface.PopStateEvent("popstate", { state: entry.state })));
      const oldFrag = fragmentOf(oldURL);
      const newFrag = fragmentOf(newURL);
      if (oldFrag === newFrag) return;
      // Chrome fires hashchange after popstate, and only when the fragment changed
      // while the path and query did not. A text fragment still takes effect either way.
      if (withoutFragment(oldURL) === withoutFragment(newURL)) {
        applyFragment(newFrag, oldURL, newURL);
        return;
      }
      const at = newFrag.indexOf(":~:text=");
      setTargetText(at >= 0 ? newFrag.slice(at + 8).split("&")[0] : "");
      invalidatePaint();
    }, 0);
  }
  back(): void { this.go(-1); }
  forward(): void { this.go(1); }
  /** Drops the previous page's entries and cancels traversals still queued for it. */
  reset(): void {
    this.traversalEpoch++;
    this.pending = 0;
    this.pendingDirection = 0;
    this.openingSealed = false;
    this.scrollRestoration = "auto";
    this.entries = [{ url: this.location.href, state: null }];
    this.index = 0;
  }
  /** The address a history call names, resolved against the current one; a call that names none
   *  keeps the current address. */
  private address(url?: string | null): string {
    if (url === undefined || url === null || url === "") return this.location.href;
    return resolveAddress(this.location.href, String(url));
  }
}

/** The fragment of `url`, without the leading `#`, or empty when it has none. */
function fragmentOf(url: string): string {
  const i = url.indexOf("#");
  return i < 0 ? "" : url.slice(i + 1);
}

/** `url` with its fragment removed. */
function withoutFragment(url: string): string {
  const i = url.indexOf("#");
  return i < 0 ? url : url.slice(0, i);
}

/** Path, query and fragment of a URL that has already lost its scheme. The fragment is not a path. */
function splitUrlRest(s: string): { path: string; query: string; hash: string } {
  let hash = "";
  let rest = s;
  const h = s.indexOf("#");
  if (h >= 0) {
    hash = s.slice(h);
    rest = s.slice(0, h);
  }
  const q = rest.indexOf("?");
  if (q < 0) return { path: rest, query: "", hash: hash };
  return { path: rest.slice(0, q), query: rest.slice(q), hash: hash };
}

/** Removes `.` and `..` segments. Empty segments stay, so a trailing slash and `//` survive. */
function removeDotSegments(path: string): string {
  let input = path;
  let output = "";
  while (input.length > 0) {
    if (input.startsWith("../")) input = input.slice(3);
    else if (input.startsWith("./")) input = input.slice(2);
    else if (input.startsWith("/./")) input = "/" + input.slice(3);
    else if (input === "/.") input = "/";
    else if (input.startsWith("/../")) {
      input = "/" + input.slice(4);
      const i = output.lastIndexOf("/");
      output = i >= 0 ? output.slice(0, i) : "";
    } else if (input === "/..") {
      input = "/";
      const i = output.lastIndexOf("/");
      output = i >= 0 ? output.slice(0, i) : "";
    } else if (input === "." || input === "..") input = "";
    else {
      const start = input.startsWith("/") ? 1 : 0;
      const slash = input.indexOf("/", start);
      if (slash < 0) {
        output += input;
        input = "";
      } else {
        output += input.slice(0, slash);
        input = input.slice(slash);
      }
    }
  }
  return output;
}

/** `url` resolved against `from` for a same-document navigation. An absolute URL stands alone.
 *  One starting with `/` replaces the path, `?` replaces the query, `#` replaces the fragment,
 *  and the rest are relative to the current directory. Dot segments collapse in the path only:
 *  a trailing slash stays, and a fragment is never read as path segments. */
function resolveAddress(from: string, url: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url)) return url;
  const schemeEnd = from.indexOf("://");
  const prefix = schemeEnd < 0 ? "" : from.slice(0, schemeEnd + 3);
  const rest = schemeEnd < 0 ? from : from.slice(schemeEnd + 3);
  // A scheme-relative URL keeps this URL's scheme and names its own host.
  if (url.startsWith("//")) {
    const body = splitUrlRest(url.slice(2));
    const slash = body.path.indexOf("/");
    const host = slash < 0 ? body.path : body.path.slice(0, slash);
    let path = slash < 0 ? "/" : removeDotSegments(body.path.slice(slash));
    if (path === "") path = "/";
    return prefix + host + path + body.query + body.hash;
  }
  const base = splitUrlRest(rest);
  if (url.startsWith("#")) return prefix + base.path + base.query + url;
  if (url.startsWith("?")) {
    const q = splitUrlRest(url);
    return prefix + base.path + q.query + q.hash;
  }
  const next = splitUrlRest(url);
  const joined = next.path.startsWith("/")
    ? next.path
    : base.path.slice(0, base.path.lastIndexOf("/") + 1) + next.path;
  let path = removeDotSegments(joined);
  if (path === "") path = "/";
  return prefix + path + next.query + next.hash;
}

/**
 * A new fragment took effect: a `:~:text=` directive marks the stretch it names, and the page's
 * hashchange listeners hear the new address. The directive's value is what follows `text=`, up to
 * the next directive.
 */
function applyFragment(frag: string, oldURL: string, newURL: string): void {
  const at = frag.indexOf(":~:text=");
  setTargetText(at >= 0 ? frag.slice(at + 8).split("&")[0] : "");
  invalidatePaint();
  const event = trusted(new domIface.HashChangeEvent("hashchange", { oldURL: oldURL, newURL: newURL }));
  event.target = document.body;
  dispatchWindow(event);
}

/** The address a route names: a fragment or a query goes on the app's own address, and anything
 *  else is taken as the address itself. */
function addressWith(route: string): string {
  if (route === "") return "file:///index.html";
  if (route.startsWith("#") || route.startsWith("?")) return "file:///index.html" + route;
  return route;
}

/** Starts this page at `route`: a window opened at a fragment reads it as its address. */
export function setStartAddress(route: string): void {
  if (route === "") return;
  window.location.startAt(addressWith(route));
}

/** The id of the window that opened this one, or 0 for the app's first window. */
let openerWindowId = 0;
/** That window's browsing context name, which its handle reports as `opener.name`. */
let openerWindowName = "";

/** Reads what this window was opened with, before the page's scripts run: its route, the
 *  browsing context's name and the window that opened it. */
export function applyWindowEnvironment(): void {
  const route = process.env.NATIVE_WINDOW_URL;
  if (route !== undefined) setStartAddress(route);
  const name = process.env.NATIVE_WINDOW_NAME;
  if (name !== undefined) window.name = name;
  const opener = process.env.NATIVE_WINDOW_OPENER;
  if (opener !== undefined && opener !== "") {
    openerWindowId = Number(opener);
    const openerName = process.env.NATIVE_WINDOW_OPENER_NAME;
    if (openerName !== undefined) openerWindowName = openerName;
  }
}

// ---------------------------------------------------------------------------
// Opening an address in the system's own application
//
// An app's page can't show another site: a link or window.open() with an http, https or mailto
// address goes to the system — the browser or the mail client — as another site opened from a
// page does. Every other scheme is refused, and like a popup without a gesture the call has no
// effect, so a page can't launch a program by writing a URL.

/** The schemes the system opens for a page: a site's own, and a mail client's. */
const EXTERNAL_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

/** The scheme an absolute URL names and the URL as a browser resolves and serializes it, or null
 *  for a relative address (an app route such as "#/settings", which this page shows itself). */
function absoluteAddress(value: string): { scheme: string; href: string } | null {
  try {
    const url = new URL(value);
    return { scheme: url.protocol, href: url.href };
  } catch (e) {
    return null;
  }
}

/** A URL's scheme prefix, for an address the parser rejects ("https://" with no host): it is
 *  still an address for another site, and is refused rather than opened as an app route. */
const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** The name/value pairs in a window-features string, as HTML tokenizes them: ASCII whitespace,
 *  "," and "=" separate, a name is lowercased, and a name with no "=" has an empty value. */
function featurePairs(features: string): { name: string; value: string }[] {
  const isSeparator = (c: string): boolean => c === "," || c === "=" || /\s/.test(c);
  const pairs: { name: string; value: string }[] = [];
  let at = 0;
  while (at < features.length) {
    while (at < features.length && isSeparator(features[at])) at++;
    let name = "";
    while (at < features.length && !isSeparator(features[at])) name += features[at++];
    // Skips separators up to the "=", but a comma or a non-separator ends the value.
    while (at < features.length && features[at] !== "=") {
      if (features[at] === "," || !isSeparator(features[at])) break;
      at++;
    }
    let value = "";
    if (at < features.length && isSeparator(features[at])) {
      while (at < features.length && isSeparator(features[at])) {
        if (features[at] === ",") break;
        at++;
      }
      while (at < features.length && !isSeparator(features[at])) value += features[at++];
    }
    pairs.push({ name: name.toLowerCase(), value });
  }
  return pairs;
}

/** Whether a window-features string turns `feature` on, the third argument window.open() takes.
 *  HTML's parse a boolean feature: an empty value, "yes" or "true" is on, and so is any value
 *  that parses as a nonzero integer ("noopener=1"); "no", "false" and "0" are off. */
function featureEnabled(features: string, name: string): boolean {
  for (const pair of featurePairs(features)) {
    if (pair.name !== name) continue;
    const value = pair.value.toLowerCase();
    if (value === "" || value === "yes" || value === "true") return true;
    // HTML reads any other value as a number: "1", "1.5" and "-1" turn the feature on, and an
    // unparsable value or zero leaves it off.
    const number = Number(value);
    return value !== "" && !Number.isNaN(number) && number !== 0;
  }
  return false;
}

/** A headless run has no desktop to hand an address to, so it records the calls instead of
 *  opening anything, for the `external` step a test reads. */
const headlessRun = process.env.NATIVE_STEPS !== undefined || process.env.NATIVE_SNAPSHOT !== undefined ||
  process.env.NATIVE_SNAPSHOT_COMPOSITED !== undefined;

/** The addresses this run handed to the system, in the order it did. */
const externalOpens: string[] = [];

/** The addresses handed to the system browser, in order, for a headless run's `external` step. */
export function recordedExternalOpens(): readonly string[] { return externalOpens; }

/** Hands `href` to the system, as a page opening another site does: true when it took it. */
function openExternally(href: string): boolean {
  if (headlessRun) {
    externalOpens.push(href);
    return true;
  }
  return hostOpenExternal(href) !== 0;
}

/** The ids of the handles a page gets on windows the system opened: no window of the app has one,
 *  so these count down from -1 and never name a window an app call could reach. */
let nextExternalWindowId = -1;

/**
 * The handle window.open() returns for a window the system opened in the browser. It answers as a
 * browser's WindowProxy does — not closed, with the name it was opened under — and its close(),
 * focus() and postMessage() have no window of the app to act on.
 */
function externalWindowHandle(name: string): WindowProxy {
  return new WindowProxy(nextExternalWindowId--, name, true);
}

/** One listener the window holds, with the flags a dispatch needs. */
export interface WindowListenerEntry {
  fn: EventListener | null;
  object: EventListenerOrEventListenerObject | null;
  capture: boolean;
  once: boolean;
  passive: boolean;
  /** The DOM's removed flag: a dispatch that copied the list before the listener was removed
   *  leaves it out (see ListenerEntry in dom.ts). */
  removed: boolean;
}

/** The page's window. It is an EventTarget in the web's shape (composedPath() ends at it), while its
 *  own listeners live in the host's registry below, so the base class's addEventListener stays
 *  overridden. */
export class Window extends EventTarget {
  get [Symbol.toStringTag](): string { return "Window"; }
  /** The event being dispatched, as the legacy global `window.event` reports it. */
  get event(): any {
    return currentEvent === null ? undefined : currentEvent;
  }
  readonly document = document;
  readonly location = new Location();
  readonly history = new History(this.location);
  /** The window's origin: a built app's page is a file, whose origin is opaque. */
  readonly origin = "null";
  readonly navigator = navigator;
  /** The visual viewport. It never scrolls or zooms away from the layout viewport here. */
  readonly visualViewport = new VisualViewport();
  /** A window has no frame element: the app isn't embedded in another document. */
  readonly frameElement = null;
  // The constructors and stores a page reaches through `window`, as in a browser. Each one is the
  // same object the bare global name is.
  readonly MutationObserver = MutationObserver;
  readonly ResizeObserver = ResizeObserver;
  readonly IntersectionObserver = IntersectionObserver;
  readonly CSS = CSS;
  readonly customElements = customElements;
  readonly localStorage = localStorage;
  readonly sessionStorage = sessionStorage;
  // The JavaScript built-ins, which a browser's window carries as its own properties: a page that
  // looks one up by name -- WPT's reflection suite does `window[JsType]` to cast its expectations --
  // finds it. The rest of the standard globals (Object, Array, Math, JSON, RegExp, Symbol, Map, Set,
  // Promise, WeakMap, WeakSet, parseInt, parseFloat, isNaN, isFinite) have no scriptc lowering as
  // values yet, so they stay bare names the compiled page calls instead of properties it reads.
  readonly String = String;
  readonly Number = Number;
  readonly Boolean = Boolean;
  readonly Date = Date;
  readonly Error = Error;
  readonly TypeError = TypeError;
  readonly RangeError = RangeError;
  readonly encodeURIComponent = encodeURIComponent;
  readonly decodeURIComponent = decodeURIComponent;
  // Every name a page can reach through `window` as the global object: the DOM interfaces it
  // can test with `name in window` or `window[name]`, and the other module's classes.
  // CustomEvent is left out: scriptc can't take a generic class as a value (issue 48).
  readonly AnimationEvent = domIface.AnimationEvent;
  readonly BeforeUnloadEvent = domIface.BeforeUnloadEvent;
  readonly CDATASection = domIface.CDATASection;
  readonly CommandEvent = domIface.CommandEvent;
  readonly CSSRule = domIface.CSSRule;
  readonly CSSCounterStyleRule = domIface.CSSCounterStyleRule;
  readonly CSSStyleSheet = domIface.CSSStyleSheet;
  readonly CharacterData = domIface.CharacterData;
  readonly ClipboardEvent = domIface.ClipboardEvent;
  readonly Comment = domIface.Comment;
  readonly CompositionEvent = domIface.CompositionEvent;
  readonly CustomElementRegistry = domIface.CustomElementRegistry;
  readonly DOMImplementation = domIface.DOMImplementation;
  readonly DOMStringMap = domIface.DOMStringMap;
  readonly DOMParser = domIface.DOMParser;
  readonly XMLSerializer = domIface.XMLSerializer;
  readonly DataTransfer = domIface.DataTransfer;
  readonly DataTransferItem = domIface.DataTransferItem;
  readonly DeviceMotionEvent = domIface.DeviceMotionEvent;
  readonly DeviceOrientationEvent = domIface.DeviceOrientationEvent;
  readonly Document = domIface.Document;
  readonly DocumentFragment = domIface.DocumentFragment;
  readonly DocumentType = domIface.DocumentType;
  readonly DragEvent = domIface.DragEvent;
  readonly Element = domIface.Element;
  readonly Event = domIface.Event;
  readonly EventTarget = domIface.EventTarget;
  readonly File = domIface.File;
  readonly FocusEvent = domIface.FocusEvent;
  readonly FormData = domIface.FormData;
  readonly HTMLAnchorElement = domIface.HTMLAnchorElement;
  readonly HTMLAreaElement = domIface.HTMLAreaElement;
  readonly Attr = domIface.Attr;
  readonly HTMLAudioElement = domIface.HTMLAudioElement;
  readonly ProcessingInstruction = domIface.ProcessingInstruction;
  readonly StaticRange = domIface.StaticRange;
  readonly AbstractRange = domIface.AbstractRange;
  readonly OpaqueRange = domIface.OpaqueRange;
  readonly HTMLBRElement = domIface.HTMLBRElement;
  readonly HTMLBaseElement = domIface.HTMLBaseElement;
  readonly HTMLBodyElement = domIface.HTMLBodyElement;
  readonly HTMLButtonElement = domIface.HTMLButtonElement;
  readonly HTMLCanvasElement = domIface.HTMLCanvasElement;
  readonly HTMLCollection = domIface.HTMLCollection;
  readonly HTMLDListElement = domIface.HTMLDListElement;
  readonly HTMLDataElement = domIface.HTMLDataElement;
  readonly HTMLDataListElement = domIface.HTMLDataListElement;
  readonly HTMLDetailsElement = domIface.HTMLDetailsElement;
  readonly HTMLDialogElement = domIface.HTMLDialogElement;
  readonly HTMLDirectoryElement = domIface.HTMLDirectoryElement;
  readonly HTMLDivElement = domIface.HTMLDivElement;
  readonly HTMLDocument = domIface.HTMLDocument;
  readonly HTMLElement = domIface.HTMLElement;
  readonly HTMLEmbedElement = domIface.HTMLEmbedElement;
  readonly HTMLFieldSetElement = domIface.HTMLFieldSetElement;
  readonly HTMLFontElement = domIface.HTMLFontElement;
  readonly HTMLFormElement = domIface.HTMLFormElement;
  readonly HTMLFrameElement = domIface.HTMLFrameElement;
  readonly HTMLFrameSetElement = domIface.HTMLFrameSetElement;
  readonly HTMLHRElement = domIface.HTMLHRElement;
  readonly HTMLHeadElement = domIface.HTMLHeadElement;
  readonly HTMLHeadingElement = domIface.HTMLHeadingElement;
  readonly HTMLHtmlElement = domIface.HTMLHtmlElement;
  readonly HTMLIFrameElement = domIface.HTMLIFrameElement;
  readonly HTMLImageElement = domIface.HTMLImageElement;
  readonly HTMLInputElement = domIface.HTMLInputElement;
  readonly HTMLLIElement = domIface.HTMLLIElement;
  readonly HTMLLabelElement = domIface.HTMLLabelElement;
  readonly HTMLLegendElement = domIface.HTMLLegendElement;
  readonly HTMLLinkElement = domIface.HTMLLinkElement;
  readonly HTMLMapElement = domIface.HTMLMapElement;
  readonly HTMLMediaElement = domIface.HTMLMediaElement;
  readonly HTMLMenuElement = domIface.HTMLMenuElement;
  readonly HTMLMetaElement = domIface.HTMLMetaElement;
  readonly HTMLMeterElement = domIface.HTMLMeterElement;
  readonly HTMLModElement = domIface.HTMLModElement;
  readonly HTMLOListElement = domIface.HTMLOListElement;
  readonly HTMLObjectElement = domIface.HTMLObjectElement;
  readonly HTMLOptGroupElement = domIface.HTMLOptGroupElement;
  readonly HTMLOptionElement = domIface.HTMLOptionElement;
  readonly HTMLOutputElement = domIface.HTMLOutputElement;
  readonly HTMLParagraphElement = domIface.HTMLParagraphElement;
  readonly HTMLParamElement = domIface.HTMLParamElement;
  readonly HTMLPreElement = domIface.HTMLPreElement;
  readonly HTMLProgressElement = domIface.HTMLProgressElement;
  readonly HTMLQuoteElement = domIface.HTMLQuoteElement;
  readonly HTMLScriptElement = domIface.HTMLScriptElement;
  readonly HTMLSelectElement = domIface.HTMLSelectElement;
  readonly HTMLSlotElement = domIface.HTMLSlotElement;
  readonly HTMLSourceElement = domIface.HTMLSourceElement;
  readonly HTMLSpanElement = domIface.HTMLSpanElement;
  readonly HTMLStyleElement = domIface.HTMLStyleElement;
  readonly MediaList = domIface.MediaList;
  readonly CSSMediaRule = domIface.CSSMediaRule;
  readonly HTMLSummaryElement = domIface.HTMLSummaryElement;
  readonly HTMLTableCaptionElement = domIface.HTMLTableCaptionElement;
  readonly HTMLTableCellElement = domIface.HTMLTableCellElement;
  readonly HTMLTableColElement = domIface.HTMLTableColElement;
  readonly HTMLTableElement = domIface.HTMLTableElement;
  readonly HTMLTableRowElement = domIface.HTMLTableRowElement;
  readonly HTMLTableSectionElement = domIface.HTMLTableSectionElement;
  readonly HTMLTemplateElement = domIface.HTMLTemplateElement;
  readonly HTMLTextAreaElement = domIface.HTMLTextAreaElement;
  readonly HTMLTimeElement = domIface.HTMLTimeElement;
  readonly HTMLTitleElement = domIface.HTMLTitleElement;
  readonly HTMLTrackElement = domIface.HTMLTrackElement;
  readonly HTMLUListElement = domIface.HTMLUListElement;
  readonly HTMLUnknownElement = domIface.HTMLUnknownElement;
  readonly HTMLVideoElement = domIface.HTMLVideoElement;
  readonly HashChangeEvent = domIface.HashChangeEvent;
  readonly Image = domIface.Image;
  readonly InputEvent = domIface.InputEvent;
  readonly KeyboardEvent = domIface.KeyboardEvent;
  readonly MessageEvent = domIface.MessageEvent;
  readonly ErrorEvent = ErrorEvent;
  readonly PopStateEvent = domIface.PopStateEvent;
  readonly MouseEvent = domIface.MouseEvent;
  readonly Node = domIface.Node;
  readonly NodeFilter = domIface.NodeFilter;
  readonly NodeIterator = domIface.NodeIterator;
  readonly NodeList = domIface.NodeList;
  readonly PointerEvent = domIface.PointerEvent;
  readonly Range = domIface.Range;
  readonly ResizeObserverEntry = domIface.ResizeObserverEntry;
  readonly ResizeObserverSize = domIface.ResizeObserverSize;
  readonly ShadowRoot = domIface.ShadowRoot;
  readonly StorageEvent = domIface.StorageEvent;
  readonly SubmitEvent = domIface.SubmitEvent;
  readonly Text = domIface.Text;
  readonly TextEvent = domIface.TextEvent;
  readonly ToggleEvent = domIface.ToggleEvent;
  readonly Touch = domIface.Touch;
  readonly TouchEvent = domIface.TouchEvent;
  readonly TransitionEvent = domIface.TransitionEvent;
  readonly TreeWalker = domIface.TreeWalker;
  readonly UIEvent = domIface.UIEvent;
  readonly ValidityState = domIface.ValidityState;
  readonly WebGL2RenderingContext = webglFeatures()?.WebGL2RenderingContext;
  readonly WheelEvent = domIface.WheelEvent;
  readonly WindowControlsOverlay = WindowControlsOverlay;
  readonly WindowControlsOverlayGeometryChangeEvent = WindowControlsOverlayGeometryChangeEvent;
  readonly XMLDocument = domIface.XMLDocument;
  readonly implementation = domIface.implementation;
  readonly Highlight = highlightIface.Highlight;
  readonly HighlightRegistry = highlightIface.HighlightRegistry;
  readonly IntersectionObserverEntry = intersectIface.IntersectionObserverEntry;
  readonly ImageData = canvasFeatures()?.ImageData;
  readonly Navigator = Navigator;
  /** The window is the global object: `self` is the window itself. */
  get self(): Window {
    return this;
  }
  /** The window under the global's own name: `window.window` is the window. */
  get window(): Window {
    return this;
  }
  // The network APIs are registered by their own modules, which an app that names one imports;
  // an app that names none links none of them, and these are null as a platform without them.
  get fetch(): typeof fetchTypes.fetch { return networkValue("fetch"); }
  get Headers(): typeof fetchTypes.Headers { return networkValue("Headers"); }
  get ProgressEvent(): typeof fetchTypes.ProgressEvent { return networkValue("ProgressEvent"); }
  get Request(): typeof fetchTypes.Request { return networkValue("Request"); }
  get XMLHttpRequest(): typeof xhrTypes.XMLHttpRequest { return networkValue("XMLHttpRequest"); }
  get XMLHttpRequestUpload(): typeof xhrTypes.XMLHttpRequestUpload { return networkValue("XMLHttpRequestUpload"); }
  get EventSource(): typeof eventSourceTypes.EventSource { return networkValue("EventSource"); }
  get WebSocket(): typeof webSocketTypes.WebSocket { return networkValue("WebSocket"); }
  get indexedDB(): typeof idbTypes.indexedDB { return networkValue("indexedDB"); }
  get IDBKeyRange(): typeof idbTypes.IDBKeyRange { return networkValue("IDBKeyRange"); }
  queries: MediaQueryList[] = [];
  windowListeners: Map<string, WindowListenerEntry[]> = new Map();

  get innerWidth(): number {
    return viewport.w;
  }
  get innerHeight(): number {
    return viewport.h;
  }
  get devicePixelRatio(): number {
    // The scale the picture is drawn at, not just the window's: a headless run rasterises its
    // snapshot at 2x, and a canvas sized from a devicePixelRatio of 1 would be drawn at half that
    // resolution and enlarged — soft, where the browser's own canvas is crisp.
    const scale = rasterScale();
    return scale >= 1 ? scale : 1;
  }

  /** The page scroll position, which is the root element's. */
  get scrollX(): number {
    return document.documentElement.scrollLeft;
  }
  get scrollY(): number {
    return document.documentElement.scrollTop;
  }

  getComputedStyle(element: Element, pseudoElement: any = ""): any {
    return getComputedStyle(element, pseudoElement);
  }
  requestAnimationFrame(callback: FrameCallback): number {
    return requestAnimationFrame(callback);
  }
  cancelAnimationFrame(id: number): void {
    cancelAnimationFrame(id);
  }
  /**
   * A window timer, with the browser's surface: the id is a number, and clearTimeout takes the
   * id back. The host's own handle is kept beside it.
   */
  setTimeout(handler: () => void, timeout?: number): number {
    const id = nextTimerId++;
    // The entry lives until the timer fires or is cleared. A fired timer that kept its entry would
    // keep its handler's closure, and everything the closure captured, for the life of the page.
    TIMERS.set(id, setTimeout(() => {
      TIMERS.delete(id);
      handler();
    }, timeout));
    return id;
  }
  clearTimeout(id: number | undefined): void {
    if (id === undefined) return;
    const handle = TIMERS.get(id);
    if (handle === undefined) return;
    TIMERS.delete(id);
    clearTimeout(handle);
  }
  /** An interval repeats until clearInterval takes its id back. */
  setInterval(handler: () => void, timeout?: number): number {
    const id = nextTimerId++;
    INTERVALS.set(id, setInterval(handler, timeout));
    return id;
  }
  clearInterval(id: number | undefined): void {
    if (id === undefined) return;
    const handle = INTERVALS.get(id);
    if (handle === undefined) return;
    INTERVALS.delete(id);
    clearInterval(handle);
  }
  getSelection(): Selection | null {
    return document.getSelection();
  }

  // --- The window itself: opening another, closing it, and its frame ------------------------
  // Every window is another run of this page at an address of its own. A page reaches the windows
  // it opened, and the one that opened it, through WindowProxy handles; a message between them
  // crosses the app's processes, so only the proxy's own members and its messages are shared.

  /** The browsing context's name: what a link's target, or window.open()'s name, gave it. */
  name = "";

  /** The window that opened this one, or null for the app's first window. */
  get opener(): WindowProxy | null {
    return openerWindowId <= 0 ? null : proxyFor(openerWindowId, openerWindowName);
  }

  /**
   * Opens the window `url` names, as a browser's window.open() does. `url` is an address for this
   * app — "#/settings" or "?doc=2" added to the page's own — and `name` the browsing context's
   * name: a window this page already opened under that name is focused and returned again;
   * "_blank" or no name always opens a new one. An http, https or mailto address is another site,
   * which the system opens in its own browser or mail client; it needs a user gesture like any
   * popup, and answers null under "noopener" as Chrome does. `features` is the features string a
   * browser takes (`"width=420,height=300,left=100,top=100"`), here for the window's size and
   * position. Returns a handle to the window, or null when no window could be opened.
   */
  open(url?: string, name?: string, features?: string): WindowProxy | null {
    const route = url === undefined ? "" : url;
    const target = name === undefined ? "" : name;
    const featureText = features === undefined ? "" : features;
    // A page shows its own routes, and hands every other absolute address to the system: the web's
    // schemes (http, https, mailto) open there, and every other scheme — file:, javascript:, data:
    // — is refused, as a browser refuses to navigate to it, leaving this page where it is.
    const address = absoluteAddress(route);
    if (address !== null) {
      if (!EXTERNAL_SCHEMES.has(address.scheme)) return null;
      return this.openExternal(address.href, target, featureText);
    }
    // A scheme the URL parser rejects is still another site's address, not a route of this app.
    if (URL_SCHEME.test(route.trim())) return null;
    if (target === "_self" || target === "_parent" || target === "_top") {
      // The app has no frames: these all name the window doing the navigation.
      const href = addressWith(route);
      if (href !== "") this.location.href = href;
      return proxyFor(hostWindowId(), this.name);
    }
    // noopener (and noreferrer, which implies it) opens a fresh context: a name it is given is
    // treated like _blank when choosing the context to reuse, and the call has no handle to answer.
    const noOpener = featureEnabled(featureText, "noopener") || featureEnabled(featureText, "noreferrer");
    // A window this page already has open under that name is focused and handed back: reusing a
    // named context is not a popup, so it needs no gesture, as in a browser.
    if (!noOpener && target !== "" && target !== "_blank") {
      const existing = namedWindows.get(target);
      if (existing !== undefined) {
        const proxy = proxies.get(existing);
        if (proxy !== undefined && !proxy.closed) {
          hostWindowFocus(existing);
          return proxy;
        }
        namedWindows.delete(target);
      }
    }
    // A page opens a new window only while a user gesture counts, as a browser's popup blocker
    // has it: outside one the call does nothing and answers null.
    if (!hasTransientActivation()) return null;
    const id = hostWindowOpen(route, target === "_blank" ? "" : target, featureText);
    if (id < 0) return null;
    // The gesture that opened this window is spent, as a browser spends a transient activation on
    // one popup.
    consumeUserActivation();
    const openedName = target === "_blank" ? "" : target;
    // A noopener window sits outside this page's browsing context group: a later open by that
    // name starts a new window instead of reusing it, as Chrome's does.
    if (openedName !== "" && !noOpener) namedWindows.set(openedName, id);
    const proxy = proxyFor(id, openedName);
    return noOpener ? null : proxy;
  }

  /**
   * Opens `href` — an http, https or mailto address — in the system's own application, as a
   * browser hands another site to it. Like a popup the call needs a user gesture; the gesture is
   * spent on it. Without "noopener" (or "noreferrer", which implies it) the call answers with the
   * window's handle, as Chrome's WindowProxy does; with it, null.
   */
  private openExternal(href: string, target: string, features: string): WindowProxy | null {
    // _self, _parent and _top name this window. A browser would navigate it to the site; this app
    // keeps its page and opens the site in the browser, and the handle it answers is its own.
    const sameWindow = target === "_self" || target === "_parent" || target === "_top";
    if (!hasTransientActivation()) return null;
    consumeUserActivation();
    if (!openExternally(href)) return null;
    // noopener opens a window without a handle. A named window of this page is not one of those,
    // so the same-window targets still answer with their own handle, as the spec has it.
    if (!sameWindow && (featureEnabled(features, "noopener") || featureEnabled(features, "noreferrer"))) return null;
    if (sameWindow) return proxyFor(hostWindowId(), this.name);
    return externalWindowHandle(target === "_blank" ? "" : target);
  }

  /**
   * Posts a message to this page's own window, which hears it as a `message` event with the data
   * as it was. A window posts to another through its WindowProxy's postMessage().
   */
  postMessage(data: unknown, targetOrigin?: string): void {
    if (targetOrigin !== undefined && targetOrigin !== "*" && targetOrigin !== "null") return;
    const text = JSON.stringify(data) ?? "null";
    setTimeout(() => {
      messageDelivered(0, text);
    }, 0);
  }

  /**
   * Closes this window, as the red button does. `beforeunload` listeners run first, and one that
   * cancels the event keeps the window open. The app quits when its last window closes.
   */
  close(): void {
    requestCloseWindow();
  }

  /** True once this window has closed; a page whose window is gone can't tell, as in a browser. */
  readonly closed = false;

  /** Brings this window to the front. */
  focus(): void {
    hostWindowFocus(0);
  }

  /** Asks the system to move focus off this window, as a browser's window.blur() does. */
  blur(): void {
    hostWindowBlur();
  }

  /** Resizes this window, as dragging its corner does. */
  resizeTo(width: number, height: number): void {
    hostWindowSetFrame(-1, -1, Math.max(0, Math.round(width)), Math.max(0, Math.round(height)));
  }

  /** Moves this window so its top-left corner is at a point on the screen. */
  moveTo(x: number, y: number): void {
    hostWindowSetFrame(Math.round(x), Math.round(y), -1, -1);
  }

  /**
   * Whether the user can resize this window by dragging its edges (and with the system's zoom
   * control). A window can change this while it runs — a setup window that becomes the main
   * workspace, for instance. Like a browser window, a window that is not resizable can still be
   * resized by `resizeTo()`, which a page uses to lay itself out at a size it chooses.
   */
  get resizable(): boolean {
    return hostWindowResizable() !== 0;
  }
  set resizable(on: boolean) {
    hostWindowSetResizable(on ? 1 : 0);
    windowConstraintsChanged();
  }

  /**
   * The window's content limits, in CSS px, the same pixels `resizeTo()` takes; 0 means the
   * limit is not set. A resize the page asks for, and a drag of the window's edge, stay within
   * them. Setting a limit does not resize the window now; the next resize respects it.
   */
  get minWidth(): number {
    return hostWindowSizeLimit(0);
  }
  set minWidth(px: number) {
    setWindowSizeLimits(sizeLimit(px), this.minHeight, this.maxWidth, this.maxHeight);
  }
  get minHeight(): number {
    return hostWindowSizeLimit(1);
  }
  set minHeight(px: number) {
    setWindowSizeLimits(this.minWidth, sizeLimit(px), this.maxWidth, this.maxHeight);
  }
  get maxWidth(): number {
    return hostWindowSizeLimit(2);
  }
  set maxWidth(px: number) {
    setWindowSizeLimits(this.minWidth, this.minHeight, sizeLimit(px), this.maxHeight);
  }
  get maxHeight(): number {
    return hostWindowSizeLimit(3);
  }
  set maxHeight(px: number) {
    setWindowSizeLimits(this.minWidth, this.minHeight, this.maxWidth, sizeLimit(px));
  }

  /** The window's left edge on screen, in CSS px. */
  get screenX(): number {
    return hostWindowFrame(0);
  }
  /** The window's top edge on screen, in CSS px. */
  get screenY(): number {
    return hostWindowFrame(1);
  }
  /** The window's width, chrome and all. */
  get outerWidth(): number {
    return hostWindowFrame(2);
  }
  /** The window's height, chrome and all. */
  get outerHeight(): number {
    return hostWindowFrame(3);
  }

  /**
   * Scrolls the page. The offsets clamp to what it can scroll, and `behavior` picks a jump or a
   * journey — `auto`, or none, follows the root element's computed scroll-behavior, which is the
   * one the viewport uses (a body's does not reach it).
   */
  scroll(x: number | ScrollToOptions, y?: number): void {
    this.scrollTo(x, y);
  }
  scrollTo(x: number | ScrollToOptions, y?: number): void {
    this.scrollPageTo(x, y, false);
  }
  scrollBy(x: number | ScrollToOptions, y?: number): void {
    this.scrollPageTo(x, y, true);
  }
  private scrollPageTo(x: number | ScrollToOptions, y: number | undefined, relative: boolean): void {
    const root = document.documentElement;
    let left: number;
    let top: number;
    let behavior: string;
    if (typeof x === "number") {
      const dy = y === undefined ? 0 : y;
      left = relative ? root.scrollX + x : x;
      top = relative ? root.scrollY + dy : dy;
      behavior = "";
    } else {
      const dx = x.left === undefined ? 0 : x.left;
      const dy = x.top === undefined ? 0 : x.top;
      left = relative ? root.scrollX + dx : x.left === undefined ? root.scrollX : x.left;
      top = relative ? root.scrollY + dy : x.top === undefined ? root.scrollY : x.top;
      behavior = x.behavior === undefined ? "" : x.behavior;
    }
    const beforeX = root.scrollX;
    const before = root.scrollY;
    root.scriptScrollTo(left, top, behavior);
    announceScroll(beforeX, before);
  }

  /** The window's listeners are typed by WindowEventMap, as the DOM lib types them. */
  addEventListener<K extends keyof WindowEventMap>(type: K,
    listener: (event: WindowEventMap[K]) => void, options?: ListenerOptions | boolean): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null,
    options?: ListenerOptions | boolean): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null,
    options?: ListenerOptions | boolean): void {
    if (listener === null) return;
    const capture = typeof options === "boolean" ? options : options !== undefined && options.capture === true;
    const once = typeof options === "object" && options !== null && options.once === true;
    // A wheel or touch listener on the window is passive unless the options say otherwise.
    const passive = typeof options === "object" && options !== null && options.passive !== undefined
      ? options.passive === true
      : type === "touchstart" || type === "touchmove" || type === "wheel" || type === "mousewheel";
    let list = this.windowListeners.get(type);
    if (list === undefined) {
      list = [];
      this.windowListeners.set(type, list);
    }
    // The same listener twice with the same capture flag is kept once, as the DOM has it.
    for (const entry of list) {
      if (entry.capture === capture &&
        ((entry.fn !== null && entry.fn === listener) || (entry.object !== null && entry.object === listener))) return;
    }
    if (typeof listener === "function") list.push({ fn: listener, object: null, capture: capture, once: once, passive: passive, removed: false });
    else list.push({ fn: null, object: listener, capture: capture, once: once, passive: passive, removed: false });
  }
  removeEventListener<K extends keyof WindowEventMap>(type: K,
    listener: (event: WindowEventMap[K]) => void, options?: ListenerOptions | boolean): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null,
    options?: ListenerOptions | boolean): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null,
    options?: ListenerOptions | boolean): void {
    const list = this.windowListeners.get(type);
    if (list === undefined || listener === null) return;
    const capture = typeof options === "boolean" ? options : options !== undefined && options.capture === true;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const same = entry.fn !== null ? entry.fn === listener : entry.object === listener;
      if (same && entry.capture === capture) {
        // The removed flag reaches a dispatch that already copied the list (WindowListenerEntry).
        entry.removed = true;
        list.splice(i, 1);
        return;
      }
    }
  }

  /**
   * Runs the window's listeners for one phase of an event travelling through the page: the
   * capture phase before the document's listeners, the bubble phase after them. The window is
   * the listener's currentTarget while it runs.
   */
  invokeWindowListeners(type: string, event: Event, capture: boolean): void {
    const list = this.windowListeners.get(type);
    if (list === undefined) return;
    // A stopped event reaches no listener, and a listener that throws is reported rather than
    // ending the dispatch (inner invoke), so the ones after it still run.
    if (event.propagationStopped) return;
    event.eventPhase = capture ? Event.CAPTURING_PHASE : Event.BUBBLING_PHASE;
    const snapshot = list.slice();
    for (const entry of snapshot) {
      if (entry.removed) continue;
      if (entry.capture !== capture) continue;
      if (entry.once) {
        entry.removed = true;
        const at = list.indexOf(entry);
        if (at >= 0) list.splice(at, 1);
      }
      event.currentTarget = this as any;
      callEventListener(entry.fn, entry.object, entry.passive, this as any, event);
      if (event.immediateStopped) return;
    }
  }

  /** The object listeners see as their currentTarget when the window is on the path. */
  windowObject(): Window {
    return this;
  }

  /** Dispatches an event at the window's listeners, without the document hearing it. */
  dispatchEvent(event: Event): boolean {
    if (!(event instanceof Event)) throw new TypeError("Failed to execute 'dispatchEvent': parameter 1 is not of type 'Event'.");
    // The same state checks EventTarget.dispatchEvent makes: an event already dispatching, or one
    // document.createEvent() made and never initialized, is an error.
    if (event.dispatchFlag) throw new Error("InvalidStateError: Failed to execute 'dispatchEvent' on 'EventTarget': The event is already being dispatched.");
    if (!event.initialized) throw new Error("InvalidStateError: Failed to execute 'dispatchEvent' on 'EventTarget': The event's initialized flag is not set.");
    // This is a dispatch of its own, even for an event that travelled through the page before:
    // its listeners hear it again, as EventTarget.dispatchEvent has it. The propagation flags are
    // left as the event carries them, so stopPropagation() before the dispatch reaches no
    // listener; dispatch ends with them clear, as the DOM's dispatch step has it. A dispatch at
    // the window has no nodes on its path, and a listener's composedPath() is the window itself.
    event.dispatchFlag = true;
    event.windowCaptureRan = false;
    event.windowBubbleRan = false;
    event.pathItems = [];
    event.pathWindow = null;
    event.target = this as any;
    event.currentTarget = this as any;
    event.eventPhase = Event.AT_TARGET;
    const outer = setCurrentEvent(event);
    try {
      dispatchWindow(event);
    } finally {
      // A listener that throws must not leave the dispatch's state behind: the outer event, the
      // dispatch flag and the passive flag are put back whatever happened.
      setCurrentEvent(outer);
      event.eventPhase = Event.NONE;
      event.currentTarget = null;
      event.dispatchFlag = false;
      event.passiveListener = false;
      // Dispatch ends with the propagation flags clear, as the DOM's dispatch step has it, and the
      // path empty, so a composedPath() call after the dispatch answers nothing.
      event.propagationStopped = false;
      event.immediateStopped = false;
      event.pathItems = [];
      event.pathWindow = null;
    }
    return !event.defaultPrevented;
  }

  matchMedia(query: string): MediaQueryList {
    const list = new MediaQueryList(query);
    this.queries.push(list);
    return list;
  }

  // --- Event handler properties --------------------------------------------
  // The window's own handler properties (load, resize, error, the page's lifecycle): each one
  // below registers a listener when set, as the browser's does.

  /** Handlers assigned as properties, keyed by event type; they are in `windowListeners` too. Read
   *  by `resetWindowState`, which the runner calls between the pages of a batch. */
  propertyHandlers: Map<string, EventListener> | null = null;

  private handlerFor(type: string): EventListener | null {
    const map = this.propertyHandlers;
    if (map === null) return null;
    const fn = map.get(type);
    return fn === undefined ? null : fn;
  }

  /**
   * Forgets every listener and handler property: the next page gets a window of its own. Page
   * teardown reaches this through a name a page script cannot take: a classic script publishes its
   * top-level declarations as window properties, so a page that defines a global `reset()` (as
   * css/css-scroll-snap/scroll-padding-focus.html does) would otherwise stand in for the `reset`
   * method below, and the next page's teardown would run that page's own helper against the wrong
   * document. The state itself is reset by `resetWindowState`, which no window property reaches.
   */
  resetPageState(): void {
    resetWindowState(this);
  }

  /** Forgets every listener and handler property: the next page gets a window of its own. */
  reset(): void {
    resetWindowState(this);
  }

  private setHandler(type: string, fn: EventListener | null): void {
    const old = this.handlerFor(type);
    if (old !== null) this.removeEventListener(type, old);
    if (fn === null) {
      if (this.propertyHandlers !== null) this.propertyHandlers.delete(type);
      return;
    }
    if (this.propertyHandlers === null) this.propertyHandlers = new Map();
    this.propertyHandlers.set(type, fn);
    this.addEventListener(type, fn);
  }

  get onload(): EventListener | null { return this.handlerFor("load"); }
  set onload(fn: EventListener | null) { this.setHandler("load", fn); }
  get onresize(): EventListener | null { return this.handlerFor("resize"); }
  set onresize(fn: EventListener | null) { this.setHandler("resize", fn); }
  get onscroll(): EventListener | null { return this.handlerFor("scroll"); }
  set onscroll(fn: EventListener | null) { this.setHandler("scroll", fn); }
  /** The handler assigned to `onerror`, with the web's own signature: a browser keeps the
   *  assigned function and calls it with the old arguments, and reads its result. The listener
   *  registered for it is a wrapper that does that (see legacyErrorHandler). */
  private onerrorRaw: OnErrorEventHandler | null = null;
  get onerror(): OnErrorEventHandler | null { return this.onerrorRaw; }
  set onerror(fn: OnErrorEventHandler | null) {
    this.onerrorRaw = fn;
    this.setHandler("error", fn === null ? null : legacyErrorHandler(fn));
  }

  /** Reports an exception as the window's `error` event, then to the console unless a listener
   *  canceled it: HTML's reportError on the window object. */
  reportError(e: any): void {
    reportError(e);
  }
  get onunload(): EventListener | null { return this.handlerFor("unload"); }
  set onunload(fn: EventListener | null) { this.setHandler("unload", fn); }
  get onbeforeunload(): EventListener | null { return this.handlerFor("beforeunload"); }
  set onbeforeunload(fn: EventListener | null) { this.setHandler("beforeunload", fn); }
  get onhashchange(): EventListener | null { return this.handlerFor("hashchange"); }
  set onhashchange(fn: EventListener | null) { this.setHandler("hashchange", fn); }
  get onpopstate(): EventListener | null { return this.handlerFor("popstate"); }
  set onpopstate(fn: EventListener | null) { this.setHandler("popstate", fn); }
  get onmessage(): EventListener | null { return this.handlerFor("message"); }
  set onmessage(fn: EventListener | null) { this.setHandler("message", fn); }
  get onpagehide(): EventListener | null { return this.handlerFor("pagehide"); }
  set onpagehide(fn: EventListener | null) { this.setHandler("pagehide", fn); }
  get onpageshow(): EventListener | null { return this.handlerFor("pageshow"); }
  set onpageshow(fn: EventListener | null) { this.setHandler("pageshow", fn); }
  get onfocus(): EventListener | null { return this.handlerFor("focus"); }
  set onfocus(fn: EventListener | null) { this.setHandler("focus", fn); }
  get onblur(): EventListener | null { return this.handlerFor("blur"); }
  set onblur(fn: EventListener | null) { this.setHandler("blur", fn); }
  get onstorage(): EventListener | null { return this.handlerFor("storage"); }
  set onstorage(fn: EventListener | null) { this.setHandler("storage", fn); }
  get onrejectionhandled(): EventListener | null { return this.handlerFor("rejectionhandled"); }
  set onrejectionhandled(fn: EventListener | null) { this.setHandler("rejectionhandled", fn); }
  get onunhandledrejection(): EventListener | null { return this.handlerFor("unhandledrejection"); }
  set onunhandledrejection(fn: EventListener | null) { this.setHandler("unhandledrejection", fn); }
  get onbeforeprint(): EventListener | null { return this.handlerFor("beforeprint"); }
  set onbeforeprint(fn: EventListener | null) { this.setHandler("beforeprint", fn); }
  get onafterprint(): EventListener | null { return this.handlerFor("afterprint"); }
  set onafterprint(fn: EventListener | null) { this.setHandler("afterprint", fn); }
  get onlanguagechange(): EventListener | null { return this.handlerFor("languagechange"); }
  set onlanguagechange(fn: EventListener | null) { this.setHandler("languagechange", fn); }
  get onoffline(): EventListener | null { return this.handlerFor("offline"); }
  set onoffline(fn: EventListener | null) { this.setHandler("offline", fn); }
  get ononline(): EventListener | null { return this.handlerFor("online"); }
  set ononline(fn: EventListener | null) { this.setHandler("online", fn); }
}

export const window: Window = new Window();
setWindowEventHost(window);

/**
 * Forgets every listener, handler property, media query and the address: the next page gets a
 * window of its own.
 *
 * This has to be a binding of the module rather than a method reached through the window. A
 * page's top-level `function reset()` is a property of the window, so it replaces `Window.reset`
 * for the rest of the process (`css-scroll-snap/scroll-padding-focus.html` declares one), and the
 * next page of a WPT batch would then run the previous page's function while it was being
 * mounted, after the document that function looks elements up in had been cleared. The uncaught
 * error killed the runner and left the page under test without a result. Page script cannot
 * replace a binding of the module.
 */
export function resetWindowState(w: Window): void {
  w.windowListeners.clear();
  w.propertyHandlers = null;
  w.queries.length = 0;
  // The next page hasn't loaded yet, and it starts at the app's own address: a page that set a
  // text fragment would otherwise leave the next page's identical set looking unchanged.
  loadFired = false;
  w.location.reset();
  // The history object lives for the life of the window. A reused window is a new page, so the
  // previous page's entries and any traversal still queued must not carry over.
  w.history.reset();
}

/** A size limit as the host takes it: whole CSS px, and 0 for "not set". */
function sizeLimit(px: number): number {
  const n = Number(px);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Hands the four limits to the host in one call, each setter changing only its own. */
function setWindowSizeLimits(minWidth: number, minHeight: number, maxWidth: number, maxHeight: number): void {
  hostWindowSetSizeLimits(minWidth, minHeight, maxWidth, maxHeight);
}

/** Applies the resizability and size limits a build or an opened window named, before the page's
 *  own scripts run: a page reads the same values from `resizable`, `minWidth` and their siblings
 *  that a user would change later. */
export function applyWindowOptions(options: string): void {
  const values = new Map<string, string>();
  for (const part of options.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) values.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  if (values.has("resizable")) hostWindowSetResizable(values.get("resizable") === "yes" ? 1 : 0);
  const limit = (key: string): number => {
    const value = values.get(key);
    return value === undefined ? 0 : sizeLimit(Number(value));
  };
  if (values.has("min-width") || values.has("min-height") || values.has("max-width") || values.has("max-height")) {
    hostWindowSetSizeLimits(limit("min-width"), limit("min-height"), limit("max-width"), limit("max-height"));
  }
}

/** A window's resizability changed under the page: `(resizable)` and any `@media` it guards are
 *  evaluated again, as a system setting's change would have them. */
function windowConstraintsChanged(): void {
  markFullPaint();
  invalidateStyle();
  for (const q of window.queries) q.update();
}

/** The handles this page has on other windows, by id: the ones it opened, and its opener. */
const proxies: Map<number, WindowProxy> = new Map();
/** The windows this page has open by name, so a named open reuses one instead of opening again. */
const namedWindows: Map<string, number> = new Map();

/** The handle for a window id, made once and shared: two handles on one window are the same. */
function proxyFor(id: number, name: string): WindowProxy {
  let proxy = proxies.get(id);
  if (proxy === undefined) {
    proxy = new WindowProxy(id, name);
    proxies.set(id, proxy);
  } else if (name !== "") {
    proxy.name = name;
  }
  return proxy;
}

/**
 * Another window of the app, as this page reaches it: one it opened, or the one that opened it
 * (window.opener, and a message's `source`). A browser's WindowProxy would also stand for the
 * other window's document; this one is a handle to the window itself — its name, whether it is
 * closed, closing it and focusing it, and posting it messages — because each window is its own
 * run of the app with a heap of its own. A handle on a window the system opened (the browser, a
 * mail client) has no run of the app behind it, so nothing this page does reaches that window.
 */
export class WindowProxy {
  get [Symbol.toStringTag](): string { return "Window"; }
  /** The window's id, the number the host and this page know it by. */
  readonly id: number;
  /** The browsing context's name, as `window.name` reports it in that window. */
  name: string;
  private done = false;
  /** True for a handle on a window the system opened (the browser, a mail client): no window of
   *  the app is behind it, so nothing this page does can close, focus or post to it. */
  private readonly external: boolean;

  constructor(id: number, name: string, external: boolean = false) {
    this.id = id;
    this.name = name;
    this.external = external;
  }

  /** True once the window has closed, as a browser's `closed` reports. */
  get closed(): boolean {
    return this.done;
  }

  /** Closes the window; it runs its own beforeunload first. A system window has no app window to
   *  close. */
  close(): void {
    if (this.done || this.external) return;
    // A handle on this page's own window (window.open(…, "_self")) closes it as window.close().
    if (this.id === hostWindowId()) {
      requestCloseWindow();
      return;
    }
    hostWindowClose(this.id);
  }

  /** Brings the window to the front. A system window is not the app's to focus. */
  focus(): void {
    if (this.done || this.external) return;
    hostWindowFocus(this.id === hostWindowId() ? 0 : this.id);
  }

  /** Asks the system to move focus off the window, as `window.blur()` does. */
  blur(): void {
    if (this.done || this.external || this.id !== hostWindowId()) return;
    hostWindowBlur();
  }

  /**
   * Posts `data` to the window, which hears it as a `message` event on its next turn. The data
   * crosses as JSON — objects, arrays, strings, numbers, booleans and null — and a target origin
   * other than "*" or "null" (the app's opaque origin) sends nothing, as a browser's postMessage
   * to an origin it doesn't match does.
   */
  postMessage(data: unknown, targetOrigin?: string): void {
    if (this.done || this.external) return;
    if (targetOrigin !== undefined && targetOrigin !== "*" && targetOrigin !== "null") return;
    const text = JSON.stringify(data);
    hostPostMessage(this.id, text === undefined ? "null" : text);
  }

  /** The window closed: nothing is left to reach through this handle. */
  markClosed(): void {
    this.done = true;
  }
}

/** A window this page opened closed (EV_WINDOWCLOSED): its handle reports `closed` from then on. */
export function openedWindowClosed(id: number): void {
  const proxy = proxies.get(id);
  if (proxy !== undefined) proxy.markClosed();
}

/**
 * A message for this window arrived from another one of the app (EV_MESSAGE): the window hears a
 * `message` event with the data it carried and a handle on the window that sent it.
 */
export function messageDelivered(sourceId: number, text: string): void {
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = null;
  }
  const source = sourceId <= 0 ? null : proxyFor(sourceId, "");
  dispatchWindow(trusted(new domIface.MessageEvent("message", { data: data, origin: "null", source: source })));
}

/** The window moved (EV_WINDOWMOVE): `move` listeners hear the new frame from screenX/screenY. */
export function windowMoved(): void {
  dispatchWindow(trusted(new Event("move")));
}

/** The window became the key window (EV_FOCUS): the page hears `focus`. */
export function windowFocused(): void {
  dispatchWindow(trusted(new Event("focus")));
}

/** The window stopped being the key window (EV_BLUR): the page hears `blur`. */
export function windowBlurred(): void {
  dispatchWindow(trusted(new Event("blur")));
}

/** Closes this page's window: beforeunload may keep it, then pagehide, then the window goes. */
function requestCloseWindow(): void {
  if (!requestClose()) return;
  dispatchWindow(trusted(new Event("pagehide")));
  hostWindowClose(0);
}

/** Runs the page's `beforeunload` listeners: false when one of them cancelled the close. */
function requestClose(): boolean {
  // The event a page's beforeunload listener is typed for (WindowEventMap): a plain Event is
  // refused at the listener's boundary, so a close would throw instead of asking the page.
  const ev = trusted(new BeforeUnloadEvent("beforeunload", { cancelable: true }));
  dispatchWindow(ev);
  return !ev.defaultPrevented;
}

/**
 * The app was asked to quit (EV_APPQUIT: Cmd+Q, or the system). The same lifecycle a browser
 * runs when a page goes away: `beforeunload` (cancelable, which keeps the app up) and then
 * `pagehide`, before the app ends.
 */
export function requestQuit(): void {
  if (!requestClose()) return;
  dispatchWindow(trusted(new Event("pagehide")));
  hostQuit();
}

// The window's event methods, bare: a classic script calls `addEventListener` on the global
// object without naming it, as it would in a browser.
export function addEventListener(type: string, listener: EventListenerOrEventListenerObject | null,
  options?: ListenerOptions | boolean): void {
  window.addEventListener(type, listener, options);
}

export function removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null,
  options?: ListenerOptions | boolean): void {
  window.removeEventListener(type, listener, options);
}

export function dispatchEvent(event: Event): boolean {
  return window.dispatchEvent(event);
}

/** The page's address, bare as a classic script names it. */
export const location: Location = window.location;
export const history: History = window.history;

/**
 * Formats an exception for the console. A dev build sets it to a report that names the app's own
 * files and lines (see runtime/app/source-map.ts); a release build leaves it unset, and the
 * message is all it prints.
 */
export let exceptionText: ((e: unknown, heading: string) => string) | null = null;

/** Sets the formatting a dev build's error reports use. */
export function setExceptionText(format: ((e: unknown, heading: string) => string) | null): void {
  exceptionText = format;
}

/** The last report printed, and when: a frame that throws every time prints once a second. */
let lastReport = "";
let lastReportAt = 0;

function printReport(text: string): void {
  const now = Date.now();
  if (text === lastReport && now - lastReportAt < 1000) {
    lastReportAt = now;
    return;
  }
  lastReport = text;
  lastReportAt = now;
  console.error(text);
}

/**
 * Reports a promise rejection nothing handled the way a browser does: an error in the console and
 * an `unhandledrejection` event at the window, with the page left running. scriptc ends the
 * program on an unhandled rejection unless the process listens for it, and this is that listener
 * (registered once by mount).
 */
export function reportUnhandledRejection(reason: unknown): void {
  const heading = "Uncaught (in promise)";
  const text = exceptionText !== null ? exceptionText(reason, heading) : heading + " " + (reason instanceof Error ? reason.message : String(reason));
  printReport(text);
  const event = new Event("unhandledrejection");
  (event as { reason?: unknown }).reason = reason;
  window.dispatchEvent(event);
}

/** The text a thrown value reports as: Chrome's console writes an Error as `Name: message`, a
 *  string as itself, any other object as `#<Object>`, and a primitive as its string. */
function thrownText(value: unknown): string {
  if (value instanceof Error) return value.name + ": " + value.message;
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "object") return "#<Object>";
  return String(value);
}

/** The stack a thrown value carries, on its own line, when the runtime has one. */
function thrownStack(value: unknown): string {
  if (!(value instanceof Error)) return "";
  const stack: any = (value as any).stack;
  return typeof stack === "string" && stack !== "" ? "\n" + stack : "";
}

/**
 * Whether a report of an exception is running. The report's error event is dispatched to the
 * window's listeners, which are the page's own code, and a listener that throws there is reported
 * too: HTML's "report an exception" must not report that one the same way, or the report would
 * reach the same listeners again on the error event of the error event, for as long as it keeps
 * throwing. The flag is set around the dispatch and cleared in the finally after it, so the whole
 * report, the error event and what its listeners throw, is one report and one error event.
 */
let reportingException = false;

/**
 * HTML's reportError: reports the exception to the page as an `error` event at the window, then to
 * the console unless a listener took it over with preventDefault(). The message is Chrome's
 * (`Uncaught Error: boom`, `Uncaught plain string`, `Uncaught #<Object>`), the event carries the
 * thrown value itself, and it doesn't bubble and is cancelable, as Chrome makes it. The runtime
 * has no script URLs or source positions, so the event's filename is "" and its line and column
 * are 0; Chrome's real positions are not available here.
 *
 * A report that starts while one is running is printed rather than dispatched: the listeners that
 * would hear it are the ones the running report is inside of, so a listener that throws would
 * otherwise have its own exception reported to itself, on the error event of the error event, for
 * as long as it keeps throwing. Both the exception an event listener throws (the DOM's inner
 * invoke, through exception-hook.ts) and an uncaught script error arrive here.
 */
export function reportError(value: unknown): void {
  const heading = "Uncaught";
  const message = heading + " " + thrownText(value);
  if (reportingException) {
    // The listeners a report would reach are the ones handling the running report, so they have
    // heard this exception already: the console gets it, as a browser prints an exception raised
    // in an error handler.
    printReport(exceptionText !== null ? exceptionText(value, heading) : message + thrownStack(value));
    return;
  }
  const event = new ErrorEvent("error", {
    message, filename: "", lineno: 0, colno: 0, error: value, cancelable: true,
  });
  reportingException = true;
  try {
    window.dispatchEvent(event);
  } finally {
    reportingException = false;
  }
  if (event.defaultPrevented) return;
  printReport(exceptionText !== null ? exceptionText(value, heading) : message + thrownStack(value));
}

/**
 * Reports a script's uncaught exception the way a browser does: the window gets an error event,
 * which is what window.onerror listens for, and the console gets the message unless a listener
 * canceled it. A page's classic scripts each run on their own (see compiler/scripts.ts), so a
 * throw in one doesn't stop the next.
 */
export function reportUncaughtError(e: unknown): void {
  reportError(e);
}

/**
 * Reports an exception an event listener threw: the DOM's inner invoke reports it and carries on
 * with the next listener, so one handler that throws doesn't hide the event from the rest. The
 * report is the page's own, as reportError makes it — the hook dom.ts calls is reportError itself,
 * and reportError keeps a throw in a running report from reaching the listeners again.
 */
setReportExceptionHook(reportError);
setDefaultView(window);

// A link follows its href: a target name opens or reuses that window, and everything else — no
// target, or _self, _parent and _top, which name this window as the app has no frames — changes
// this page's address, which for an app is its fragment or query. An absolute address is another
// site, which the system's browser opens, as a link to one leaves the page; a scheme the browser
// refuses is refused here too.
setFollowLinkHook((href: string, target: string | null, rel: string | null) => {
  // A link's rel turns off the opener it would have: rel=noopener, and rel=noreferrer which
  // implies it. A `_blank` target has the same effect unless the link asks for rel=opener, as
  // HTML's implicit noopener has it.
  const tokens = rel === null ? [] : rel.toLowerCase().split(/\s+/).filter((token) => token !== "");
  const noOpener = tokens.includes("noopener") || tokens.includes("noreferrer") ||
    (target === "_blank" && !tokens.includes("opener"));
  const features = noOpener ? "noopener" : "";
  const address = absoluteAddress(href);
  if (address !== null) {
    if (EXTERNAL_SCHEMES.has(address.scheme)) window.open(address.href, target === null ? "" : target, features);
    return;
  }
  if (URL_SCHEME.test(href.trim())) return;
  if (target !== null && target !== "" && target !== "_self" && target !== "_parent" && target !== "_top") {
    window.open(href, target, features);
    return;
  }
  window.location.href = href;
});

/** The window under another name: `self` is the global object, as `window` is. */
export const self: Window = window;

/** The global matchMedia: the same thing, without writing `window.` first. */
export function matchMedia(query: string): MediaQueryList {
  return window.matchMedia(query);
}

/** The global getSelection: the document's selection, without writing `window.` first. */
export function getSelection(): Selection | null {
  return window.getSelection();
}

/**
 * Tells the page its scroll position changed, as rolling it does in a browser: the scroll event
 * goes to the document, and from there to the window's own listeners.
 */
function announceScroll(beforeX: number, before: number): void {
  const root = document.documentElement;
  if (root.scrollTop === before && root.scrollLeft === beforeX) return;
  root.lastScroll = Date.now();
  const ev = trusted(new Event("scroll"));
  dispatch(ev, document);
  dispatchWindow(ev);
}

/**
 * The listener a window's `onerror` property registers. A browser calls that handler with the
 * web's old arguments rather than the event, with the window as its receiver, and a true return
 * cancels the event — which is how onerror takes a reportError report over. A plain Event named
 * "error" reaches the handler with the event itself, one argument, as Chrome's does. scriptc
 * drops the return value of an indirect `.call` on a handler read back from the listener table,
 * so the call goes through `.apply` on this wrapper's own parameter, which keeps both the
 * receiver and the return.
 */
/** Holds an `onerror` handler with the web's signature, so the call to it is a typed method call:
 *  scriptc keeps a typed call's return value where an indirect call's is dropped. */
class LegacyErrorCall {
  handler: OnErrorEventHandler;
  constructor(handler: OnErrorEventHandler) {
    this.handler = handler;
  }
  invoke(args: any[]): any {
    return Reflect.apply(this.handler as any, window, args);
  }
}

function legacyErrorHandler(raw: OnErrorEventHandler): EventListener {
  const box = new LegacyErrorCall(raw);
  const wrapped: any = function (event: any): void {
    const result: any = event instanceof ErrorEvent
      ? box.invoke([event.message, event.filename, event.lineno, event.colno, event.error])
      : box.invoke([event]);
    if (result === true && event instanceof ErrorEvent) event.preventDefault();
  };
  return wrapped as EventListener;
}

/** Sends an event to the window's listeners, after it has bubbled through the document. */
export function dispatchWindow(event: Event): void {
  const list = window.windowListeners.get(event.type);
  // Through .call, as the DOM's own dispatch does: a listener typed for the narrower event
  // class its type name maps to is called with the event as it is, not converted. A stopped event
  // reaches no listener, a removed one is left out, and a listener that throws is reported so the
  // ones after it still run.
  if (list !== undefined && !event.propagationStopped) {
    for (const entry of list.slice()) {
      if (entry.removed) continue;
      // dispatch() runs the window's listeners for an event that travelled through the page;
      // a caller that sends that event on afterwards reaches only the phase dispatch left.
      if (entry.capture ? event.windowCaptureRan : event.windowBubbleRan) continue;
      if (entry.once) {
        entry.removed = true;
        const at = list.indexOf(entry);
        if (at >= 0) list.splice(at, 1);
      }
      callEventListener(entry.fn, entry.object, entry.passive, window, event);
      if (event.immediateStopped) return;
    }
  }
}

let loadFired = false;

/**
 * A page's load events, once its scripts have run and with its first layout behind it: the
 * document's readyState goes "loading" → "interactive" for DOMContentLoaded → "complete" for
 * load, and the window's load listeners hear the load event with the document as its target, as
 * a browser's do once the page is complete. This is what a `<body onload>` attribute waits for.
 * The load fires once: a run that also takes a snapshot doesn't fire it twice.
 */
/**
 * WPT's runner tells a page it is about to take the screenshot. A reftest that listens for
 * `TestRendered` makes its change there, so the snapshot shows the state the reference does.
 */
export function dispatchTestRendered(): void {
  // WPT fires TestRendered at the document element, and a reftest that changes the page after
  // its first render listens there to make the change and drop reftest-wait.
  // The event bubbles, as WPT's runner sends it: a reftest listens on the document (or the
  // window) for the event that reaches it from the document element.
  const event = trusted(new Event("TestRendered", { bubbles: true }));
  const root = document.documentElement;
  event.target = root;
  root.dispatchEvent(event);
}

export function resetLoadGate(): void { loadFired = false; }

export function dispatchLoad(): void {
  if (loadFired) return;
  loadFired = true;
  document.readyState = "interactive";
  const ready = trusted(new Event("DOMContentLoaded"));
  ready.target = document;
  document.dispatchEvent(ready);
  document.readyState = "complete";
  const load = trusted(new Event("load"));
  load.target = document;
  dispatchWindow(load);
}

/** Drops every timer, interval and animation frame: a new page starts with an empty event loop. */
export function clearAllTimers(): void {
  for (const h of TIMERS.values()) clearTimeout(h);
  TIMERS.clear();
  for (const h of INTERVALS.values()) clearInterval(h);
  INTERVALS.clear();
  frameIds.length = 0;
  frameCallbacks.length = 0;
  runningIds = [];
  cancelledRunning.clear();
}

/**
 * The system settings (appearance, contrast, transparency, reduce motion) are read again each
 * frame; a change restyles the page and updates every matchMedia list.
 */
export function pollSystemSettings(): void {
  if (!refreshSystemSettings()) return;
  dirty.layout = true;
  layoutEpoch.n++;
  markFullPaint();
  invalidateStyle();
  for (const q of window.queries) q.update();
}

/** The viewport changed: media queries re-evaluate, then resize listeners hear about it. */
export function windowResized(): void {
  invalidateStyle();
  for (const q of window.queries) q.update();
  const event = trusted(new Event("resize"));
  event.target = document.body;
  dispatchWindow(event);
}
