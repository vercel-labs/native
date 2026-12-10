// The Audio() constructor: an <audio> element a script builds rather than markup the page
// carries (HTML: "Audio()"). It returns a detached HTMLAudioElement with preload="auto", and its
// src set to the argument when one is given.
//
// It is a function, not a class: HTML's Audio is a named constructor, callable with and without
// `new`, and both forms make an element. A function does both: called with `new` it returns the
// element it makes, and called bare it returns the same.
//
// Kept out of dom.ts so an app that never names Audio links none of it.

import { HTMLAudioElement } from "./dom.ts";
import { window } from "./window.ts";
import type { AudioConstructor } from "./window.ts";

const AudioFunction = function Audio(src?: any): HTMLAudioElement {
  const el = new HTMLAudioElement();
  el.setAttribute("preload", "auto");
  if (src !== undefined) el.src = String(src);
  return el;
};

// HTML's Audio takes one optional argument, so a browser's Audio.length is 0; a function's own
// length counts the parameter it declares here.
Object.defineProperty(AudioFunction, "length", { value: 0, writable: false, enumerable: false, configurable: true });

export const Audio: AudioConstructor = AudioFunction as any;

// A browser's window has the constructor as an own property that isn't enumerable: `Audio in
// window` is true and `Object.keys(window)` leaves it out.
Object.defineProperty(window, "Audio", { value: Audio, writable: true, enumerable: false, configurable: true });
