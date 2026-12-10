// The window's own properties. In a browser a [Global] interface's operations and attributes are
// properties of the global object itself: Object.getOwnPropertyDescriptor(window, "fetch") answers
// a writable, enumerable, configurable data property, not undefined.
//
// The runtime keeps them on Window.prototype so an app that never reflects pays for none of this:
// installWindowOwn() moves them onto the global, and only a build whose fail-closed scan found a
// program that can reflect the global imports this module (see compiler/build.ts). Every other
// app links none of it.
//
// The attributes whose accessor the runtime declares as a class getter (document, location,
// innerWidth, …) are not reachable here yet: scriptc keeps class getters out of
// Object.getOwnPropertyDescriptor, and it refuses changing the descriptor of a native field.
// Those stay prototype members until the compiler can reflect them.

import { currentEvent, EventTarget } from "./dom.ts";
import { Window, window } from "./window.ts";

/** The Window operations and interface objects a browser exposes as data properties: a build that
 *  links them registers each network module before this one runs, so the window answers the object
 *  a browser's window would. */
const OPERATIONS = [
  "fetch", "Headers", "ProgressEvent", "Request", "XMLHttpRequest", "XMLHttpRequestUpload",
  "EventSource", "WebSocket", "indexedDB", "IDBKeyRange",
];

/** The attributes the installer can answer without a class getter: the window itself, and the
 *  event being dispatched. */
const ATTRIBUTES = ["event", "self", "window"];

let installed = false;

/** Installs the window's own properties once. A second call has nothing to do. */
export function installWindowOwn(): void {
  if (installed) return;
  installed = true;
  const target = window as any;
  const defined = new Set<string>(Object.getOwnPropertyNames(target));
  // The interface's methods, from the classes that declare them, are operations: an own data
  // property, writable, enumerable and configurable, as WebIDL's [Global] operations are.
  for (const proto of [Window.prototype as any, EventTarget.prototype as any]) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === "constructor" || defined.has(name)) continue;
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (desc === undefined || desc.value === undefined || typeof desc.value !== "function") continue;
      Object.defineProperty(target, name, { value: desc.value, writable: true, enumerable: true, configurable: true });
      defined.add(name);
    }
  }
  // The network operations and constructors the window gates behind its registry: read through
  // the getter now that the modules are registered, then hold them as data properties.
  for (const name of OPERATIONS) {
    if (defined.has(name)) continue;
    Object.defineProperty(target, name, { value: target[name], writable: true, enumerable: true, configurable: true });
    defined.add(name);
  }
  // The window itself and the current event: own accessors, as a browser's global has.
  for (const name of ATTRIBUTES) {
    if (defined.has(name)) continue;
    Object.defineProperty(target, name, {
      get(): any { return name === "event" ? (currentEvent === null ? undefined : currentEvent) : target; },
      enumerable: true,
      configurable: true,
    });
    defined.add(name);
  }
}

installWindowOwn();
