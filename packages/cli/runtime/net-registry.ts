// The network APIs, registered by the modules that implement them.
//
// Window exposes fetch, XMLHttpRequest, EventSource, WebSocket and IndexedDB, but importing their
// modules eagerly would link the whole network stack into every app, whether it uses it or not.
// Instead each module registers its classes and functions here when it loads, and the window's
// properties read them. An app whose scripts name none of the APIs imports none of the modules,
// so it links none of the stack, and its window's properties are simply unset — exactly as on a
// platform whose browser doesn't provide them.

const values = new Map<string, any>();

/** Registers one value under the name the window knows it by. */
export function registerNetwork(name: string, value: any): void {
  values.set(name, value);
}

/** The registered value, or null when the module that implements it isn't part of this program. */
export function networkValue(name: string): any {
  const value = values.get(name);
  return value === undefined ? null : value;
}
